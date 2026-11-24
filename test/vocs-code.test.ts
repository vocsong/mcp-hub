import { env, createExecutionContext } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import production from "../src/index";
import { PRODUCTION_LOGIN, STAGING_LOGIN } from "../src/login/profile";
import staging, { type StagingEnv } from "../src/staging";
import type { Env } from "../src/types";
import type { VocsCodePrincipal } from "../src/vocs-code";

const origin = STAGING_LOGIN.origin;
const resourcePath = "/vocs-code";
const resource = origin + resourcePath;
const protectedPath = "/.well-known/oauth-protected-resource";
const issuerPath = "/.well-known/oauth-authorization-server";
const metadata = protectedPath + resourcePath;
const reserved = [
  resourcePath,
  resourcePath + "/oauth/token",
  metadata,
  metadata + "/other",
  issuerPath + resourcePath,
  issuerPath + resourcePath + "/other",
];
const testEnv = env as Env;
const ready: StagingEnv = {
  LOGIN_DB: testEnv.LOGIN_DB,
  OAUTH_KV: testEnv.OAUTH_KV,
  LOGIN_PROFILE: "staging",
  PUBLIC_ORIGIN: origin,
  APP_MODE: "production",
  STAGING_ENABLED: "true",
  PRODUCT_LOGIN_ENABLED: "true",
  CAPABILITY_AUTH_ENABLED: "true",
  OAUTH_ENABLED: "true",
  LIVE_PROVIDER: "disabled",
};
const token = "synthetic-discovery-access-token";
const proof = () => ({
  resource,
  accountId: "github:123",
  controllerId: "00000000-0000-4000-8000-000000000001",
  scopes: ["control:discover"],
  validUntil: Date.now() + 60_000,
});
function bindings() {
  const authorize = vi.fn(
    async (_token: string, _resource: string): Promise<unknown> => proof(),
  );
  const discover = vi.fn(
    async (_request: Request, _principal: VocsCodePrincipal) =>
      Response.json({ result: [] }),
  );
  return {
    authorize,
    discover,
    config: {
      ...ready,
      VOCS_CODE_DISCOVERY_ENABLED: "true",
      VOCS_CODE_AUTHORIZATION: { authorize },
      VOCS_CODE_DISCOVERY: { discover },
    } satisfies StagingEnv,
  };
}
const call = (config: StagingEnv, path = resourcePath, init?: RequestInit) =>
  staging.fetch(
    new Request(origin + path, init),
    config,
    createExecutionContext(),
  );
