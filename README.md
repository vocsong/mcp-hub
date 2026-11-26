# Vocs MCP Hub

A Cloudflare MCP hub, live at `https://mcp.vocs.io`. Members sign in with Vocs Login, connect their own OpenRouter key, set their limits, and connect MCP clients over OAuth to `https://mcp.vocs.io/openrouter`. The tools are `openrouter_models` and `openrouter_speech` (Voxtral Mini TTS). Speech runs on the member's own key. It sits behind a live price gate, the member's daily budget and, by default, per-request approval on the dashboard. A separate [models-only staging service](https://vocs-mcp-staging.vocs.workers.dev) uses the staging Vocs Login and never executes speech.

Production access is still operator-granted by default. The [self-service rollout](docs/SELF-SERVICE.md) describes the disabled-by-default path for new verified Vocs Login accounts. [Production](docs/PRODUCTION.md) has the resources, operator tasks, and deploy record.

## Status

- **Live:**
  - Vocs Login sign-in and the dashboard
  - encrypted bring-your-own OpenRouter key
  - daily budget, approval and retention controls
  - OAuth 2.1 for MCP clients: dynamic registration or a client ID metadata document, S256 PKCE, 15-minute access tokens, rotating refresh tokens, connections of up to 30 days that can be revoked on the dashboard
  - live speech with private, expiring audio
  - the native account catalog for Vocs Code (`/api/connections`)
- **Not done yet:**
  - billing reconciliation against actual OpenRouter cost (each request reserves $0.10)
  - account export
  - key rotation and recovery
  - external security review
  - two-account live verification
- **Still to confirm:** Dots and other third-party clients are expected to work through standard MCP OAuth, but each needs its own live check.

[The OAuth contract](docs/MCP-OAUTH.md), [account connections and the native catalog](docs/ACCOUNT-CONNECTIONS.md), [shared login](docs/SHARED-LOGIN.md), [staging](docs/STAGING.md) and [security](docs/SECURITY.md) cover each part. [CAPABILITY-TRIAL.md](docs/CAPABILITY-TRIAL.md) records the disabled one-request trial that production replaced.

## Run locally

Requires Node 24+ and npm.

```sh
npm ci
npm run types
npm run check
npm run dev
```

If Wrangler cannot enumerate network interfaces in a restricted environment, use `npm run dev:portable` (same Worker through Miniflare).

Open `http://localhost:8787/dashboard`. Bind to loopback only. Do not expose the local environment through tunnels or a public host. Never put a real key into demo mode; the server refuses it.

1. Enter a short sentence and choose **Prepare request**.
2. Review the exact text, model and voice; **Approve matching text**.
3. Choose **Execute approved request**.
4. Download the private test-tone audio, then delete it.
5. Change your budget and retention and repeat. Repeated execution of the same UUID does not generate or charge twice.

For an MCP-created pending request, paste its exact text in the dashboard before approval. The server verifies a keyed fingerprint. It does not store the text or send it back to the browser. If the page reloads, resend the approved request from the original MCP client; do not generate a new request ID to retry an uncertain result.

## Protocol

Streamable HTTP POST `/openrouter` uses the official MCP TypeScript SDK, stateless JSON responses. Tools:

- `openrouter_models`: reviewed presets, currently Voxtral Mini TTS with `en_paul_neutral`.
- `openrouter_speech`: `text` (maximum 2,000 UTF-8 bytes), `voice`, `requestId` (UUID). Returns pending approval, completed authenticated audio path, or uncertain status.

Only explicitly scoped identities may invoke capabilities. MCP clients cannot approve requests, modify budgets or save keys. Audio URLs require authentication; these are not public bearer links. OAuth-mode audio is served below the same `/openrouter` resource at `/openrouter/audio/{id}` with the `audio:read` scope. Actual client download support still needs verification. No remote-client compatibility claim is made yet.

## Safe assumptions

- One tenant Durable Object per verified issuer + subject. Account access does not grant any client access.
- $1/day local reservation budget, $0.10 per admitted call, approval on every request.
- Audio accessible for 24 hours by default, configurable 1–24 hours; immediate manual deletion.
- Text never persisted. Request fingerprints are tenant-bound HMACs and hidden from dashboard output.
- AES-256-GCM encrypted provider keys, fresh nonce and tenant/provider-bound AAD, explicit storage consent. No read-key endpoint.
- Minimal operational state: request ID, keyed fingerprint, timestamps, reservation/status, object reference. Idempotency records retained 30 days, daily counters 7 days.
- Uncertain outcomes retain the full reservation and are not automatically retried. Successful calls also retain the full reservation in this MVP; actual-cost reconciliation is a next step.
- The hub budget is an admission/reservation control, **not a guaranteed upstream spending cap**. Configure a provider-level key limit. Current documented pricing is an assumption to revalidate before enabling live calls.

## Layout

- `src/index.ts`: authenticated HTTP router and MCP SDK endpoint.
- `src/security.ts`: verified JWTs, bounded bodies, key encryption, HMACs.
- `src/tenant.ts`: durable isolated approvals, budgets, idempotency and cleanup.
- `src/provider.ts`: fixed OpenRouter speech adapter and labelled local tone.
- `src/dashboard.ts`: dashboard, no analytics scripts or third-party assets.
- `test/`: Cloudflare runtime security, transport and integration tests.
- `docs/SECURITY.md`: threat model, retention semantics and launch checklist.

## Never commit

Provider keys, encryption keys, OAuth secrets, JWTs, `.dev.vars*`, `.env*`, local `.wrangler` state, user text or generated audio. The repository may be public; application content remains private through access controls, not source secrecy.

`npm run build` and `npm run build:production` are dry runs only. Deploy production with the steps in [docs/PRODUCTION.md](docs/PRODUCTION.md#deploy), then run `npm run check:production`.

## Local design preview (retired from production)

A separate deployable entry point, `src/preview.ts`, safely previews the neutral dashboard without exposing the unfinished authenticated backend. `npm run dev:preview` opens it locally at `http://localhost:8788`.

`wrangler.preview.jsonc` is a local development target only. Never deploy it: `vocs-mcp-preview` now runs the real Hub from `wrangler.production.jsonc`, and the mock has no `Tenant` class.

The public mock routes accept only GET/HEAD for static assets. Dedicated `/login/*` routes handle the separate product identity session. All demo requests, simulated budget, approvals and generated test tones exist only in the browser tab's memory. Reload resets everything. No API-key input is present; `/openrouter` reports unavailable; `/api/*` is not implemented. The restrictive CSP blocks browser network connections. The UI clearly labels the mock, its lack of billing/authentication, and Cloudflare hosting metadata caveat. `/health` identifies the mock version and separately reports the identity-only login/storage status.

The server-side MVP remains separate and disabled by default. Publishing the design preview does not complete OAuth, real TTS, multi-user production security or MCP client compatibility.

The public page is derived from the frozen template in `src/preview-template.ts` by guarded rewrites in `src/preview-assets.ts`: each edit must match exactly once, or the module throws while loading, so tests, `check:preview` and Worker start-up fail instead of publishing private template copy or the key form.

## Vocs UI

Every page uses the shared [Vocs UI](src/vocs-ui/README.md) design system with the amber MCP Hub hue (`data-product="mcp"`); the theme follows the system. `src/vocs-ui/` is a vendored copy of `vocsong/vocs.io` `design/system/` — never edit it here. Re-vendor from a vocs.io checkout with `node scripts/sync-design-system.mjs --vendor <this repo>/src/vocs-ui`.

There is no static-assets binding, so each HTML entry (`src/index.ts`, `src/preview.ts`, `src/staging.ts`) serves the assets same-origin from `src/ui/assets.ts`: `/ui/vocs-ui.css` (fonts, tokens, components and the MCP layer in `src/ui/mcp-css.ts`, which uses only `--v-*` tokens), `/ui/vocs-ui.js` (closes the product switcher), `/ui/fonts/*.woff2` (immutable) and `/favicon.svg`. Shell partials live in `src/ui/shell.ts`. Pages need no inline styles or scripts; their CSPs only add `font-src 'self'`, `img-src 'self'` and, for OAuth and staging pages, `style-src 'self'`.
