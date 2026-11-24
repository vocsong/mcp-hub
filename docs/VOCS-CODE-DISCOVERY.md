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
  400/429 errors. An empty MCP `202 Accepted` acknowledgment may arrive from a
  binding as a zero-byte stream; return it without a body and reject any payload.
  Only a bounded decimal `Retry-After` on a 429 is forwarded. Redirects, upgrades
  and unexpected relay failures become generic 502s.

## Isolated OAuth authority

`src/vocs-code-oauth/entry.ts` supplies the private `VocsCodeAuthorization` binding.
Its default `fetch` never issues or validates credentials. On the staging Hub the
binding serves only:

| Path                                                | Purpose                                                                     |
| --------------------------------------------------- | --------------------------------------------------------------------------- |
| `/.well-known/oauth-authorization-server/vocs-code` | RFC 8414 path-issuer metadata                                               |
| `/vocs-code/oauth/authorize`                        | Review, allow or deny consent using the existing staging Vocs Login session |
| `/vocs-code/oauth/token`                            | S256 code exchange, refresh and RFC 7009 revocation                         |
| `/vocs-code/connections`                            | List or disconnect the signed-in owner's own grants                         |

Both Hub discovery and the private authority are off in checked-in configuration.
The authority template at `wrangler.vocs-code-oauth.jsonc` has no public route,
state binding, client registry, or secrets. It requires its own flag, staging login
D1, a separate SQLite `DiscoveryAuthorization` namespace, a dedicated consent
secret, and an explicit operator-supplied client registry of `{ id, name, redirectUri }`.
Only named, preregistered public clients with an exact callback are accepted. There
is no open registration or client-ID document fetch. Never reuse an old client ID
with different registration data; use a new ID for callback or entitlement changes.
Do not use a production database or migrate the landing controller's grants here.

Vocs Login identifies the browser only. The optional migration in
`migrations/vocs-code/` adds an explicit mapping from an enrolled staging subject to
one relay account. Retiring a mapping is one-way. Allocated opaque mapping IDs
remain reserved even after account data is deleted, so old tokens do not reactivate.
Consent shows the account and controller IDs for the independent desktop grant.
Code exchange must read the same live browser session. Sign-out prevents exchanges
that have not passed that check, but one already in flight may finish. A lasting
connection can also refresh after sign-out. Use **Disconnect** to revoke a pending
code or a lasting connection, or retire the mapping to remove access for all of its
clients. Tokens are for the exact `/vocs-code` audience; OpenRouter and the old
landing issuer are not authorities for it.

The per-client SQLite coordinator adapts the [landing lifecycle](https://github.com/vocsong/vocs.io/blob/c26eea5/code/worker/OAUTH-LIFECYCLE.md).
It commits consent, code exchange, refresh and revocation against one durable
revision, without a KV fallback. Access tokens are short lived; spent refresh reuse
revokes the family, so a lost successful refresh response requires re-consent. Do
not restore a historic OAuth database that could revive revoked authority. If the
staging login database is restored, leave discovery off and replace the OAuth
namespace before re-enrolling clients so the restore cannot revive a grant.
Neither authentication nor the OAuth scope can grant a project or enable a write tool.

## First ChatGPT / Dots setup

ChatGPT's **Advanced OAuth settings → User-Defined OAuth Client** shows an optional
client secret and token endpoint auth method `none`. After separate staging
approval, use a new preregistered 16-character alphanumeric client ID, leave the
secret blank, and select only `control:discover`. Use the exact callback shown for
the new `/vocs-code` connection. The models-only preflight showed
`https://chatgpt.com/connector_platform_oauth_redirect`; don't assume the callback
from an existing connector applies if ChatGPT displays a different one.

[ChatGPT's stable callback](https://developers.openai.com/plugins/build/auth#protect-callbacks-with-issuer-identification)
requires RFC 9207 issuer identification. The advertised issuer, protected-resource
`authorization_servers` entry, and `iss` on approval and denial redirects all
use the exact staging `/vocs-code` URL, not the origin-only OpenRouter issuer.
The first one-client staging pilot confirmed the real ChatGPT path-based issuer,
callback, and code exchange with `control:discover`. It did not discover tools:
ChatGPT showed a connected account but an empty tool catalog, and the dot could
not call `computers_list`. The offline SDK test reproduced a `502` on
`notifications/initialized`, before tool listing. The pilot connection was
revoked and the staging gateway rolled back. Recheck live tool discovery and
refresh with no desktop grants before any two-desktop trial. The models-only
Dots connection uses separate OAuth and does not qualify this flow.

## Local cross-Worker check

After `npm run build:staging` in this repo, build `relay/src/entry.ts` with the
Vocs Code repo's `wrangler deploy --dry-run --config relay/wrangler.jsonc --outdir <directory>`.
Run `node scripts/check-vocs-code-discovery.mjs dist-staging/staging.js <directory>/entry.js`
from this repo. It exercises both compiled Workers and the named service binding
in local workerd. The fixture does not issue OAuth credentials, connect real
clients or contact any live server. The Vocs Code relay suite separately covers
two authenticated simulated hosts and rejection of non-discovery tools.

For the OAuth path, run `npm run build:staging`, `npm run build:vocs-code-oauth`,
then `node scripts/check-vocs-code-oauth.mjs dist-staging/staging.js dist-vocs-code-oauth/entry.js`.
Pass the local relay bundle as an optional third argument to exercise both real
bindings, including an MCP SDK handshake, tool listing and an empty computer
list with an issued public-client token. The fixture uses synthetic identities
and local SQLite/D1 and never follows the ChatGPT callback.
