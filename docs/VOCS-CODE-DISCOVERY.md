# Hub Vocs Code discovery boundary

This checkpoint is **off and unbound in every checked-in Wrangler config**. Only
`src/staging.ts`, on the existing exact staging origin and ready profile, can
serve it. It requires `VOCS_CODE_DISCOVERY_ENABLED` to be exactly `"true"` and
both private Cloudflare Worker RPC bindings below. An unset flag yields 404; an
enabled but unready or unbound deployment yields 503. Production always returns
404 for `/vocs-code`, its subpaths, and the two suffixed metadata namespaces.

- `GET /.well-known/oauth-protected-resource/vocs-code` advertises
  `${origin}/vocs-code` as both resource and authorization-server issuer, with
  `control:discover` as its only scope. The resource's 401 Bearer challenge
  points to that metadata. The resource accepts only POSTs with JSON media type,
  identity encoding, and no foreign `Origin` or query string. The metadata
  endpoint also rejects queries.
- `VOCS_CODE_AUTHORIZATION.authorize(token, resource)` receives only the bounded
  Bearer credential (Authorization header at most 4 KiB) and the exact resource
  URL. Each call must freshly validate the token's exact audience and live grant
  and return `null` on denial, or `{ resource, accountId, controllerId, scopes:
['control:discover'], validUntil }`. Account IDs and controller UUIDs use the
  relay's `controlPrincipalSchema`; `validUntil` is an integer Unix epoch time in
  milliseconds. The Hub bounds each authorization RPC and the body read to
  five seconds apiece. It rechecks after reading at most 256 KiB, requiring
  the same identities on both checks.
- `VOCS_CODE_DISCOVERY.discover(request, principal)` is a named, binding-only
  entrypoint, with no HTTP fallback. It receives a new POST to the exact resource
  URL with the original bytes, canonical JSON `Content-Type`, and optional
  `Accept` and `MCP-Protocol-Version` only. No credentials, cookies, or session
  headers are forwarded. The separate `principal` contains only `accountId`,
  `controllerId`, `scopes`, and `validUntil`, capped by both checks and 30 seconds
  from dispatch. The relay must enforce that deadline and the discovery scope.
- The Hub does not log or cache the exchange. It rebuilds responses with
  restricted headers, preserving successful MCP responses and expected JSON
  400/429 errors. Only a bounded decimal `Retry-After` on a 429 is forwarded.
  Redirects, upgrades and unexpected relay failures become generic 502s.

`/.well-known/oauth-authorization-server/vocs-code` and OAuth/login subpaths are
reserved and return 404; no issuer, login or OAuth proxy is implemented here.
The existing Hub login, OpenRouter and account/catalog paths are not discovery
authorities. A dedicated OAuth authority, isolated sign-in and verification
with real clients must precede any activation. Synthetic issuers and binding
fixtures are test-only, not part of a shipped environment.

## Local cross-Worker check

After `npm run build:staging` in this repo, build `relay/src/entry.ts` with the
Vocs Code repo's `wrangler deploy --dry-run --config relay/wrangler.jsonc --outdir <directory>`.
Run `node scripts/check-vocs-code-discovery.mjs dist-staging/staging.js <directory>/entry.js`
from this repo. It exercises both compiled Workers and the named service binding
in local workerd. The fixture does not issue OAuth credentials, connect real
clients or contact any live server. The Vocs Code relay suite separately covers
two authenticated simulated hosts and rejection of non-discovery tools.
