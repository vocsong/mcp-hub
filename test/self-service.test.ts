import {
  applyD1Migrations,
  createExecutionContext,
  env,
  runInDurableObject,
  waitOnExecutionContext,
  type D1Migration,
} from "cloudflare:test";
import { afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import hub from "../src/index";
import staging, { type StagingEnv } from "../src/staging";
import preview from "../src/preview-login";
import { PRODUCTION_LOGIN, STAGING_LOGIN } from "../src/login/profile";
import { hashLoginToken } from "../src/login/worker";
import { PRICE_URL } from "../src/provider";
import { digest, unseal } from "../src/security";
import { MODEL, type Env } from "../src/types";

const bindings = env as Env & { LOGIN_MIGRATIONS: D1Migration[] };
const db = bindings.LOGIN_DB!;
const { origin, issuer, clientId } = PRODUCTION_LOGIN;
const resource = origin + "/openrouter";
const cfg: Env = {
  ...bindings,
  PUBLIC_ORIGIN: origin,
  APP_MODE: "production",
  PRODUCT_LOGIN_ENABLED: "true",
  CAPABILITY_AUTH_ENABLED: "true",
  OAUTH_ENABLED: "true",
  OAUTH_DCR_ENABLED: "true",
  LIVE_PROVIDER: "enabled",
};
const dashboard = { HUB_SELF_SERVICE_MODE: "dashboard" };
const byok = { HUB_SELF_SERVICE_MODE: "byok" };
const tools = ["models:read", "speech:write", "audio:read"];
const request = async (
  path: string,
  init?: RequestInit,
  vars?: Partial<Env>,
) => {
  const ctx = createExecutionContext();
  const result = await hub.fetch(
    new Request(origin + path, init),
    { ...cfg, ...vars },
    ctx,
  );
  await waitOnExecutionContext(ctx);
  return result;
};
type Route = (path: string, init?: RequestInit) => Promise<Response>;
const at =
  (vars: Partial<Env>): Route =>
  (path, init) =>
    request(path, init, vars);
const cookies = (response: Response) =>
  response.headers
    .getSetCookie()
    .filter((s) => !s.includes("Max-Age=0"))
    .map((s) => s.split(";")[0])
    .join("; ");
const withCookie = (cookie: string) => ({ headers: { cookie } });
const post = (
  body: object,
  cookie = "",
  extra: Record<string, string> = {},
  site: string = origin,
): RequestInit => ({
  method: "POST",
  headers: {
    Origin: site,
    "Content-Type": "application/json",
    "X-Vocs-Intent": "dashboard",
    ...(cookie ? { cookie } : {}),
    ...extra,
  },
  body: JSON.stringify(body),
});
const network =
  vi.fn<(url: string, options?: RequestInit) => Promise<Response>>();
beforeEach(() => {
  network.mockReset().mockRejectedValue(new Error("unmocked network"));
  vi.stubGlobal("fetch", network);
});
afterEach(() => vi.unstubAllGlobals());

beforeAll(async () => {
  const previous = bindings.LOGIN_MIGRATIONS.filter(
    (m) => !m.name.startsWith("0005_"),
  );
  await applyD1Migrations(db, previous);
  // Existing principals with and without permissions look identical to pre-migration
  // accounts whose original grants an operator already removed.
  for (const subject of ["existing-manual", "existing-revoked"])
    await db
      .prepare("INSERT INTO hub_login_principal (issuer,subject) VALUES (?,?)")
      .bind(issuer, subject)
      .run();
  await db.batch(
    ["dashboard:manage", ...tools].map((scope) =>
      db
        .prepare("INSERT INTO hub_login_permission VALUES (?, ?, ?)")
        .bind(issuer, "existing-manual", scope),
    ),
  );
  await applyD1Migrations(db, bindings.LOGIN_MIGRATIONS);
});

async function start(
  run: Route,
  profile: { origin: string; issuer: string } = PRODUCTION_LOGIN,
) {
  const response = await run("/login/start", post({}, "", {}, profile.origin));
  expect(response.status).toBe(200);
  const { url } = await response.json<{ url: string }>();
  const state = new URL(url).searchParams.get("state")!;
  return (finishAt = run) =>
    finishAt(
      "/login/callback?" +
        new URLSearchParams({
          code: "c".repeat(43),
          state,
          iss: profile.issuer,
        }),
      withCookie(cookies(response)),
    );
}
const assertion = (subject: string, overrides: object = {}) => ({
  subject,
  issuer,
  audience: clientId,
  authenticated_at: new Date().toISOString(),
  ...overrides,
});
async function signIn(
  subject: string,
  run: Route,
  profile: {
    origin: string;
    issuer: string;
    clientId: string;
  } = PRODUCTION_LOGIN,
) {
  const finish = await start(run, profile);
  network.mockImplementationOnce(async (url, options) => {
    expect(url).toBe(profile.issuer + "/sso/token");
    expect(options?.redirect).toBe("manual");
    expect(JSON.parse(String(options?.body))).toMatchObject({
      client_id: profile.clientId,
      redirect_uri: profile.origin + "/login/callback",
    });
    return Response.json(
      assertion(subject, {
        issuer: profile.issuer,
        audience: profile.clientId,
      }),
    );
  });
  const response = await finish();
  expect(response.headers.get("Location")).toBe("/account");
  expect(cookies(response)).toMatch(/^__Host-mcp\.session=/);
  return cookies(response);
}
async function census(subject: string) {
  return (
    await db
      .prepare(
        "SELECT permission FROM hub_self_service_permission WHERE subject=? ORDER BY permission",
      )
      .bind(subject)
      .all<{ permission: string }>()
  ).results.map((r) => r.permission);
}
const revokeScope = (subject: string, scope: string) =>
  db
    .prepare(
      "DELETE FROM hub_self_service_permission WHERE issuer=? AND subject=? AND permission=?",
    )
    .bind(issuer, subject, scope)
    .run();
async function catalog(run: Route, cookie: string) {
  const response = await run("/api/connections", withCookie(cookie));
  expect(response.status).toBe(200);
  return response.json<{
    account: { id: string };
    connections: { accountScopes: string[] }[];
  }>();
}

it("is off by default, keeps existing manual grants, and never backfills old denial on relogin", async () => {
  for (const [run, subject] of [
    [at({}), "flag-unset"],
    [at({ HUB_SELF_SERVICE_MODE: "true" }), "flag-unknown"],
  ] as const) {
    const cookie = await signIn(subject, run);
    expect((await run("/dashboard", withCookie(cookie))).status).toBe(403);
    expect(await census(subject)).toEqual([]);
    expect(await (await run("/login")).text()).toContain("Hub access required");
  }
  const run = at(byok);
  for (const subject of ["existing-revoked", "flag-unset"]) {
    const cookie = await signIn(subject, run);
    expect((await run("/dashboard", withCookie(cookie))).status).toBe(403);
    expect((await run("/api/connections", withCookie(cookie))).status).toBe(
      403,
    );
    expect(await census(subject)).toEqual([]);
  }
  const manual = await signIn("existing-manual", run);
  expect(await census("existing-manual")).toEqual([]);
  for (const setting of [{}, dashboard, byok]) {
    const run = at(setting);
    expect((await run("/dashboard", withCookie(manual))).status).toBe(200);
    expect((await catalog(run, manual)).connections[0].accountScopes).toEqual(
      tools,
    );
  }
});

it("enrolls only after the pinned verified callback, not a wrong, expired or cancelled handoff", async () => {
  const run = at(dashboard);
  for (const bad of [
    { issuer: STAGING_LOGIN.issuer },
    { audience: STAGING_LOGIN.clientId },
    { authenticated_at: new Date(Date.now() - 9 * 3_600_000).toISOString() },
    { email_verified: false },
  ]) {
    const complete = await start(run);
    network.mockResolvedValueOnce(
      Response.json(assertion("invalid-identity", bad)),
    );
    expect((await complete()).headers.get("Location")).toBe("/login/error");
  }
  const started = await run("/login/start", post({}));
  const { url } = await started.json<{ url: string }>();
  const callback =
    "/login/callback?" +
    new URLSearchParams({
      code: "d".repeat(43),
      state: new URL(url).searchParams.get("state")!,
      iss: issuer,
    });
  // Cancel while the mocked exchange is in flight, not merely before it starts.
  const called = Promise.withResolvers<void>(),
    reply = Promise.withResolvers<Response>();
  network.mockImplementationOnce(() => {
    called.resolve();
    return reply.promise;
  });
  const completing = run(callback, withCookie(cookies(started)));
  await called.promise;
  expect((await run("/login/cancel", post({}, cookies(started)))).status).toBe(
    200,
  );
  reply.resolve(Response.json(assertion("cancelled-identity")));
  expect((await completing).headers.get("Location")).toBe("/login/error");
  for (const subject of ["invalid-identity", "cancelled-identity"]) {
    expect(
      await db
        .prepare("SELECT 1 FROM hub_login_principal WHERE subject=?")
        .bind(subject)
        .first(),
    ).toBeNull();
    expect(await census(subject)).toEqual([]);
  }
});

const redirectUri = "http://localhost:3000/callback";
const verifier = "a".repeat(43);
async function register(run: Route) {
  const response = await run(
    "/oauth/register",
    post({
      client_name: "Test client",
      redirect_uris: [redirectUri],
      token_endpoint_auth_method: "none",
    }),
  );
  expect(response.status).toBe(201);
  return (await response.json<{ client_id: string }>()).client_id;
}
async function consent(
  run: Route,
  cookie: string,
  client: string,
  scopes = tools,
) {
  const result = await run(
    "/oauth/authorize?" +
      new URLSearchParams({
        client_id: client,
        redirect_uri: redirectUri,
        response_type: "code",
        scope: scopes.join(" "),
        state: "fixture-state",
        resource,
        code_challenge: await hashLoginToken(verifier),
        code_challenge_method: "S256",
      }),
    withCookie(cookie),
  );
  const html = await result.text();
  const capabilityCookie = cookies(result);
  return {
    status: result.status,
    html,
    approve: (session = cookie) => {
      const body = new URLSearchParams({
        handle: html.match(/name="handle" value="([^"]+)"/)![1],
        decision: "approve",
      });
      for (const scope of scopes) body.append("scope", scope);
      return run("/oauth/authorize", {
        method: "POST",
        headers: {
          Origin: origin,
          Cookie: session + "; " + capabilityCookie,
          "Content-Type": "application/x-www-form-urlencoded",
        },
        body,
      });
    },
  };
}
async function code(response: Response) {
  expect(response.status).toBe(302);
  const url = new URL(response.headers.get("Location")!);
  expect(url.searchParams.get("iss")).toBe(origin);
  expect(url.searchParams.get("state")).toBe("fixture-state");
  return url.searchParams.get("code")!;
}
const token = (run: Route, client: string, grant: Record<string, string>) =>
  run("/oauth/token", {
    method: "POST",
    body: new URLSearchParams({ client_id: client, resource, ...grant }),
  });