function post(
  body: BodyInit = '{"jsonrpc":"2.0","id":1,"method":"tools/list"}',
  extra?: Record<string, string>,
): RequestInit {
  return {
    method: "POST",
    body,
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${token}`,
      ...extra,
    },
  };
}

beforeEach(() => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => {
      throw new Error("unexpected HTTP fallback");
    }),
  );
});
afterEach(() => {
  expect(fetch).not.toHaveBeenCalled();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("discovery entry isolation", () => {
  it("404s the reserved namespaces with the flag off in staging, and always in production", async () => {
    const { config, authorize, discover } = bindings();
    for (const path of reserved) {
      for (const flag of [undefined, "false", "TRUE"]) {
        expect(
          (
            await call(
              {
                ...config,
                APP_MODE: "disabled",
                VOCS_CODE_DISCOVERY_ENABLED: flag,
              },
              path,
            )
          ).status,
          path,
        ).toBe(404);
      }
      for (const profile of [STAGING_LOGIN, PRODUCTION_LOGIN]) {
        const result = await production.fetch(
          new Request(profile.origin + path, post()),
          {
            ...testEnv,
            ...config,
            LOGIN_PROFILE: profile.name,
            PUBLIC_ORIGIN: profile.origin,
          },
          createExecutionContext(),
        );
        expect(result.status, path).toBe(404);
        expect(result.headers.get("WWW-Authenticate")).toBeNull();
      }
    }
    expect(authorize).not.toHaveBeenCalled();
    expect(discover).not.toHaveBeenCalled();
  });

  it("requires the staging readiness predicate, exact host and both named RPC capabilities", async () => {
    const { config, authorize, discover } = bindings();
    for (const patch of [
      { STAGING_ENABLED: "false" },
      { LOGIN_PROFILE: "production" },
      { PUBLIC_ORIGIN: PRODUCTION_LOGIN.origin },
      { LIVE_PROVIDER: "enabled" },
      { LOGIN_DB: undefined },
      { OAUTH_KV: undefined },
      { VOCS_CODE_AUTHORIZATION: undefined, VOCS_CODE_AUTH: { authorize } },
      { VOCS_CODE_DISCOVERY: undefined, VOCS_CODE_RELAY: { discover } },
      { VOCS_CODE_DISCOVERY: { fetch: vi.fn() } },
    ]) {
      const misconfigured = { ...config, ...patch } as StagingEnv;
      expect((await call(misconfigured, resourcePath, post())).status).toBe(
        503,
      );
      expect((await call(misconfigured, metadata)).status).toBe(503);
    }
    expect(
      (
        await staging.fetch(
          new Request(PRODUCTION_LOGIN.origin + resourcePath, post()),
          config,
          createExecutionContext(),
        )
      ).status,
    ).toBe(403);
    for (const foreign of ["https://other.example", "null", origin + "/"]) {
      expect(
        (await call(config, resourcePath, post(undefined, { Origin: foreign })))
          .status,
      ).toBe(403);
    }
    expect(authorize).not.toHaveBeenCalled();
    expect(discover).not.toHaveBeenCalled();
  });

  it("serves exact protected metadata, not a fake OAuth server or subpath proxy", async () => {
    const { config, authorize, discover } = bindings();
    const result = await call(config, metadata);
    expect(result.status).toBe(200);
    expect(result.headers.get("Cache-Control")).toBe("no-store");
    expect(await result.json()).toEqual({
      resource,
      authorization_servers: [resource],
      scopes_supported: ["control:discover"],
      bearer_methods_supported: ["header"],
    });
    for (const path of reserved.filter(
      (p) => p !== metadata && p !== resourcePath,
    )) {
      expect((await call(config, path)).status, path).toBe(404);
    }
    expect((await call(config, resourcePath)).headers.get("Allow")).toBe(
      "POST",
    );
    expect((await call(config, metadata, post())).headers.get("Allow")).toBe(
      "GET",
    );
    expect(authorize).not.toHaveBeenCalled();
    expect(discover).not.toHaveBeenCalled();
  });

  it("proxies only the staged OAuth routes, allows an external consent launch but not a cross-site form", async () => {
    const { config, authorize, discover } = bindings();
    const oauth = vi.fn(async (_request: Request) => {
      const response = new Response(null, {
        status: 302,
        headers: { Location: "https://example.test/oauth/callback" },
      });
      response.headers.append(
        "Set-Cookie",
        "__Host-oauth-consent-0123456789abcdef=opaque; Path=/; Secure; HttpOnly",
      );
      response.headers.append(
        "Set-Cookie",
        "__Host-mcp.session=not-for-this-route; Path=/; Secure; HttpOnly",
      );
      return response;
    });
    const staged = { ...config, VOCS_CODE_AUTHORIZATION: { authorize, oauth } };
    const path = resourcePath + "/oauth/authorize";
    const response = await call(staged, path + "?client_id=test", {
      headers: {
        "Sec-Fetch-Site": "cross-site",
        Cookie: "session=synthetic",
        "X-Account": "ignored",
      },
    });
    expect(response.status).toBe(302);
    expect(response.headers.get("Location")).toBe(
      "https://example.test/oauth/callback",
    );
    expect(response.headers.getSetCookie()).toEqual([
      "__Host-oauth-consent-0123456789abcdef=opaque; Path=/; Secure; HttpOnly",
    ]);
    expect(oauth).toHaveBeenCalledTimes(1);
    const forwarded = oauth.mock.calls[0][0];
    expect(forwarded.url).toBe(resource + "/oauth/authorize?client_id=test");
    expect(Object.fromEntries(forwarded.headers)).toEqual({
      cookie: "session=synthetic",
      "sec-fetch-site": "cross-site",
    });
    expect(
      (
        await call(staged, path, {
          method: "POST",
          headers: {
            "Sec-Fetch-Site": "cross-site",
            Origin: "https://example.test",
          },
        })
      ).status,
    ).toBe(403);
    expect((await call(staged, resourcePath + "/oauth/register")).status).toBe(
      404,
    );
    expect(oauth).toHaveBeenCalledTimes(1);
    expect(discover).not.toHaveBeenCalled();
  });

  it("does not change OpenRouter metadata or route a discovery credential into OpenRouter", async () => {
    const { config, authorize, discover } = bindings();
    for (const profile of [STAGING_LOGIN, PRODUCTION_LOGIN]) {
      const isStaging = profile === STAGING_LOGIN;
      const request = (path: string, init?: RequestInit) =>
        new Request(profile.origin + path, init);
      const send = (path: string, init?: RequestInit) =>
        isStaging
          ? call(config, path, init)
          : production.fetch(
              request(path, init),
              {
                ...testEnv,
                ...config,
                LOGIN_PROFILE: profile.name,
                PUBLIC_ORIGIN: profile.origin,
              },
              createExecutionContext(),
            );
      const issuer = await send(issuerPath);
      expect(issuer.status).toBe(200);
      expect(await issuer.json()).toMatchObject({
        issuer: profile.origin,
        scopes_supported: isStaging
          ? ["models:read"]
          : ["models:read", "speech:write", "audio:read"],
      });
      const protectedMetadata = await send(protectedPath + "/openrouter");
      expect(protectedMetadata.status).toBe(200);
      expect(await protectedMetadata.json()).toMatchObject({
        resource: profile.origin + "/openrouter",
        authorization_servers: [profile.origin],
      });
      const denied = await send("/openrouter", post());
      expect(denied.status).toBe(401);
      expect(denied.headers.get("WWW-Authenticate")).toContain(
        profile.origin + protectedPath + "/openrouter",
      );
    }
    expect(authorize).not.toHaveBeenCalled();
    expect(discover).not.toHaveBeenCalled();
  });
});

describe("discovery authorization and relay", () => {
  it("rejects query strings and challenges without accepting alternate credentials", async () => {
    const { config, authorize, discover } = bindings();
    for (const path of [
      resourcePath + "?access_token=synthetic",
      resourcePath + "?",
      metadata + "?extra=1",
    ]) {
      expect(
        (
          await call(
            config,
            path,
            path.startsWith(resourcePath) ? post() : undefined,
          )
        ).status,
      ).toBe(400);
    }
    for (const Authorization of [
      "",
      "Basic abcd",
      "Bearer a, Bearer b",
      "Bearer " + "A".repeat(4096),
    ]) {
      const result = await call(
        config,
        resourcePath,
        post(undefined, {
          Authorization,
          Cookie: "__Host-mcp.session=synthetic",
          "CF-Access-Jwt-Assertion": "synthetic",
        }),
      );
      expect(result.status).toBe(401);
      expect(result.headers.get("WWW-Authenticate")).toBe(
        `Bearer resource_metadata="${origin}${metadata}", scope="control:discover"`,
      );
    }
    expect(authorize).not.toHaveBeenCalled();
    expect(discover).not.toHaveBeenCalled();
  });

  it("validates exact audience, relay IDs, scope and live epoch-ms expiry", async () => {
    const { config, authorize, discover } = bindings();
    for (const invalid of [
      null,
      ...[
        { resource: origin + "/openrouter" },
        { resource: resource + "/" },
        { accountId: "" },
        { accountId: "vocs-v2" },
        { accountId: "github:01" },
        { accountId: "github:" + "1".repeat(21) },
        { controllerId: proof().controllerId + "\n" },
        { controllerId: "00000000-0000-0000-1000-000000000001" },
        { controllerId: null },
        { scopes: "control:discover" },
        { scopes: ["models:read"] },
        { scopes: ["control:discover", "control:write"] },
        { validUntil: NaN },
        { validUntil: Infinity },
        { validUntil: Date.now() / 1000 },
        { validUntil: String(Date.now() + 60_000) },
      ].map((patch) => ({ ...proof(), ...patch })),
    ]) {
      authorize.mockResolvedValueOnce(invalid);
      expect((await call(config, resourcePath, post())).status).toBe(401);
    }
    expect(discover).not.toHaveBeenCalled();
  });

  it("rejects a revoked, changed or expired grant after the body read", async () => {
    const { config, authorize, discover } = bindings();
    const now = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(now);
    for (const current of [
      null,
      { ...proof(), accountId: "vocs-v1" },
      { ...proof(), controllerId: "00000000-0000-4000-8000-000000000002" },
      { ...proof(), validUntil: now },
    ]) {
      authorize.mockResolvedValueOnce(proof()).mockResolvedValueOnce(current);
      expect((await call(config, resourcePath, post())).status).toBe(401);
    }
    authorize
      .mockResolvedValueOnce({ ...proof(), validUntil: now + 10 })
      .mockImplementationOnce(async () => {
        clock.mockReturnValue(now + 10);
        return proof();
      });
    expect((await call(config, resourcePath, post())).status).toBe(401);
    expect(authorize).toHaveBeenCalledTimes(10);
    expect(discover).not.toHaveBeenCalled();
  });

  it("strips untrusted request and response fields, preserves exact bytes and caps the relayed proof", async () => {
    const { config, authorize, discover } = bindings();
    const now = Date.now();
    vi.spyOn(Date, "now").mockReturnValue(now);
    const body = '  { "method":"tools/list", "value":"雪" }\n';
    const request = new Request(
      resource,
      post(body, {
        Origin: origin,
        Accept: "application/json, text/event-stream",
        "MCP-Protocol-Version": "2025-11-25",
        "Content-Type": "application/json; charset=utf-8",
        "Content-Encoding": "identity",
        Cookie: "credential=not-for-relay",
        "CF-Access-Jwt-Assertion": "not-for-relay",
        "X-Account-Id": "spoofed",
        "Mcp-Session-Id": "not-for-relay",
      }),
    );
    const seen: boolean[] = [];
    authorize.mockImplementation(async () => {
      seen.push(request.bodyUsed);
      return { ...proof(), secret: "never transferred" };
    });
    discover.mockResolvedValueOnce(
      new Response("data: {}\n\n", {
        headers: {
          "Content-Type": "text/event-stream",
          "Cache-Control": "public",
          "Set-Cookie": "leaked=1",
          "X-Private": "details",
        },
      }),
    );
    const result = await staging.fetch(
      request,
      config,
      createExecutionContext(),
    );
    expect(result.status).toBe(200);
    expect(await result.text()).toBe("data: {}\n\n");
    expect([...result.headers.keys()].sort()).toEqual([
      "cache-control",
      "content-security-policy",
      "content-type",
      "referrer-policy",
      "strict-transport-security",
      "x-content-type-options",
    ]);
    expect(result.headers.get("Cache-Control")).toBe("no-store");
    expect(seen).toEqual([false, true]);
    expect(authorize.mock.calls).toEqual([
      [token, resource],
      [token, resource],
    ]);
    expect(discover).toHaveBeenCalledTimes(1);
    const [relayed, principal] = discover.mock.calls[0];
    expect({
      url: relayed.url,
      method: relayed.method,
      redirect: relayed.redirect,
    }).toEqual({ url: resource, method: "POST", redirect: "manual" });
    expect(Object.fromEntries(relayed.headers)).toEqual({
      accept: "application/json, text/event-stream",
      "content-type": "application/json",
      "mcp-protocol-version": "2025-11-25",
    });
    expect(new Uint8Array(await relayed.arrayBuffer())).toEqual(
      new TextEncoder().encode(body),
    );
    expect(principal).toEqual({
      accountId: proof().accountId,
      controllerId: proof().controllerId,
      scopes: ["control:discover"],
      validUntil: now + 30_000,
    });
  });

  it("preserves the shorter of the initial and current authorization windows", async () => {
    const { config, authorize, discover } = bindings();
    const now = Date.now();
    for (const [first, second] of [
      [5000, 20_000],
      [20_000, 5000],
    ]) {
      authorize
        .mockResolvedValueOnce({ ...proof(), validUntil: now + first })
        .mockResolvedValueOnce({ ...proof(), validUntil: now + second });
      expect((await call(config, resourcePath, post())).status).toBe(200);
      expect(discover.mock.lastCall![1].validUntil).toBe(now + 5000);
    }
  });

  it("bounds the actual body stream and rejects non-JSON media types or compression", async () => {
    const { config, authorize, discover } = bindings();
    for (const headers of [
      { "Content-Type": "text/plain" },
      { "Content-Type": "application/json; charset=utf-8, text/plain" },
      { "Content-Encoding": "gzip" },
      { "Content-Encoding": "identity, identity" },
    ]) {
      expect(
        (await call(config, resourcePath, post(undefined, headers))).status,
      ).toBe(415);
    }
    expect(authorize).not.toHaveBeenCalled();
    const max = 256 * 1024;
    const bytes = new TextEncoder().encode('"' + "a".repeat(max - 2) + '"');
    const cancel = vi.fn();
    const stream = (oversized: boolean) =>
      new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(bytes.subarray(0, max / 2));
          controller.enqueue(bytes.subarray(max / 2));
          if (oversized) controller.enqueue(new Uint8Array(1));
          else controller.close();
        },
        cancel,
      });
    expect(
      (
        await call(
          config,
          resourcePath,
          post(stream(true), { "Content-Length": "2" }),
        )
      ).status,
    ).toBe(413);
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(authorize).toHaveBeenCalledTimes(1);
    expect(discover).not.toHaveBeenCalled();
    expect((await call(config, resourcePath, post(stream(false)))).status).toBe(
      200,
    );
    expect((await discover.mock.lastCall![0].arrayBuffer()).byteLength).toBe(
      max,
    );
  });

  it("cancels a stalled body without dispatching to the relay", async () => {
    const { config, authorize, discover } = bindings();
    const reading = Promise.withResolvers<void>();
    const cancel = vi.fn();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const body = new ReadableStream<Uint8Array>(
        {
          pull() {
            reading.resolve();
          },
          cancel,
        },
        { highWaterMark: 0 },
      );
      const pending = call(config, resourcePath, post(body));
      await reading.promise;
      await vi.advanceTimersByTimeAsync(5_000);
      const result = await pending;
      expect(result.status).toBe(408);
      expect(await result.json()).toEqual({ error: "request_timeout" });
      expect(cancel).toHaveBeenCalledTimes(1);
      expect(authorize).toHaveBeenCalledTimes(1);
      expect(discover).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("preserves protocol and limit errors with only validated response headers", async () => {
    const { config, discover } = bindings();
    for (const [status, retryAfter, expectedRetryAfter] of [
      [400, "1", null],
      [429, "10", "10"],
      [429, "3, 4", null],
    ] as const) {
      const payload = {
        jsonrpc: "2.0",
        id: null,
        error: { code: -32600, message: "invalid_request" },
      };
      discover.mockResolvedValueOnce(
        Response.json(payload, {
          status,
          headers: {
            "Retry-After": retryAfter,
            "WWW-Authenticate": "Bearer injected",
            "Mcp-Session-Id": "not-for-client",
          },
        }),
      );
      const result = await call(config, resourcePath, post());
      expect(result.status).toBe(status);
      expect(await result.json()).toEqual(payload);
      expect(result.headers.get("Retry-After")).toBe(expectedRetryAfter);
      expect(result.headers.get("WWW-Authenticate")).toBeNull();
      expect(result.headers.get("Mcp-Session-Id")).toBeNull();
    }
  });

  it("returns fixed errors for unavailable RPCs, redirects, upgrades and unsafe upstream responses", async () => {
    const { config, authorize, discover } = bindings();
    authorize.mockRejectedValueOnce(new Error("private validation failure"));
    const unavailable = await call(config, resourcePath, post());
    expect(unavailable.status).toBe(503);
    expect(await unavailable.json()).toEqual({
      error: "discovery_authority_unavailable",
    });
    expect(discover).not.toHaveBeenCalled();
    for (const response of [
      Response.redirect("https://somewhere.example"),
      new Response(null, { status: 101, webSocket: new WebSocketPair()[0] }),
      new Response(null, { headers: { Upgrade: "websocket" } }),
      new Response("private failure", { status: 403 }),
      new Response("<b>not MCP</b>", {
        headers: { "Content-Type": "text/html" },
      }),
      new Response("{}", {
        headers: { "Content-Type": "application/json, text/html" },
      }),
      Response.json({}, { headers: { "Content-Encoding": "gzip" } }),
    ]) {
      discover.mockResolvedValueOnce(response);
      const denied = await call(config, resourcePath, post());
      expect(denied.status).toBe(502);
      expect(denied.headers.get("Location")).toBeNull();
      expect(denied.headers.get("Cache-Control")).toBe("no-store");
      expect(await denied.json()).toEqual({ error: "discovery_relay_failed" });
    }
    discover.mockRejectedValueOnce(new Error("private relay error"));
    expect((await call(config, resourcePath, post())).status).toBe(502);
  });

  it("returns a bodyless MCP acknowledgment even when the relay carries an empty stream", async () => {
    const { config, discover } = bindings();
    const initialized = post(
      '{"jsonrpc":"2.0","method":"notifications/initialized"}',
    );
    for (const body of [
      null,
      new ReadableStream({ start: (controller) => controller.close() }),
    ]) {
      discover.mockResolvedValueOnce(
        new Response(body, {
          status: 202,
          headers: { "X-Private": "upstream" },
        }),
      );
      const response = await call(config, resourcePath, initialized);
      expect(response.status).toBe(202);
      expect(response.body).toBeNull();
      expect(response.headers.get("Content-Type")).toBeNull();
      expect(response.headers.get("X-Private")).toBeNull();
      expect(response.headers.get("Cache-Control")).toBe("no-store");
    }
    discover.mockResolvedValueOnce(
      Response.json({ private: true }, { status: 202 }),
    );
    const rejected = await call(config, resourcePath, initialized);
    expect(rejected.status).toBe(502);
    expect(await rejected.json()).toEqual({ error: "discovery_relay_failed" });
  });
});
