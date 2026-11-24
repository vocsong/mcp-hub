// Offline workerd regression for compiled Wrangler dry-run bundles.
// node scripts/check-vocs-code-oauth.mjs dist-staging/staging.js dist-vocs-code-oauth/entry.js [relay/entry.js]
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { Log, LogLevel, Miniflare, convertV4MiniflareOptions } from "miniflare";
import { unstable_splitSqlQuery as splitSql } from "wrangler";

const [hubBundle, authorityBundle, relayBundle, extra] = process.argv.slice(2);
assert(
  hubBundle && authorityBundle && !extra,
  "Pass staging.js and Vocs Code OAuth entry.js, optionally followed by relay entry.js",
);

const origin = "https://vocs-mcp-staging.vocs.workers.dev";
const loginIssuer = "https://vocs-login-staging.vocs.workers.dev";
const relayOrigin = "https://relay.local";
const resourcePath = "/vocs-code";
const resource = origin + resourcePath;
const openRouter = origin + "/openrouter";
const scope = "control:discover";
const serverMetadata = "/.well-known/oauth-authorization-server";
const resourceMetadata = "/.well-known/oauth-protected-resource";
const authorizePath = `${resourcePath}/oauth/authorize`;
const tokenPath = `${resourcePath}/oauth/token`;
const connectionsPath = `${resourcePath}/connections`;
const client = {
  id: "LocalOAuthTest01",
  name: "Local discovery regression",
  redirectUri: "http://127.0.0.1:43109/callback",
};
const wrongCallback = "http://127.0.0.1:43110/callback";
// Synthetic client ID, exact HTTPS callback observed in ChatGPT's user-defined OAuth setup.
const chatGptClient = {
  id: "ChatGptFixture01",
  name: "ChatGPT public-client regression",
  redirectUri: "https://chatgpt.com/connector_platform_oauth_redirect",
};
const account = "vocs-v1";
const toolNames = [
  "capabilities",
  "computers_list",
  "projects_list",
  "sessions_get",
  "sessions_list",
];
const random = () => randomBytes(32).toString("base64url");
const digest = (value) =>
  createHash("sha256").update(value).digest("base64url");
