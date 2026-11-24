// Offline contract smoke: load two Wrangler dry-run bundles in local workerd.
// This uses isolated storage and synthetic authorization, not Dots/Muse or a live OAuth issuer.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import path from "node:path";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";

const [hubBundle, relayBundle] = process.argv.slice(2);
assert(
  hubBundle && relayBundle,
  "Pass the local staging.js and relay entry.js bundle paths",
);
const origin = "https://vocs-mcp-staging.vocs.workers.dev";
const relayOrigin = "https://relay.local";
const resource = `${origin}/vocs-code`;
const token = "synthetic-local-grant";
const authFixture = `import { WorkerEntrypoint } from 'cloudflare:workers';
export default { fetch() { return new Response(null, { status: 404 }); } };
export class FixtureAuth extends WorkerEntrypoint {
  authorize(token, resource) {
    if (resource !== ${JSON.stringify(resource)} || token !== ${JSON.stringify(token)}) return null;
    return { resource, accountId: 'vocs-v1', controllerId: '00000000-0000-4000-8000-000000000001', scopes: ['control:discover'], validUntil: Date.now() + 60000 };
  }
}`;
const bundle = (file) => ({
  scriptPath: path.resolve(file),
  modules: true,
  modulesRoot: path.dirname(path.resolve(file)),
});
const mf = new Miniflare(
  convertV4MiniflareOptions({
    host: "127.0.0.1",
    port: 0,
    workers: [
      {
        name: "hub-staging",
        routes: [`${origin}/*`],
        ...bundle(hubBundle),
        compatibilityDate: "2026-11-08",
        compatibilityFlags: ["nodejs_compat", "global_fetch_strictly_public"],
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
        d1Databases: ["LOGIN_DB"],
        kvNamespaces: ["OAUTH_KV"],
        serviceBindings: {
          VOCS_CODE_AUTHORIZATION: {
            name: "fixture-auth",
            entrypoint: "FixtureAuth",
          },
          VOCS_CODE_DISCOVERY: {
            name: "relay",
            entrypoint: "ControlDiscovery",
          },
        },
      },
      {
        name: "relay",
        routes: [`${relayOrigin}/*`],
        ...bundle(relayBundle),
        compatibilityDate: "2026-01-15",
        compatibilityFlags: ["nodejs_compat"],
        bindings: {
          RELAY_ACCOUNT: "vocs-v1",
          CONTROL_DISCOVERY_ENABLED: "1",
          ACCOUNT_ASSERTION_SECRET: randomBytes(32).toString("base64url"),
          ENROLL_TOKEN: randomBytes(32).toString("base64url"),
        },
        durableObjects: {
          HUB: { className: "Hub", useSQLite: true },
          ENROLLMENTS: { className: "EnrollmentDirectory", useSQLite: true },
        },
      },
      {
        name: "fixture-auth",
        script: authFixture,
        modules: true,
        compatibilityDate: "2026-01-15",
      },
    ],
  }),
);
async function rpc(url, method, params, bearer = token) {
  return mf.dispatchFetch(url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      ...(bearer ? { authorization: `Bearer ${bearer}` } : {}),
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method,
      ...(params ? { params } : {}),
    }),
  });
}
const tool = (name, args = {}) =>
  rpc(resource, "tools/call", { name, arguments: args });
try {
  await mf.ready;
  const metadata = await mf.dispatchFetch(
    `${origin}/.well-known/oauth-protected-resource/vocs-code`,
  );
  assert.equal(metadata.status, 200);
  assert.deepEqual((await metadata.json()).scopes_supported, [
    "control:discover",
  ]);
  assert.equal(
    (await rpc(resource, "tools/list", undefined, null)).status,
    401,
  );
  assert.equal(
    (await rpc(resource, "tools/list", undefined, "wrong-token")).status,
    401,
  );
  const initialized = await rpc(resource, "initialize", {
    protocolVersion: "2025-11-25",
    capabilities: {},
    clientInfo: { name: "local-fixture", version: "1" },
  });
  assert.equal(initialized.status, 200);
  assert.equal(
    (await initialized.json()).result.serverInfo.name,
    "vocs-code-discovery",
  );
  const list = await rpc(resource, "tools/list");
  assert.equal(list.status, 200);
  assert.deepEqual((await list.json()).result.tools.map((t) => t.name).sort(), [
    "capabilities",
    "computers_list",
    "projects_list",
    "sessions_get",
    "sessions_list",
  ]);
  const computers = await tool("computers_list");
  assert.equal(computers.status, 200);
  assert.deepEqual(
    JSON.parse((await computers.json()).result.content[0].text),
    { computers: [] },
  );
  const denied = await tool("windows_create", {
    hostId: "h_fixture0001",
    instanceId: "00000000-0000-4000-8000-000000000001",
  });
  assert.equal(denied.status, 400);
  assert.equal((await denied.json()).error.code, -32602);
  for (const route of ["/v1/control/mcp", "/v1/__internal/control/discovery"]) {
    assert.equal((await rpc(relayOrigin + route, "tools/list")).status, 404);
  }
  console.log(
    "PASS: local Hub → private relay; discovery works, unauthorized and write requests are refused.",
  );
} finally {
  await mf.dispose();
}
