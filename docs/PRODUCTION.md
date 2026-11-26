# Production: mcp.vocs.io

The real Hub (`src/index.ts`) serves `https://mcp.vocs.io` from the Worker `vocs-mcp-preview`
with `wrangler.production.jsonc`. It replaced the browser-only mock that the same Worker served
before. The name stayed so the custom domain and the secrets stay attached.

## What a member can do

1. Sign in with Vocs Login (`/login`, product client `mcp-hub`, Google, GitHub or passkey). A
   product session lasts 30 minutes and never outlives the 8-hour Vocs Login session it came from.
2. Open the dashboard (`/dashboard`). Signed-out visitors to `/` or `/dashboard` are sent to
   `/login`.
3. Connect their own OpenRouter key, with explicit storage and transmission consent. The key is
   stored AES-256-GCM encrypted under `KEY_ENCRYPTION_KEY`, bound to the tenant. The operator can
   decrypt it: this is not zero-knowledge storage.
4. Set their limits: a daily reservation budget up to $10 (default $1), approval on every request
   (default on), and audio retention of 1–24 hours (default 24).
5. Connect MCP clients over OAuth to `https://mcp.vocs.io/openrouter`, and revoke them on the
   dashboard. Tools are `openrouter_models` and `openrouter_speech` (Voxtral Mini TTS,
   `en_paul_neutral`, at most 2,000 UTF-8 bytes).

By default, accounts see and use only what an operator granted in `hub_login_permission`.
The separate [self-service rollout](SELF-SERVICE.md) is off in checked-in configuration.

## Authorization model

- **Account permissions** include operator rows in `hub_login_permission` (`dashboard:manage`,
  `models:read`, `speech:write`, `audio:read`). No HTTP endpoint writes operator grants.
  With self-service enabled, only the first verified Hub sign-in of a new principal can seed
  separate self-service rows. Authorization rechecks current grants and suspension in D1.
- **OAuth for MCP clients** uses `@cloudflare/workers-oauth-provider`. It accepts public clients
  only, through dynamic registration or a client ID metadata document. It requires S256 PKCE and
  an exact `resource`, and supports the `authorization_code` and `refresh_token` grants.
  - Consent needs a live product session. A signed-out browser is sent through `/login` and back
    to the same authorization request (the `__Host-mcp.return` cookie lasts 10 minutes).
  - The code exchange creates a lasting **connection** (`hub_oauth_connection`) that no longer
    depends on the browser session.
  - Access tokens last 15 minutes. Refresh tokens rotate on every use. The library keeps the
    previous one valid until the new one is first used, so a lost response can be retried.
  - A connection ends 30 days after the code exchange, however often it is refreshed.
- **D1 is the authority.** Access and refresh both recheck that the connection is not revoked
  or expired, the principal is enabled, and the principal still holds every scope. Access also
  requires a token the Hub recorded in `hub_oauth_credential`.
  - Revoking on the dashboard, or with RFC 7009 using either the access or the refresh token,
    takes effect on the next request.
  - So do disabling the principal or removing a permission. Stale KV records cannot bring a
    connection back.
  - Signing out of the browser does not end connected clients. Revoke them on the dashboard.
- **Speech:** approval is per request by default. An MCP call returns `pending` with
  `approvalPath: "/dashboard"`, and the member approves the exact text there (matched by a
  tenant-bound HMAC; the text is never stored).
  - Each dispatched request reserves $0.10 against the daily budget.
  - Uncertain outcomes keep their reservation and are never retried.
- **Live price gate:** before reserving, the Tenant reads
  `https://openrouter.ai/api/v1/models/mistralai/voxtral-mini-tts-2603/endpoints`.
  - It admits nothing unless every listed endpoint charges nothing for output, and
    `prompt × 2,000 + request` stays within the $0.10 reservation.
  - A passing check is cached in the Tenant for an hour. Errors, redirects and unexpected data
    fail closed with `price_review_required`.
  - On 2026-11-24 the price was $0.000016 per input unit, a worst case of $0.032.
  - The reservation is an admission control, not a billing cap. Members should also set a limit
    on their OpenRouter key.

## Resources

| Binding                               | Resource                                                 | Notes                                                                                                                                                                 |
| ------------------------------------- | -------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `LOGIN_DB`                            | D1 `vocs-mcp-login` (`e83b678d-…`)                       | migrations `migrations/login` 0001–0004                                                                                                                               |
| `OAUTH_KV`                            | KV `vocs-mcp-oauth` (`62e5460e97774c89b98b62f5c64b7a81`) | library grant/token records                                                                                                                                           |
| `TENANTS`                             | Durable Object `Tenant` (SQLite, migration `v1`)         | per-account key, policy, jobs, usage                                                                                                                                  |
| `AUDIO`                               | R2 `vocs-mcp-private-audio`                              | private: no r2.dev URL, no custom domain. Lifecycle `expire-audio` deletes after 2 days, behind the Tenant alarm's retention delete                                   |
| `LOGIN_START_LIMIT`                   | rate limit namespace 4201                                | 10 sign-in starts per caller per minute                                                                                                                               |
| secret `KEY_ENCRYPTION_KEY`           | 32 random bytes, base64                                  | generated on the operator machine and piped straight to `wrangler secret put`. Never displayed or stored elsewhere. Losing it means every member reconnects their key |
| secret `NATIVE_CATALOG_CLIENT_SECRET` | `mcp-hub-catalog` introspection secret                   | the issuer stores only its hash                                                                                                                                       |

