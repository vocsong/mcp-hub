# Hub self-service rollout (off by default)

This is a Hub-only change for `mcp.vocs.io`. It relies on the existing production Vocs Login
registration (`mcp-hub`, exact `/login/callback`), not a signup endpoint in the Hub. Vocs Login
already supports verified Google/GitHub signup. The Hub verifies the pinned first-party exchange,
including issuer, audience, state, PKCE and source-session age. It uses only issuer + subject for
ownership, never email, profile fields or a bearer token presented by the browser.

## Stages

| `HUB_SELF_SERVICE_MODE`                     | New verified Hub principal               | Automatic OpenRouter scope ceiling                                                |
| ------------------------------------------- | ---------------------------------------- | --------------------------------------------------------------------------------- |
| `off` (default, including an unknown value) | Identity-only; operator grants as before | None                                                                              |
| `dashboard`                                 | Own dashboard and account catalog        | `models:read` only; no new key save, policy change, speech or client audio access |
| `byok`                                      | Own dashboard, catalog and BYOK controls | `models:read`, `speech:write`, `audio:read`                                       |

`byok` needs configured Hub OAuth/KV and the existing key encryption secret; without them the
self-service ceiling falls back to `dashboard`. The live-provider switch stays independent.
Both stages require the full production Hub with exact production login profile, product login,
capability auth and Hub storage. Staging, controller OAuth, the mock preview, local demo and the
legacy JWT/manual bearer paths cannot provision or consume these automatic grants. `dashboard:manage`
means the account's own dashboard, not an operator role. The verified native catalog bearer may
only read an existing principal's current catalog after the unchanged signature/introspection
checks; it cannot enroll the account or authorize a client or a tool call.

Migration `0005_self_service.sql` initializes no existing permissions. The verified login
callback creates the principal, its fixed self-service grants and the browser session together
in D1, only on the first successful sign-in while a stage is enabled. Individual permissions
live separately from operator grants; speech/audio rows are dormant outside `byok`. Relogin does
not reset them. Dashboard access (including in `dashboard` after a step-down) lets the owner
remove any saved key or audio; a delegated client still needs its own `audio:read`.

### Rollout blocker: existing uninvited accounts

A previous Hub sign-in without grants and a prior operator grant deletion leave the same rows.
There is no historical revocation ledger to tell them apart. Existing principals, including
ones created while the switch is off, stay on their current operator grants after relogin.
Do not mass-backfill from the absence of a grant or delete principal rows to force enrollment.

For a separately approved operator review, start with aggregate counts only, after `0005`:

```sql
SELECT
  count(*) FILTER (WHERE disabled_at IS NULL AND self_service = 1 AND auto_dashboard) AS eligible,
  count(*) FILTER (WHERE disabled_at IS NOT NULL) AS disabled,
  count(*) FILTER (WHERE disabled_at IS NULL AND self_service = 0) AS legacy_active,
  count(*) FILTER (WHERE disabled_at IS NULL AND self_service = 0 AND NOT manual_dashboard) AS legacy_without_dashboard
FROM (
  SELECT p.*,
    EXISTS (SELECT 1 FROM hub_self_service_permission g
      WHERE g.issuer=p.issuer AND g.subject=p.subject AND g.permission='dashboard:manage') AS auto_dashboard,
    EXISTS (SELECT 1 FROM hub_login_permission g
      WHERE g.issuer=p.issuer AND g.subject=p.subject AND g.permission='dashboard:manage') AS manual_dashboard
  FROM hub_login_principal p WHERE p.issuer='https://auth.vocs.io'
);
```

`legacy_without_dashboard` is the size of the unresolved cohort, not an eligibility list.
The query was not run against hosted storage. Keep individual review on the existing operator
path: verify an entitlement and no prior revocation independently before adding only the
requested manual grants. If no reliable evidence exists, leave access unchanged.

### BYOK and OAuth

The catalog's `accountScopes` describe which Hub scopes a user may delegate on an OpenRouter
connection. They do not prove an active OAuth connection, a usable provider key, or any upstream
OpenRouter authority. `catalog:read` authorizes discovery only. Each MCP client still uses
resource-bound OAuth, S256 PKCE and explicit per-client consent.
D1 checks the current ceiling and suspension at consent write, code redemption, credential
registration, refresh and every access. The latest key must be saved with explicit storage and
transmission consent by the owner, in their tenant alone. No Hub or shared provider key is used.
No key means no new speech job or upstream price fetch. Disconnect cancels unexecuted approvals;
it does not revoke clients or delete existing audio. Revoke the client separately if needed.