const loginDb = { LOGIN_DB: "offline-vocs-code-oauth-login" };
let outboundCalls = 0;
const outboundService = () => {
  outboundCalls++;
  return new Response(null, { status: 503 });
};
const bundle = (file) => ({
  scriptPath: path.resolve(file),
  modules: true,
  modulesRoot: path.dirname(path.resolve(file)),
});
const hubCompatibility = {
  compatibilityDate: "2026-11-08",
  compatibilityFlags: ["nodejs_compat", "global_fetch_strictly_public"],
};
// Only the relay is replaceable: the OAuth provider, its SQLite DO, login lookup
// and named staging bindings all run as built. The fixture handles one RPC only.
const relayFixture = `import { WorkerEntrypoint } from 'cloudflare:workers';
export default { fetch() { return new Response(null, { status: 404 }); } };
export class ControlDiscovery extends WorkerEntrypoint {
  async discover(request, principal) {
    const now = Date.now();
    if (request.url !== ${JSON.stringify(resource)} || request.method !== 'POST' ||
        [...request.headers.keys()].some((key) => !['accept', 'content-type', 'mcp-protocol-version'].includes(key)) ||
        request.headers.get('content-type') !== 'application/json' ||
        principal?.accountId !== ${JSON.stringify(account)} ||
        !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(principal.controllerId) ||
        !Number.isSafeInteger(principal.validUntil) || principal.validUntil <= now || principal.validUntil > now + 30000 ||
        JSON.stringify(principal.scopes) !== ${JSON.stringify(JSON.stringify([scope]))}) {
      return Response.json({ error: 'unexpected discovery principal or request' }, { status: 400 });
    }
    const call = await request.json();
    if (call.jsonrpc !== '2.0' || call.method !== 'tools/list') {
      return Response.json({ error: 'unexpected discovery method' }, { status: 400 });
    }
    return Response.json({ jsonrpc: '2.0', id: call.id,
      result: { tools: ${JSON.stringify(toolNames)}.map((name) => ({ name })) } });
  }
}`;
const mf = new Miniflare(
  convertV4MiniflareOptions({
    host: "127.0.0.1",
    port: 0,
    log: new Log(LogLevel.NONE),
    handleStructuredLogs: () => {}, // Never print cookies, proofs, codes or tokens.
    workers: [
      {
        name: "hub-staging",
        routes: [`${origin}/*`],
        ...bundle(hubBundle),
        ...hubCompatibility,
        outboundService,
        bindings: {
          APP_MODE: "production",
          LOGIN_PROFILE: "staging",
          PUBLIC_ORIGIN: origin,
          STAGING_ENABLED: "true",
          PRODUCT_LOGIN_ENABLED: "true",
          CAPABILITY_AUTH_ENABLED: "true",
          OAUTH_ENABLED: "true",
          LIVE_PROVIDER: "disabled",
          VOCS_CODE_DISCOVERY_ENABLED: "true",
        },
        d1Databases: loginDb,
        kvNamespaces: ["OAUTH_KV"],
        serviceBindings: {
          VOCS_CODE_AUTHORIZATION: {
            name: "vocs-code-oauth",
            entrypoint: "VocsCodeAuthorization",
          },
          VOCS_CODE_DISCOVERY: {
            name: "relay",
            entrypoint: "ControlDiscovery",
          },
        },
      },
      {
        name: "vocs-code-oauth",
        ...bundle(authorityBundle),
        ...hubCompatibility,
        outboundService,
        bindings: {
          VOCS_CODE_OAUTH_ENABLED: "true",
          VOCS_CODE_CONSENT_SECRET: random(),
          VOCS_CODE_CLIENTS: JSON.stringify([client, chatGptClient]),
        },
        d1Databases: loginDb,
        durableObjects: {
          VOCS_CODE_OAUTH_STATE: {
            className: "DiscoveryAuthorization",
            useSQLite: true,
          },
        },
      },
      {
        name: "relay",
        routes: [`${relayOrigin}/*`],
        compatibilityDate: "2026-01-15",
        outboundService,
        ...(relayBundle
          ? {
              ...bundle(relayBundle),
              compatibilityFlags: ["nodejs_compat"],
              bindings: {
                RELAY_ACCOUNT: account,
                CONTROL_DISCOVERY_ENABLED: "1",
                ACCOUNT_ASSERTION_SECRET: random(),
                ENROLL_TOKEN: random(),
              },
              durableObjects: {
                HUB: { className: "Hub", useSQLite: true },
                ENROLLMENTS: {
                  className: "EnrollmentDirectory",
                  useSQLite: true,
                },
              },
            }
          : { script: relayFixture, modules: true }),
      },
    ],
  }),
);

const request = (url, init) =>
  mf.dispatchFetch(url, { ...init, redirect: "manual" });
const hub = (route, init) => request(origin + route, init);
const parameters = (fields) =>
  new URLSearchParams(
    Object.entries(fields).filter(([, value]) => value !== null),
  );
function form(route, fields, cookie) {
  return hub(route, {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      ...(cookie ? { Cookie: cookie, Origin: origin } : {}),
    },
    body: parameters(fields).toString(),
  });
}
const tokenForm = (fields) =>
  form(tokenPath, { client_id: client.id, ...fields });
const refresh = (refreshToken, clientId = client.id) =>
  tokenForm({
    client_id: clientId,
    grant_type: "refresh_token",
    resource,
    refresh_token: refreshToken,
  });
async function revoke(token, hint, clientId = client.id) {
  const response = await tokenForm({
    client_id: clientId,
    token,
    token_type_hint: hint,
  });
  status(response, 200, `RFC 7009 ${hint} revocation`);
  assert(
    (await response.text()) === "",
    "revocation returned an unexpected body",
  );
}
function mcp(url, token, headers) {
  return request(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...headers,
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
  });
}