const exchange = (run: Route, client: string, value: string) =>
  token(run, client, {
    grant_type: "authorization_code",
    code: value,
    code_verifier: verifier,
    redirect_uri: redirectUri,
  });
const refresh = (run: Route, client: string, value: string) =>
  token(run, client, { grant_type: "refresh_token", refresh_token: value });
async function credentials(response: Response) {
  expect(response.status).toBe(200);
  return response.json<{ access_token: string; refresh_token: string }>();
}
const bearer = (token: string) => ({
  headers: { Authorization: "Bearer " + token },
});
const rpc = (run: Route, token: string, name: string, args = {}) =>
  run("/openrouter", {
    method: "POST",
    headers: {
      ...bearer(token).headers,
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name, arguments: args },
    }),
  });
async function toolResult(response: Response) {
  expect(response.status).toBe(200);
  return (
    await response.json<{
      result: { isError?: boolean; content: { text: string }[] };
    }>()
  ).result;
}

it.each([
  ["off", "Hub access required", "Access managed by Hub"],
  ["dashboard", "Vocs account required", "Private dashboard"],
  ["byok", "Vocs account required", "Private dashboard"],
])(
  "labels production auth views when self-service is %s",
  async (mode, note, role) => {
    const run = at({ HUB_SELF_SERVICE_MODE: mode });
    const expectNote = (html: string) => {
      expect(html).toContain(`</svg>${note}</span>`);
      expect(html).toContain(`<span>${note}</span>`);
      expect(html).not.toMatch(/Private by invitation|Invite only/);
    };
    for (const [path, status] of [
      ["/login", 200],
      ["/login/error", 200],
      ["/account", 200],
      ["/oauth/authorize?client_id=x", 401],
      ["/api/oauth/grants", 401],
    ] as const) {
      const response = await run(path);
      expect(response.status, path).toBe(status);
      const html = await response.text();
      expectNote(html);
      if (mode === "off" && path === "/login")
        expect(html).toContain(
          "Signing in does not grant dashboard or tool access; an operator controls those permissions.",
        );
    }
    if (mode === "off") {
      const ungranted = await signIn("copy-without-grant", run);
      const denied = await run("/dashboard", withCookie(ungranted));
      expect(denied.status).toBe(403);
      expect(await denied.json()).toEqual({ error: "insufficient_scope" });
    }
    const manual = await signIn("existing-manual", run);
    for (const path of ["/", "/dashboard"]) {
      const page = await run(path, withCookie(manual));
      expect(page.status, path).toBe(200);
      const html = await page.text();
      expect(html).toContain('<div class="v-me-name">Vocs account</div>');
      expect(html).toContain(`<div class="v-me-role">${role}</div>`);
      expect(html).not.toContain("Invite only");
    }
    const pending = await consent(run, manual, await register(run), [
      "models:read",
    ]);
    expect(pending.status).toBe(200);
    expectNote(pending.html);
  },
);