Paid speech still has the live price gate, exact-text approval by default, 2 KB input bound,
$0.10 reservation per dispatch, $1/day default (maximum $10), idempotency and the existing
audio retention limits. The owner can explicitly change approval and limits on their dashboard;
OAuth cannot change them. The budget is not a provider billing cap. Use a provider key with its
own spending limit. In-flight requests already authorized by the Hub may finish.

## Operator controls

- **Suspend an account** with the existing `hub_login_principal.disabled_at` on its exact
  `(issuer, subject)`. Existing sessions, subsequent sign-ins and user/refresh tokens are then
  refused. For a permanent client disconnect even if the account is later unsuspended, also
  revoke its authorization records as below.
- **Remove a permission** for the exact principal in `hub_self_service_permission` and, if
  separately granted, `hub_login_permission`. Removing the automatic `dashboard:manage`
  also disables that principal's automatic tool scopes. Manual grants remain independent.
  For permanent client revocation even if scopes are later intentionally restored, also mark the
  affected `hub_oauth_connection` and `hub_oauth_grant` rows revoked. Neither a sign-in nor
  stale OAuth KV state re-creates deleted permissions or clears revocation.
- **Revoke clients** with the existing owner dashboard control or RFC 7009. Operators must
  mark both lasting connections and unredeemed code grants revoked when cutting off all clients.
- **Erasure is not suspension.** Delete dependent sessions/connections, manual grants and the
  tenant's stored data according to the erasure policy before deleting the principal (which
  cascades its automatic rows). If the source account is still eligible, a deleted principal
  could sign in and enroll as new. Keep a suspension record when preventing re-enrollment.

## Deployment prerequisites

1. Review the permission diff and run local tests/builds. After approval, verify the exact
   production login registration and dedicated Hub D1/KV/Tenant, private R2 with lifecycle
   deletion, secrets and redacted operations configuration. Keep staging and controller off
   this rollout; never copy its bindings or point it at staging identity/storage.
2. Record the existing Worker version and a D1 bookmark. Apply additive `0005` to the production
   Hub `LOGIN_DB` before enabling either stage. Ship with `off` first and verify an existing manual
   user's access. No staging schema change is required by this feature.
3. Separately approve `dashboard`. Before opening it publicly, verify the plan for edge abuse
   limits, alerting and quotas (login starts and DCR already have limits, but wider self-service
   capacity is unqualified). Run an approved two-account HTTPS verification of onboarding,
   catalog isolation, scope removal, suspension, and client revocation. The existing models-only
   staging entry intentionally cannot serve as the BYOK rehearsal.
4. Separately approve `byok` after reviewing live price assumptions, provider limits, key recovery,
   upstream retention, and the absence of actual-cost reconciliation. Rehearse key/setup and
   revocation with `LIVE_PROVIDER=disabled` before approving wider dispatch. Local mocked
   evidence is not a live OAuth-client, cross-region revocation, or paid-provider check.
   Vocs Login has no upstream revocation backchannel to the Hub. Source logout/revocation can
   leave a Hub session (30 min) or existing client connection (up to 30 days) usable unless
   revoked locally. Review that residual window as part of activation.

## Rollback

- Redeploy with `dashboard` to remove automatic paid scopes, or `off` to remove all automatic
  access. Existing manual grants are independent. Set `LIVE_PROVIDER=disabled` to stop paid
  dispatch for everyone; `OAUTH_ENABLED=false` disables OAuth. Roll back the Worker if needed;
  the previous Worker does not read self-service grants. Leave the additive schema in place.
- These switches do not delete keys, jobs, audio or authorization records. A flag change is not
  permanent revocation: unrevoked connections can work again if their permissions become current
  again. Before re-enabling after a security incident, revoke affected `hub_oauth_connection`
  and `hub_oauth_grant` rows and reconcile suspended principals and removed grants on primary D1.
  Do not restore old authorization storage as a routine rollout rollback.