// Assert scalar statuses and boolean predicates, not dynamic credentials or raw responses.
const status = (response, expected, label) =>
  assert.equal(response.status, expected, label);
async function json(response, expected, label) {
  status(response, expected, label);
  assert(
    response.headers.get("Content-Type")?.startsWith("application/json"),
    `${label}: expected JSON`,
  );
  return response.json();
}
async function rejected(response, expected, error, label) {
  const body = await json(response, expected, label);
  assert(body?.error === error, `${label}: expected ${error}`);
  assert(
    !body.access_token && !body.refresh_token,
    `${label}: returned credentials`,
  );
  assert(!response.headers.has("Location"), `${label}: unexpected redirect`);
}
async function credentials(response, label) {
  const body = await json(response, 200, label);
  assert(
    response.headers.get("Cache-Control")?.includes("no-store"),
    `${label}: token caching allowed`,
  );
  assert(
    body?.token_type?.toLowerCase() === "bearer" && body.scope === scope,
    `${label}: wrong grant`,
  );
  assert(
    Number.isSafeInteger(body.expires_in) && body.expires_in > 0,
    `${label}: missing expiry`,
  );
  assert(
    typeof body.access_token === "string" && body.access_token.length > 0,
    `${label}: missing access token`,
  );
  assert(
    typeof body.refresh_token === "string" && body.refresh_token.length > 0,
    `${label}: missing refresh token`,
  );
  assert(
    body.access_token !== body.refresh_token,
    `${label}: token types not distinct`,
  );
  return body;
}
async function allowedDiscovery(bearer, label) {
  const result = await json(await mcp(resource, bearer), 200, label);
  assert(
    result?.jsonrpc === "2.0" && result.id === 1 && !result.error,
    `${label}: invalid JSON-RPC result`,
  );
  const names = result.result?.tools?.map(({ name }) => name).sort();
  assert(
    JSON.stringify(names) === JSON.stringify(toolNames),
    `${label}: unexpected discovery tool surface`,
  );
}
async function deniedDiscovery(bearer, label, headers) {
  const response = await mcp(resource, bearer, headers);
  await rejected(response, 401, "authentication_required", label);
  assert(
    response.headers.get("WWW-Authenticate") ===
      `Bearer resource_metadata="${origin}${resourceMetadata}${resourcePath}", scope="${scope}"`,
    `${label}: wrong bearer challenge`,
  );
}

async function addMapping(db, subject, relayAccount) {
  const record = await db
    .prepare(
      "INSERT INTO hub_vocs_code_binding (issuer,subject,relay_account) VALUES (?,?,?) RETURNING binding_id",
    )
    .bind(loginIssuer, subject, relayAccount)
    .first();
  assert(
    /^[a-f0-9]{32}$/.test(record?.binding_id),
    "mapping did not receive a binding id",
  );
  return record.binding_id;
}
async function seedSession(db, subject, relayAccount) {
  const session = random(); // 32 bytes -> 43 base64url chars, as issued by Vocs Login.
  const now = Date.now();
  await db.batch([
    db
      .prepare("INSERT INTO hub_login_principal (issuer,subject) VALUES (?,?)")
      .bind(loginIssuer, subject),
    db
      .prepare(
        `INSERT INTO hub_login_session (token_hash,browser_hash,issuer,subject,authenticated_at,expires_at)
       VALUES (?,?,?,?,?,?)`,
      )
      .bind(
        digest(session),
        digest(random()),
        loginIssuer,
        subject,
        now,
        now + 30 * 60_000,
      ),
  ]);
  return {
    subject,
    cookie: `__Host-mcp.session=${session}`,
    bindingId: await addMapping(db, subject, relayAccount),
  };
}