it("opens only dashboard/catalog and consented models in the first stage; mode and realm fail closed", async () => {
  const run = at(dashboard);
  const alice = await signIn("dashboard-only", run);
  expect(await census("dashboard-only")).toEqual([
    "audio:read",
    "dashboard:manage",
    "models:read",
    "speech:write",
  ]);
  for (const path of ["/login", "/login/error", "/account", "/dashboard"]) {
    const response = await run(path, withCookie(alice));
    expect(response.status).toBe(200);
    expect(await response.text()).not.toMatch(/invitation|invite only/i);
  }
  expect(await catalog(run, alice)).toMatchObject({
    connections: [{ accountScopes: ["models:read"] }],
  });
  for (const path of [
    "/api/key",
    "/api/policy",
    "/api/speech",
    "/api/approve",
    "/api/clients",
  ])
    expect((await run(path, post({}, alice))).status, path).toBe(403);
  expect((await run("/api/status", withCookie(alice))).status).toBe(200);
  expect(
    (await run("/api/connections?subject=somebody-else", withCookie(alice)))
      .status,
  ).toBe(400);
  expect(
    (
      await run("/api/connections", {
        headers: { cookie: alice, Origin: "https://outside.invalid" },
      })
    ).status,
  ).toBe(403);
  expect((await run("/api/status", bearer("non-vocs-jwt"))).status).toBe(403);
  expect(
    (
      await run("/api/status", {
        headers: { cookie: alice, "Cf-Access-Jwt-Assertion": "not-a-login" },
      })
    ).status,
  ).toBe(401);
  expect((await run("/openrouter", withCookie(alice))).status).toBe(401);
  for (const path of [
    "/vocs-code",
    "/vocs-code/oauth/authorize",
    "/.well-known/oauth-authorization-server/vocs-code",
  ])
    expect((await run(path, withCookie(alice))).status).toBe(404);

  const client = await register(run);
  expect((await consent(run, alice, client)).status).toBe(403);
  const pending = await consent(run, alice, client, ["models:read"]);
  expect(pending.status).toBe(200);
  expect(pending.html).not.toMatch(/invitation/i);
  expect((await run("/oauth/authorize?client_id=x")).status).toBe(401);
  expect(await (await run("/oauth/authorize?client_id=x")).text()).not.toMatch(
    /invitation/i,
  );
  expect(
    await db
      .prepare(
        "SELECT 1 FROM hub_oauth_connection WHERE subject='dashboard-only'",
      )
      .first(),
  ).toBeNull();
  const issued = await credentials(
    await exchange(run, client, await code(await pending.approve())),
  );
  expect(
    (await toolResult(await rpc(run, issued.access_token, "openrouter_models")))
      .isError,
  ).toBeFalsy();
  expect(
    (await rpc(at(byok), issued.access_token, "openrouter_speech")).status,
  ).toBe(403);
  expect(
    (await rpc(at({}), issued.access_token, "openrouter_models")).status,
  ).toBe(401);
  expect((await refresh(at({}), client, issued.refresh_token)).status).toBe(
    400,
  );
  expect(
    (await catalog(at({ ...byok, KEY_ENCRYPTION_KEY: undefined }), alice))
      .connections[0].accountScopes,
  ).toEqual(["models:read"]);
  const manualOff = at({ ...byok, OAUTH_ENABLED: "false" });
  expect(
    (
      await manualOff(
        "/api/clients",
        post(
          { clientId: "dots", scopes: ["models:read"], consent: true },
          alice,
        ),
      )
    ).status,
  ).toBe(403);
  expect(
    await (await manualOff("/api/status", withCookie(alice))).json(),
  ).toMatchObject({ providerSetup: false, clientAccess: false });
});

