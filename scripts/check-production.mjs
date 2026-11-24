// Public, anonymous boundary checks of the production Hub at mcp.vocs.io. Never accepts
// credentials or target overrides, and makes no authenticated, paid or staging call.
// Run after every production deploy: `npm run check:production`.
import assert from "node:assert/strict";
const hub = "https://mcp.vocs.io";
const issuer = "https://auth.vocs.io/api/auth";
const catalogMetadata = "/.well-known/oauth-protected-resource/api/connections";
async function get(path, init = {}) {
  const response = await fetch(hub + path, {
    ...init,
    redirect: "manual",
    signal: AbortSignal.timeout(20000),
  }).catch((error) => {
    throw new Error(`${path}: ${error.name}`, { cause: error });
  });
  // Every production response carries one-year HSTS for this host only.
  assert.equal(
    response.headers.get("strict-transport-security"),
    "max-age=31536000",
    `${path}: HSTS`,
  );
  return response;
}
const noStore = (response, path) =>
  assert.equal(response.headers.get("cache-control"), "no-store", `${path}: cache policy`);

const health = await get("/health");
noStore(health, "/health");
assert.deepEqual(await health.json(), {
  service: "vocs-mcp-hub",
  status: "ok",
  oauth: true,
  liveProvider: true,
});

// Native account catalog: bearer-only, audience-bound to the Vocs Login issuer.
const metadata = await get(catalogMetadata);
noStore(metadata, catalogMetadata);
assert.equal(metadata.status, 200);
assert.deepEqual(await metadata.json(), {
  resource: hub + "/api/connections",
  authorization_servers: [issuer],
  scopes_supported: ["catalog:read"],
  bearer_methods_supported: ["header"],
});
const anonymous = await get("/api/connections");
assert.equal(anonymous.status, 401);
assert.equal(
  anonymous.headers.get("www-authenticate"),
  `Bearer realm="vocs-catalog", error="invalid_token", resource_metadata="${hub}${catalogMetadata}"`,
);
assert.equal(
  (await get("/api/connections", { headers: { Authorization: "Bearer invalid" } })).status,
  401,
);
assert.equal(
  (await get("/api/connections", { headers: { Origin: "https://example.invalid" } })).status,
  403,
);

// OAuth authorization server for MCP clients: S256 PKCE, public clients, refresh tokens.
const server = await (await get("/.well-known/oauth-authorization-server")).json();
assert.equal(server.issuer, hub);
assert.equal(server.authorization_endpoint, hub + "/oauth/authorize");
assert.equal(server.token_endpoint, hub + "/oauth/token");
assert.equal(server.registration_endpoint, hub + "/oauth/register");
assert.deepEqual(server.code_challenge_methods_supported, ["S256"]);
assert.ok(server.grant_types_supported.includes("refresh_token"), "refresh_token grant");
assert.deepEqual(
  [...server.scopes_supported].sort(),
  ["audio:read", "models:read", "speech:write"],
);
const resource = await (await get("/.well-known/oauth-protected-resource/openrouter")).json();
assert.equal(resource.resource, hub + "/openrouter");
assert.deepEqual(resource.authorization_servers, [hub]);
const mcp = await get("/openrouter", {
  method: "POST",
  headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
  body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
});
assert.equal(mcp.status, 401);
assert.match(
  mcp.headers.get("www-authenticate") ?? "",
  /resource_metadata="https:\/\/mcp\.vocs\.io\/\.well-known\/oauth-protected-resource\/openrouter"/,
);

// Browser entry points: the dashboard asks a signed-out browser to sign in.
for (const path of ["/", "/dashboard"]) {
  const page = await get(path);
  assert.equal(page.status, 303, path);
  assert.equal(page.headers.get("location"), "/login", path);
}
const login = await get("/login");
assert.equal(login.status, 200);
assert.match(login.headers.get("content-type") ?? "", /^text\/html/);
const paused = await get("/oauth/authorize?client_id=check&state=check");
assert.equal(paused.status, 401);
assert.match(paused.headers.get("set-cookie") ?? "", /^__Host-mcp\.return=[A-Za-z0-9_-]+; Path=\/; Secure; HttpOnly; SameSite=Lax; Max-Age=600/);
// Dashboard APIs stay closed to anonymous callers.
for (const path of ["/api/status", "/api/oauth/grants"])
  assert.equal((await get(path)).status, 401, path);
console.log(
  "PASS: anonymous production boundaries (health, catalog, OAuth discovery, MCP challenge, sign-in redirects). No authenticated, paid or staging call made.",
);