function authorization(overrides = {}, registration = client) {
  const verifier = random();
  const state = random();
  const params = parameters({
    client_id: registration.id,
    redirect_uri: registration.redirectUri,
    response_type: "code",
    scope,
    resource,
    code_challenge: digest(verifier),
    code_challenge_method: "S256",
    state,
    ...overrides,
  });
  return { route: `${authorizePath}?${params}`, verifier, state };
}
function hiddenFields(html, names) {
  const inputs = [...html.matchAll(/<input\b[^>]*>/gi)].map(([tag]) => tag);
  const attribute = (tag, name) =>
    tag
      .match(new RegExp(`\\s${name}=(?:"([^"]*)"|'([^']*)')`, "i"))
      ?.slice(1)
      .find((v) => v !== undefined);
  return Object.fromEntries(
    names.map((name) => {
      const matches = inputs.filter(
        (tag) =>
          attribute(tag, "type") === "hidden" &&
          attribute(tag, "name") === name,
      );
      assert.equal(matches.length, 1, `expected one hidden ${name} input`);
      const value = attribute(matches[0], "value");
      assert(value, `missing hidden ${name} value`);
      return [name, value];
    }),
  );
}
async function consent(owner, registration = client) {
  const flow = authorization({}, registration);
  const response = await hub(flow.route, {
    headers: { Cookie: owner.cookie, "Sec-Fetch-Site": "cross-site" },
  });
  status(response, 200, "cross-site consent GET with staging session");
  const page = await response.text();
  assert(
    page.includes(registration.redirectUri) && page.includes(scope),
    "consent did not show exact callback and scope",
  );
  const fields = hiddenFields(page, ["client_id", "handle", "proof"]);
  assert(fields.client_id === registration.id, "consent used wrong client");
  const cookies = response.headers
    .getSetCookie()
    .filter((cookie) => /^__Host-oauth-consent-[a-f0-9]{16}=/.test(cookie));
  assert.equal(cookies.length, 1, "consent cookie not relayed by staging");
  return {
    ...flow,
    fields,
    registration,
    consentCookie: cookies[0].split(";")[0],
  };
}
function decide(flow, owner, decision = "approve") {
  return form(
    authorizePath,
    { ...flow.fields, decision },
    `${owner.cookie}; ${flow.consentCookie}`,
  );
}
function callback(response, flow, label) {
  status(response, 302, label);
  // Inspect Location without following it. No external callback is contacted.
  const url = new URL(response.headers.get("Location"));
  assert(
    url.origin + url.pathname === flow.registration.redirectUri &&
      !url.hash &&
      !url.username &&
      !url.password,
    `${label}: wrong callback`,
  );
  assert(
    url.searchParams.getAll("state").length === 1 &&
      url.searchParams.get("state") === flow.state,
    `${label}: state not preserved`,
  );
  assert(
    url.searchParams.getAll("iss").length === 1 &&
      url.searchParams.get("iss") === resource,
    `${label}: wrong response issuer`,
  );
  return url.searchParams;
}
async function approve(owner, flow) {
  const params = callback(await decide(flow, owner), flow, "approve consent");
  const code = params.get("code");
  assert(
    code && params.getAll("code").length === 1 && !params.has("error"),
    "callback did not return one code",
  );
  return {
    client_id: flow.registration.id,
    grant_type: "authorization_code",
    redirect_uri: flow.registration.redirectUri,
    code,
    code_verifier: flow.verifier,
    resource,
  };
}
const issue = async (owner) =>
  credentials(
    await tokenForm(await approve(owner, await consent(owner))),
    "exchange code",
  );