it("never enrolls via the preview, other identity realms or the staging/controller entry", async () => {
  const mock: Route = (path, init) =>
    preview.fetch(new Request(origin + path, init), {
      ...cfg,
      ...byok,
      NATIVE_CATALOG_ENABLED: "true",
    });
  const previewCookie = await signIn("retired-preview-first", mock);
  expect(
    (await mock("/api/connections", withCookie(previewCookie))).status,
  ).toBe(403);
  expect(await census("retired-preview-first")).toEqual([]);
  expect(await (await mock("/")).text()).toContain("Public design preview");
  for (const path of ["/login", "/login/error", "/account"]) {
    expect(await (await mock(path)).text()).toContain("Private by invitation");
  }
  const stageEnv: StagingEnv & typeof byok = {
    ...byok,
    LOGIN_DB: db,
    PUBLIC_ORIGIN: STAGING_LOGIN.origin,
    LOGIN_PROFILE: "staging",
    OAUTH_KV: cfg.OAUTH_KV,
    PRODUCT_LOGIN_ENABLED: "true",
    CAPABILITY_AUTH_ENABLED: "true",
    APP_MODE: "production",
    STAGING_ENABLED: "true",
    LIVE_PROVIDER: "disabled",
    OAUTH_ENABLED: "true",
  };
  const stage: Route = async (path, init) => {
    const ctx = createExecutionContext();
    const response = await staging.fetch(
      new Request(STAGING_LOGIN.origin + path, init),
      stageEnv,
      ctx,
    );
    await waitOnExecutionContext(ctx);
    return response;
  };
  const cookie = await signIn("staging-first", stage, STAGING_LOGIN);
  expect(await census("staging-first")).toEqual([]);
  expect((await stage("/api/connections", withCookie(cookie))).status).toBe(
    403,
  );
  expect(
    (await stage("/api/key", post({}, cookie, {}, STAGING_LOGIN.origin)))
      .status,
  ).toBe(403);
  expect((await stage("/vocs-code", withCookie(cookie))).status).toBe(404);
  for (const path of [
    "/",
    "/login",
    "/login/error",
    "/account",
    "/oauth/authorize?client_id=x",
  ]) {
    expect(await (await stage(path)).text()).toContain("Private by invitation");
  }
  expect((await at(byok)("/api/connections", withCookie(cookie))).status).toBe(
    401,
  );
  expect(
    (
      await at({ ...byok, LOGIN_PROFILE: "staging" })(
        "/dashboard",
        withCookie(cookie),
      )
    ).status,
  ).toBe(503);
});