Observability and logpush are off. `wrangler tail --format json` is the live diagnostic.

## Operator tasks

Run these from a `G:\mcp-hub` checkout with `npx wrangler d1 execute vocs-mcp-login --remote -c
wrangler.production.jsonc --command "…"`. Select aggregates. Never print emails, keys or tokens.

- **Grant an account** (it must have signed in once, so its principal row exists). Insert one
  row per permission:
  `INSERT INTO hub_login_permission(issuer, subject, permission) VALUES ('https://auth.vocs.io', '<subject>', 'models:read')`
- **Suspend an account:** `UPDATE hub_login_principal SET disabled_at = <ms> WHERE …`. This ends
  its sessions' use and every connection at the next request.
- **Revoke every client of an account:** in one transaction, set `revoked_at` to the current
  Unix time in milliseconds on both `hub_oauth_connection` and `hub_oauth_grant`, filtered by
  exact issuer + subject and `revoked_at IS NULL`. This also ends unredeemed codes. Suspend the
  principal to prevent new authorizations.
- **Self-service removal and account deletion:** see [the rollout runbook](SELF-SERVICE.md#operator-controls).
  For account erasure, the Tenant Durable Object is addressed by the hash of issuer and subject.
  Do not delete a principal as a way of suspending it.

## Deploy

1. `npm ci && npm run check` on the merged `main` commit.
2. `npx wrangler deployments list --name vocs-mcp-preview` and note the current version for
   rollback. `npx wrangler d1 time-travel info vocs-mcp-login -c wrangler.production.jsonc` and
   note the bookmark.
3. Apply new migrations, if any:
   `CI=true npx wrangler d1 migrations apply vocs-mcp-login --remote -c wrangler.production.jsonc`.
   Migrations are additive and must keep the deployed version working.
4. `npx wrangler deploy -c wrangler.production.jsonc --message "Production: main <sha> (…). Rollback <version>."`
5. `npm run check:production`. These are anonymous checks only.

## Rollback and kill switches

- **A bad release:** `npx wrangler rollback <previous version> --name vocs-mcp-preview`. That
  covers Hub versions from the first real-Hub deploy onward.
- **Stop paid speech at once:** set `"LIVE_PROVIDER": "disabled"` and redeploy. Speech then fails
  with `live_provider_disabled`, and nothing else changes.
- **Stop all client access:** set `"OAUTH_ENABLED": "false"` and redeploy. MCP clients get
  `401`; the dashboard and catalog still work.
- **Self-service only:** set `HUB_SELF_SERVICE_MODE` to `dashboard` (retains models-only scope
  for self-service) or `off` (manual grants only) and redeploy. This does not revoke stored
  connections; see [rollback](SELF-SERVICE.md#rollback).
- **Data:** prefer a Worker/flag rollback. A D1 restore can resurrect old grants and remove
  suspension/revocation records. Do not restore a historical authorization database without
  a matching Worker version and an explicit plan to keep access off and reconcile revocations.
- The pre-Hub browser mock (version `f955bc0b`, `src/preview-login.ts`) has no `Tenant` class. Do
  not roll back to it unless you have confirmed Cloudflare accepts a version without the class;
  the switches above are the supported way down.

## Deploy record

| Date (UTC) | Version            | From           | Change                                                                                                                                                                                                                                                                                                                                                          | Rollback                                                                                                        |
| ---------- | ------------------ | -------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------- |
| 2026-11-24 | `788285e9`         | main `06f8d01` | First real Hub: OAuth with lasting connections, live speech, dashboard; migrations 0002–0004; KV `vocs-mcp-oauth`, R2 `vocs-mcp-private-audio` (2-day lifecycle), DO `Tenant`, secret `KEY_ENCRYPTION_KEY` (its `secret put` produced mock version `11a4449b`). Owner granted `speech:write` and `audio:read`. `check:production` passed; live DCR returned 201 | kill switches above; mock `11a4449b`; D1 bookmark `000005c6-00000000-0000512d-21e255d1c68be6a99c07bff4f2234156` |
| 2026-11-24 | staging `d3eac376` | main `06f8d01` | Same code on `vocs-mcp-staging`; migration 0004 on `vocs-mcp-staging-login`                                                                                                                                                                                                                                                                                     | `34e6d3dc`; D1 bookmark `000004ae-00000000-0000512d-341c5249eec1a02d94df59809537445f`                           |