let phase = "start local workerd";
try {
  await mf.ready;
  const db = await mf.getD1Database("LOGIN_DB", "hub-staging");
  for (const migration of [
    "login/0001_product_sessions.sql",
    "vocs-code/0001_discovery_accounts.sql",
  ]) {
    phase = `apply migrations/${migration}`;
    const sql = await readFile(
      new URL(`../migrations/${migration}`, import.meta.url),
      "utf8",
    );
    // Wrangler's D1 parser keeps CREATE TRIGGER ... BEGIN ...; END intact.
    await db.batch(splitSql(sql).map((statement) => db.prepare(statement)));
  }
  phase = "seed synthetic staging sessions and account mappings";
  const owner = await seedSession(db, "offline-owner", account);
  const other = await seedSession(db, "offline-other", "github:123456789");

  phase = "isolated issuer, resources and private entrypoints";
  const protectedResource = await json(
    await hub(resourceMetadata + resourcePath),
    200,
    "discovery resource metadata",
  );
  assert(
    protectedResource.resource === resource &&
      JSON.stringify(protectedResource.authorization_servers) ===
        JSON.stringify([resource]) &&
      JSON.stringify(protectedResource.scopes_supported) ===
        JSON.stringify([scope]) &&
      JSON.stringify(protectedResource.bearer_methods_supported) ===
        '["header"]',
    "discovery resource metadata mismatch",
  );
  const issuer = await json(
    await hub(serverMetadata + resourcePath),
    200,
    "discovery issuer metadata",
  );
  assert(
    issuer.issuer === resource &&
      issuer.authorization_endpoint === origin + authorizePath &&
      issuer.token_endpoint === origin + tokenPath &&
      issuer.revocation_endpoint === issuer.token_endpoint,
    "discovery issuer endpoints mismatch",
  );
  assert(
    JSON.stringify(issuer.scopes_supported) === JSON.stringify([scope]) &&
      issuer.authorization_response_iss_parameter_supported === true &&
      JSON.stringify(issuer.token_endpoint_auth_methods_supported) ===
        '["none"]' &&
      JSON.stringify(issuer.code_challenge_methods_supported) === '["S256"]' &&
      JSON.stringify(issuer.grant_types_supported?.sort()) ===
        '["authorization_code","refresh_token"]' &&
      !issuer.registration_endpoint &&
      issuer.client_id_metadata_document_supported === false,
    "discovery issuer capabilities mismatch",
  );
  const legacyIssuer = await json(
    await hub(serverMetadata),
    200,
    "OpenRouter issuer metadata",
  );
  assert(
    legacyIssuer.issuer === origin &&
      legacyIssuer.authorization_endpoint === `${origin}/oauth/authorize` &&
      legacyIssuer.token_endpoint === `${origin}/oauth/token` &&
      JSON.stringify(legacyIssuer.scopes_supported) === '["models:read"]',
    "OpenRouter issuer metadata mismatch",
  );
  const legacyResource = await json(
    await hub(`${resourceMetadata}/openrouter`),
    200,
    "OpenRouter resource metadata",
  );
  assert(
    legacyResource.resource === openRouter &&
      JSON.stringify(legacyResource.authorization_servers) ===
        JSON.stringify([origin]),
    "OpenRouter resource metadata mismatch",
  );
  const authority = await mf.getWorker("vocs-code-oauth");
  status(
    await authority.fetch(origin + serverMetadata + resourcePath, {
      redirect: "manual",
    }),
    404,
    "authority default fetch",
  );
  for (const route of ["/v1/control/mcp", "/v1/__internal/control/discovery"]) {
    status(await mcp(relayOrigin + route), 404, "relay public fetch");
  }
  await deniedDiscovery(undefined, "login cookie is not a discovery bearer", {
    Cookie: owner.cookie,
  });

  phase = "exact consent request, browser decisions and callback";
  for (const [label, overrides, error] of [
    ["wrong scope", { scope: "models:read" }, "invalid_scope"],
    [
      "different loopback port",
      { redirect_uri: wrongCallback },
      "invalid_request",
    ],
    ["wrong resource", { resource: openRouter }, "invalid_target"],
    ["missing resource", { resource: null }, "invalid_target"],
    ["plain PKCE", { code_challenge_method: "plain" }, "invalid_request"],
  ]) {
    await rejected(
      await hub(authorization(overrides).route, {
        headers: { Cookie: owner.cookie },
      }),
      400,
      error,
      label,
    );
  }
  const denied = await consent(owner);
  const denial = callback(
    await decide(denied, owner, "deny"),
    denied,
    "deny consent",
  );
  assert(
    denial.get("error") === "access_denied" && !denial.has("code"),
    "denial returned a code or wrong error",
  );
  const flow = await consent(owner);
  await rejected(
    await decide(flow, other),
    400,
    "invalid_request",
    "another account cannot approve this consent",
  );
  const codeForm = await approve(owner, flow);

  phase = "exact authorization_code token exchange and bearer discovery";
  for (const [label, overrides, error] of [
    ["wrong token scope", { scope: "models:read" }, "invalid_request"],
    [
      "wrong token callback",
      { redirect_uri: wrongCallback },
      "invalid_request",
    ],
    ["wrong token audience", { resource: openRouter }, "invalid_target"],
    ["missing token audience", { resource: null }, "invalid_target"],
    ["wrong code verifier", { code_verifier: random() }, "invalid_grant"],
  ]) {
    await rejected(
      await tokenForm({ ...codeForm, ...overrides }),
      400,
      error,
      label,
    );
  }
  const grant = await credentials(
    await tokenForm(codeForm),
    "exchange approved code",
  );
  await allowedDiscovery(grant.access_token, "new discovery access token");
  status(
    await mcp(openRouter, grant.access_token),
    401,
    "discovery bearer cannot authorize OpenRouter",
  );

  phase = "refresh and spent-token family revocation";
  const successor = await credentials(
    await refresh(grant.refresh_token),
    "rotate refresh token",
  );
  assert(
    grant.refresh_token !== successor.refresh_token &&
      grant.access_token !== successor.access_token,
    "refresh did not rotate both credentials",
  );
  await allowedDiscovery(
    successor.access_token,
    "successor access token before replay",
  );
  await rejected(
    await refresh(grant.refresh_token),
    400,
    "invalid_grant",
    "spent refresh token",
  );
  await deniedDiscovery(
    successor.access_token,
    "spent refresh invalidates successor access",
  );
  await rejected(
    await refresh(successor.refresh_token),
    400,
    "invalid_grant",
    "spent refresh invalidates successor refresh",
  );

  phase = "RFC 7009 access-token and refresh-family revocation";
  const revocable = await issue(owner);
  await allowedDiscovery(
    revocable.access_token,
    "access before RFC 7009 revocation",
  );
  await revoke(revocable.access_token, "access_token");
  await deniedDiscovery(
    revocable.access_token,
    "RFC 7009 revoked access token",
  );
  const renewed = await credentials(
    await refresh(revocable.refresh_token),
    "refresh survives access-token revocation",
  );
  await allowedDiscovery(
    renewed.access_token,
    "successor access before refresh revocation",
  );
  await revoke(renewed.refresh_token, "refresh_token");
  await deniedDiscovery(
    renewed.access_token,
    "RFC 7009 refresh revocation invalidates successor access",
  );
  await rejected(
    await refresh(renewed.refresh_token),
    400,
    "invalid_grant",
    "RFC 7009 revoked refresh family",
  );

  phase = "owner disconnect";
  const disconnectable = await issue(owner);
  await allowedDiscovery(
    disconnectable.access_token,
    "access before disconnect",
  );
  const connectionPage = await hub(connectionsPath, {
    headers: { Cookie: owner.cookie },
  });
  status(connectionPage, 200, "owner connections page");
  const fields = hiddenFields(await connectionPage.text(), [
    "client_id",
    "grant_id",
  ]);
  assert(fields.client_id === client.id, "connections page used wrong client");
  await rejected(
    await form(connectionsPath, fields, other.cookie),
    404,
    "not_found",
    "another account cannot disconnect owner's grant",
  );
  const disconnected = await form(connectionsPath, fields, owner.cookie);
  status(disconnected, 303, "owner disconnect");
  assert(
    disconnected.headers.get("Location") === connectionsPath,
    "disconnect did not return to connections",
  );
  await deniedDiscovery(
    disconnectable.access_token,
    "disconnected access token",
  );
  await rejected(
    await refresh(disconnectable.refresh_token),
    400,
    "invalid_grant",
    "disconnected refresh token",
  );

  phase = "owner disconnect cancels pending consent";
  const pending = await approve(owner, await consent(owner));
  const pendingPage = await hub(connectionsPath, {
    headers: { Cookie: owner.cookie },
  });
  status(pendingPage, 200, "pending connection page");
  const pendingFields = hiddenFields(await pendingPage.text(), [
    "client_id",
    "grant_id",
  ]);
  status(
    await form(connectionsPath, pendingFields, owner.cookie),
    303,
    "disconnect pending grant",
  );
  await rejected(
    await tokenForm(pending),
    400,
    "invalid_grant",
    "owner disconnect invalidates unexchanged code",
  );

  phase = "logout before code redemption";
  const orphaned = await approve(other, await consent(other));
  const logout = await hub("/login/logout", {
    method: "POST",
    headers: {
      Cookie: other.cookie,
      Origin: origin,
      "Content-Type": "application/json",
    },
    body: "{}",
  });
  status(logout, 200, "synthetic account logout");
  status(
    await hub("/login/session", { headers: { Cookie: other.cookie } }),
    401,
    "old login session after logout",
  );
  await rejected(
    await tokenForm(orphaned),
    400,
    "invalid_grant",
    "logout invalidates unexchanged code",
  );

  phase = "retired account mapping cannot reactivate credentials";
  const stale = await issue(owner);
  await allowedDiscovery(
    stale.access_token,
    "access before mapping retirement",
  );
  const retired = await db
    .prepare(
      "UPDATE hub_vocs_code_binding SET retired_at=? WHERE binding_id=? RETURNING binding_id",
    )
    .bind(Date.now(), owner.bindingId)
    .first();
  assert(
    retired?.binding_id === owner.bindingId,
    "account mapping was not retired",
  );
  await deniedDiscovery(stale.access_token, "access after mapping retirement");
  let immutable = false;
  try {
    await db
      .prepare(
        "UPDATE hub_vocs_code_binding SET retired_at=NULL WHERE binding_id=?",
      )
      .bind(owner.bindingId)
      .run();
  } catch (error) {
    immutable =
      error instanceof Error &&
      error.message.includes("Vocs Code binding is immutable");
  }
  assert(immutable, "retired binding can be reactivated in place");
  const removed = await db
    .prepare("DELETE FROM hub_vocs_code_binding WHERE binding_id=?")
    .bind(owner.bindingId)
    .run();
  assert.equal(removed.meta.changes, 1, "retired account row was removed");
  await assert.rejects(
    db
      .prepare(
        "INSERT INTO hub_vocs_code_binding(binding_id, issuer, subject, relay_account) VALUES (?,?,?,?)",
      )
      .bind(owner.bindingId, loginIssuer, owner.subject, account)
      .run(),
    /Vocs Code binding ID was already issued/,
  );
  const replacement = await addMapping(db, owner.subject, account);
  assert(
    replacement !== owner.bindingId,
    "replacement reused the retired binding id",
  );
  await deniedDiscovery(
    stale.access_token,
    "old access after replacement mapping",
  );
  await rejected(
    await refresh(stale.refresh_token),
    400,
    "invalid_grant",
    "old refresh after replacement mapping",
  );
  const fresh = await issue(owner);
  await allowedDiscovery(
    fresh.access_token,
    "new grant after replacement mapping",
  );

  phase = "concurrent code exchange and replay";
  // Keep this separate from other grants: a replay may revoke the winning grant.
  const raced = await approve(owner, await consent(owner));
  const attempts = await Promise.all([tokenForm(raced), tokenForm(raced)]);
  assert.deepEqual(
    attempts.map((response) => response.status).sort(),
    [200, 400],
    "exactly one concurrent code exchange may succeed",
  );
  for (const response of attempts) {
    if (response.ok) await credentials(response, "winning code exchange");
    else await rejected(response, 400, "invalid_grant", "losing code exchange");
  }
  await rejected(
    await tokenForm(raced),
    400,
    "invalid_grant",
    "authorization code replay",
  );

  phase = "ChatGPT HTTPS callback with preregistered public client";
  const chatGptConsent = await consent(owner, chatGptClient);
  const chatGptDenial = callback(
    await decide(chatGptConsent, owner, "deny"),
    chatGptConsent,
    "ChatGPT callback on denial",
  );
  assert(
    chatGptDenial.get("error") === "access_denied" &&
      !chatGptDenial.has("code"),
    "denial returned a code or wrong error for ChatGPT",
  );
  const chatGptCode = await approve(owner, await consent(owner, chatGptClient));
  const chatGptGrant = await credentials(
    await tokenForm(chatGptCode),
    "ChatGPT public-client code exchange",
  );
  await allowedDiscovery(chatGptGrant.access_token, "ChatGPT tools discovery");
  if (relayBundle) {
    // The live connector may redeem its code yet import no tools. Exercise the
    // real SDK handshake (including notifications/initialized), not just tools/list.
    phase =
      "SDK discovery handshake with a public-client grant and compiled relay";
    const sdk = new Client({ name: "offline-discovery", version: "1.0.0" });
    const transport = new StreamableHTTPClientTransport(new URL(resource), {
      requestInit: {
        headers: { Authorization: `Bearer ${chatGptGrant.access_token}` },
      },
      fetch: async (url, init) => {
        assert(String(url) === resource, "SDK attempted a non-fixture URL");
        const response = await request(resource, init);
        if (init?.method === "POST") {
          const method = JSON.parse(init.body).method;
          assert(
            [
              "initialize",
              "notifications/initialized",
              "tools/list",
              "tools/call",
            ].includes(method),
            "unexpected SDK POST operation",
          );
          status(
            response,
            method === "notifications/initialized" ? 202 : 200,
            `SDK ${method}`,
          );
        }
        return response;
      },
    });
    try {
      await sdk.connect(transport);
      assert(
        sdk.getServerVersion()?.name === "vocs-code-discovery",
        "wrong SDK server identity",
      );
      const listed = await sdk.listTools();
      assert(
        JSON.stringify(listed.tools.map((tool) => tool.name).sort()) ===
          JSON.stringify(toolNames) &&
          listed.tools.every((tool) => tool.annotations?.readOnlyHint === true),
        "SDK did not discover exactly the five read-only tools",
      );
      const result = await sdk.callTool({
        name: "computers_list",
        arguments: {},
      });
      const content = result.content;
      assert(
        !result.isError &&
          content?.length === 1 &&
          content[0].type === "text" &&
          JSON.stringify(JSON.parse(content[0].text)) === '{"computers":[]}',
        "SDK did not return an empty computer list",
      );
    } finally {
      await sdk.close();
    }
  }
  phase = "ChatGPT public-client refresh and revocation";
  const chatGptRefresh = await credentials(
    await refresh(chatGptGrant.refresh_token, chatGptClient.id),
    "ChatGPT public-client refresh",
  );
  await allowedDiscovery(
    chatGptRefresh.access_token,
    "ChatGPT tools discovery after refresh",
  );
  await revoke(chatGptRefresh.refresh_token, "refresh_token", chatGptClient.id);
  await deniedDiscovery(
    chatGptRefresh.access_token,
    "ChatGPT tools discovery after revocation",
  );

  assert.equal(
    outboundCalls,
    0,
    "a Worker tried to use outbound HTTP in the offline regression",
  );
  console.log(
    `PASS: local Hub Vocs Code OAuth lifecycle and isolation (${relayBundle ? "compiled relay" : "relay RPC fixture"}).`,
  );
} catch (error) {
  // Even unexpected runtime exceptions may contain URLs or body excerpts. Only
  // our fixed assertion messages and phase labels are safe to print.
  const detail =
    error instanceof assert.AssertionError ? `: ${error.message}` : "";
  console.error(`FAIL: ${phase}${detail}`);
  process.exitCode = 1;
} finally {
  await mf.dispose();
}