it("uses the lower stage for the first callback after step-down, even for a flow started in BYOK", async () => {
  const paid = at(byok),
    lowered = at(dashboard),
    owner = "flag-step-down";
  const original = await signIn(owner, paid);
  const client = await register(paid);
  const issued = await credentials(
    await exchange(
      paid,
      client,
      await code(await (await consent(paid, original, client)).approve()),
    ),
  );
  const active = await credentials(
    await refresh(paid, client, issued.refresh_token),
  );
  expect(
    (await rpc(paid, active.access_token, "openrouter_models")).status,
  ).toBe(200);
  const before = await census(owner);
  const finish = await start(paid);
  network.mockResolvedValueOnce(Response.json(assertion(owner)));
  const callback = await finish(lowered);
  expect(callback.headers.get("Location")).toBe("/account");
  const relogged = cookies(callback);
  expect(
    (await catalog(lowered, relogged)).connections[0].accountScopes,
  ).toEqual(["models:read"]);
  expect((await lowered("/api/key", post({}, relogged))).status).toBe(403);
  expect((await lowered("/api/policy", post({}, relogged))).status).toBe(403);
  expect((await consent(lowered, relogged, client)).status).toBe(403);
  expect(
    (await rpc(lowered, active.access_token, "openrouter_models")).status,
  ).toBe(401);
  expect((await refresh(lowered, client, active.refresh_token)).status).toBe(
    400,
  );
  expect(await census(owner)).toEqual(before);
  expect(
    await (await lowered("/api/status", withCookie(relogged))).json(),
  ).toMatchObject({ keyConnected: false, jobs: [], reservedToday: 0 });

  const first = await start(paid),
    off = at({ HUB_SELF_SERVICE_MODE: "off" });
  network.mockResolvedValueOnce(Response.json(assertion("first-callback-off")));
  const issuedOff = await first(off);
  expect(issuedOff.headers.get("Location")).toBe("/account");
  expect((await off("/dashboard", withCookie(cookies(issuedOff)))).status).toBe(
    403,
  );
  expect(await census("first-callback-off")).toEqual([]);
});

it("keeps a verified native catalog bearer read-only and requires an already enrolled Hub principal", async () => {
  const run = at({
    ...byok,
    NATIVE_CATALOG_ENABLED: "true",
    NATIVE_CATALOG_CLIENT_SECRET: "fixture-introspection",
  });
  const owner = "native-self-service",
    nativeIssuer = issuer + "/api/auth";
  const { privateKey, publicKey } = await generateKeyPair("ES256");
  const jwk = { ...(await exportJWK(publicKey)), kid: "fixture" };
  const iat = Math.floor(Date.now() / 1000);
  const claims = {
    iss: nativeIssuer,
    sub: owner,
    aud: origin + "/api/connections",
    iat,
    exp: iat + 300,
    azp: "vocs-code",
    sid: "fixture-session",
    scope: "catalog:read",
  };
  const access = await new SignJWT(claims)
    .setProtectedHeader({ alg: "ES256", kid: "fixture", typ: "at+jwt" })
    .sign(privateKey);
  network.mockImplementation(async (url) => {
    if (String(url) === nativeIssuer + "/jwks")
      return Response.json({ keys: [jwk] });
    expect(url).toBe(nativeIssuer + "/oauth2/introspect");
    return Response.json({
      ...claims,
      client_id: claims.azp,
      active: true,
      token_type: "Bearer",
    });
  });
  const auth = bearer(access);
  expect((await run("/api/connections", auth)).status).toBe(403);
  expect(await census(owner)).toEqual([]);
  const session = await signIn(owner, run);
  const native = await run("/api/connections", auth);
  expect(native.status).toBe(200);
  expect(await native.json()).toEqual(await catalog(run, session));
  expect((await run("/api/status", auth)).status).toBe(403);
  expect((await rpc(run, access, "openrouter_models")).status).toBe(401);
  await revokeScope(owner, "dashboard:manage");
  expect((await run("/api/connections", auth)).status).toBe(403);
});

it("rechecks OAuth consent, code, refresh and access against durable removal, ownership and suspension", async () => {
  const run = at(byok),
    subject = "revocation-alice";
  let alice = await signIn(subject, run);
  const bob = await signIn("revocation-bob", run),
    client = await register(run);
  const pending = await consent(run, alice, client);
  expect(pending.status).toBe(200);
  expect((await pending.approve(bob)).status).toBe(400);
  const issued = await credentials(
    await exchange(run, client, await code(await pending.approve())),
  );
  const {
    grants: [{ id }],
  } = await (
    await run("/api/oauth/grants", withCookie(alice))
  ).json<{ grants: { id: string }[] }>();
  const revoke = (cookie: string) =>
    run("/api/oauth/grants/" + id, {
      method: "DELETE",
      headers: { Origin: origin, cookie },
    });
  expect(
    await (await run("/api/oauth/grants", withCookie(bob))).json(),
  ).toEqual({ grants: [] });
  expect((await revoke(bob)).status).toBe(200);
  expect(
    (await rpc(run, issued.access_token, "openrouter_models")).status,
  ).toBe(200);
  const inFlightCode = await code(
    await (await consent(run, alice, client)).approve(),
  );
  await revokeScope(subject, "speech:write");
  expect((await exchange(run, client, inFlightCode)).status).toBe(400);
  expect(
    (await rpc(run, issued.access_token, "openrouter_models")).status,
  ).toBe(401);
  expect((await refresh(run, client, issued.refresh_token)).status).toBe(400);
  alice = await signIn(subject, run);
  expect((await catalog(run, alice)).connections[0].accountScopes).toEqual([
    "models:read",
    "audio:read",
  ]);
  expect((await run("/api/key", post({}, alice))).status).toBe(403);
  expect((await consent(run, alice, client)).status).toBe(403);
  expect((await revoke(alice)).status).toBe(200);
  const model = await credentials(
    await exchange(
      run,
      client,
      await code(
        await (await consent(run, alice, client, ["models:read"])).approve(),
      ),
    ),
  );
  await db
    .prepare(
      "UPDATE hub_login_principal SET disabled_at=? WHERE issuer=? AND subject=?",
    )
    .bind(Date.now(), issuer, subject)
    .run();
  expect((await run("/api/status", withCookie(alice))).status).toBe(401);
  expect((await run("/api/connections", withCookie(alice))).status).toBe(401);
  expect((await rpc(run, model.access_token, "openrouter_models")).status).toBe(
    401,
  );
  expect((await refresh(run, client, model.refresh_token)).status).toBe(400);
  const complete = await start(run);
  network.mockResolvedValueOnce(Response.json(assertion(subject)));
  expect((await complete()).headers.get("Location")).toBe("/login/error");
  expect(await census(subject)).not.toContain("speech:write");
  await db
    .prepare(
      "UPDATE hub_login_principal SET disabled_at=NULL WHERE issuer=? AND subject=?",
    )
    .bind(issuer, subject)
    .run();
  await revokeScope(subject, "dashboard:manage");
  alice = await signIn(subject, run);
  expect((await run("/dashboard", withCookie(alice))).status).toBe(403);
  expect((await rpc(run, model.access_token, "openrouter_models")).status).toBe(
    401,
  );
  expect((await catalog(run, bob)).connections[0].accountScopes).toEqual(tools);
});

it("uses two tenants' encrypted BYOK, own jobs, exact approvals, budgets and private audio through MCP", async () => {
  const run = at(byok);
  const owners = ["byok-alice", "byok-bob"];
  const [alice, bob] = [
    await signIn(owners[0], run),
    await signIn(owners[1], run),
  ];
  expect((await catalog(run, alice)).account.id).not.toBe(
    (await catalog(run, bob)).account.id,
  );
  const key = (owner: string) => "sk-or-v1-fixture-not-a-secret-" + owner;
  const keys: string[] = [],
    quoted: string[] = [];
  for (const owner of owners) {
    const stub = cfg.TENANTS.getByName(await digest(issuer + "\0" + owner));
    await runInDurableObject(stub, async (instance) => {
      Reflect.set(instance, "env", cfg);
    });
  }
  network.mockImplementation(async (url, init) => {
    if (url === PRICE_URL) {
      quoted.push(url);
      return Response.json({
        data: {
          id: MODEL,
          endpoints: [{ pricing: { prompt: "0.000016", completion: "0" } }],
        },
      });
    }
    expect(url).toBe("https://openrouter.ai/api/v1/audio/speech");
    const authorization = new Headers(init?.headers).get("Authorization")!;
    keys.push(authorization);
    return new Response("synthetic audio", {
      headers: { "Content-Type": "audio/mpeg" },
    });
  });
  const client = await register(run);
  const connect = async (cookie: string) =>
    (
      await credentials(
        await exchange(
          run,
          client,
          await code(await (await consent(run, cookie, client)).approve()),
        ),
      )
    ).access_token;
  const [tA, tB] = [await connect(alice), await connect(bob)];
  const a = { text: "Alice fixture text", requestId: crypto.randomUUID() };
  const speech = (token: string, input = a) =>
    rpc(run, token, "openrouter_speech", input).then(toolResult);
  const status = async (cookie: string) =>
    (await run("/api/status", withCookie(cookie))).json();
  const save = (
    cookie: string,
    owner: string,
    accept: boolean,
    extra?: Record<string, string>,
  ) =>
    run("/api/key", post({ key: key(owner), consent: accept }, cookie, extra));
  expect((await speech(tA)).content[0].text).toBe("provider_key_required");
  expect(quoted).toHaveLength(0);
  expect((await save(alice, owners[0], false)).ok).toBe(false);
  expect(await status(alice)).toMatchObject({ keyConnected: false });
  expect(
    (await save(alice, owners[0], true, { "X-Vocs-Intent": "" })).status,
  ).toBe(403);
  expect(
    (await save(alice, owners[0], true, { Origin: "https://outside.invalid" }))
      .status,
  ).toBe(403);
  expect((await save(alice, owners[0], true)).status).toBe(200);
  expect(await status(alice)).toMatchObject({
    keyConnected: true,
    policy: { approvalRequired: true, dailyMicros: 1_000_000 },
  });
  expect(await status(bob)).toMatchObject({ keyConnected: false, jobs: [] });
  const tenant = await digest(issuer + "\0" + owners[0]);
  const saved = await runInDurableObject(
    cfg.TENANTS.getByName(tenant),
    async (_, state) =>
      state.storage.sql
        .exec<{ value: string }>("SELECT value FROM kv WHERE key='key'")
        .one().value,
  );
  expect(saved).not.toContain(key(owners[0]));
  expect(await unseal(JSON.parse(saved).encrypted, tenant, cfg)).toBe(
    key(owners[0]),
  );
  await expect(
    unseal(
      JSON.parse(saved).encrypted,
      await digest(issuer + "\0" + owners[1]),
      cfg,
    ),
  ).rejects.toThrow();
  expect((await save(bob, owners[1], true)).status).toBe(200);
  expect(
    (
      await run(
        "/api/policy",
        post(
          { dailyMicros: 100000, approvalRequired: true, retentionHours: 1 },
          alice,
        ),
      )
    ).status,
  ).toBe(200);
  expect(JSON.parse((await speech(tA)).content[0].text).status).toBe("pending");
  expect(await status(alice)).toMatchObject({ reservedToday: 0 });
  expect((await run("/api/approve", post(a, bob))).status).toBe(404);
  expect(
    (await run("/api/approve", post({ ...a, text: "different" }, alice)))
      .status,
  ).toBe(409);
  expect(
    (
      await run("/api/approve", {
        ...post(a),
        headers: { ...post(a).headers, ...bearer(tA).headers },
      })
    ).status,
  ).toBe(403);
  expect(keys).toEqual([]);
  expect((await run("/api/approve", post(a, alice))).status).toBe(200);
  const done = JSON.parse((await speech(tA)).content[0].text);
  expect(done).toMatchObject({ status: "complete", reservedUsd: 0.1 });
  expect(JSON.parse((await speech(tA)).content[0].text)).toEqual(done);
  expect(keys).toEqual(["Bearer " + key(owners[0])]);
  expect(await status(alice)).toMatchObject({ reservedToday: 100000 });
  expect(await status(bob)).toMatchObject({ reservedToday: 0, jobs: [] });
  const next = { ...a, requestId: crypto.randomUUID() };
  expect(JSON.parse((await speech(tA, next)).content[0].text).status).toBe(
    "pending",
  );
  expect((await run("/api/approve", post(next, alice))).status).toBe(200);
  expect((await speech(tA, next)).content[0].text).toBe(
    "daily_budget_exceeded",
  );
  // The OAuth wrapper masks a missing tenant artifact with its generic error.
  const deniedAudio = await run(done.audioPath, bearer(tB));
  expect(deniedAudio.ok).toBe(false);
  expect(await deniedAudio.json()).toEqual({
    error: "temporarily_unavailable",
  });
  const audio = await run(done.audioPath, bearer(tA));
  expect(audio.status).toBe(200);
  expect(new TextDecoder().decode(await audio.arrayBuffer())).toBe(
    "synthetic audio",
  );
  const ownedAudio = done.audioPath.replace("/openrouter", "");
  expect((await run(ownedAudio, withCookie(bob))).status).toBe(404);
  expect(
    (
      await run("/api" + ownedAudio, {
        method: "DELETE",
        headers: { ...post({}, bob).headers },
      })
    ).status,
  ).toBe(404);
  expect(keys).toEqual(["Bearer " + key(owners[0])]);
  const requestB = { ...a, text: "Bob fixture text" }; // Same request ID, separate tenant.
  expect(JSON.parse((await speech(tB, requestB)).content[0].text).status).toBe(
    "pending",
  );
  expect((await run("/api/approve", post(requestB, bob))).status).toBe(200);
  expect(JSON.parse((await speech(tB, requestB)).content[0].text).status).toBe(
    "complete",
  );
  expect(keys).toEqual(owners.map((owner) => "Bearer " + key(owner)));
  expect(quoted).toHaveLength(2);
});
