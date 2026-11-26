import { PRODUCTION_LOGIN, selectLoginProfile } from "./login/profile";
import type { Env } from "./types";

export type SelfServiceMode = "off" | "dashboard" | "byok";

/** Only the full Hub entry opts in. Preview, staging and controller entries do not
 * pass a self-service mode to shared handlers, even if their vars are copied. */
export function selfServiceMode(env: Env): SelfServiceMode {
  if (
    (env.HUB_SELF_SERVICE_MODE !== "dashboard" &&
      env.HUB_SELF_SERVICE_MODE !== "byok") ||
    selectLoginProfile(env) !== PRODUCTION_LOGIN ||
    env.APP_MODE !== "production" ||
    env.PRODUCT_LOGIN_ENABLED !== "true" ||
    env.CAPABILITY_AUTH_ENABLED !== "true" ||
    !env.LOGIN_DB ||
    !env.TENANTS ||
    !env.AUDIO
  )
    return "off";
  // Never enable self-service paid scopes on the manual-token path. The live-provider
  // switch is independent: operators can test BYOK setup while dispatch stays disabled.
  return env.HUB_SELF_SERVICE_MODE === "byok" &&
    env.OAUTH_ENABLED === "true" &&
    env.OAUTH_KV &&
    env.KEY_ENCRYPTION_KEY
    ? "byok"
    : "dashboard";
}

/** Trusted SQL fragment, used for display and inside the OAuth D1 guards. Off mode
 * must work without the new schema. A removed self-service dashboard grant also
 * disables all the automatic tool grants; it never interferes with manual grants. */
export function accountPermissionSource(mode: SelfServiceMode): string {
  const manual =
    "SELECT issuer, subject, permission, 1 AS operator_grant FROM hub_login_permission";
  if (mode === "off") return `(${manual})`;
  return `(${manual} UNION ALL
    SELECT g.issuer, g.subject, g.permission, 0 AS operator_grant
    FROM hub_self_service_permission g
    WHERE ${mode === "byok" ? "1" : "g.permission IN ('dashboard:manage', 'models:read')"}
    AND EXISTS (SELECT 1 FROM hub_self_service_permission d
      WHERE d.issuer = g.issuer AND d.subject = g.subject AND d.permission = 'dashboard:manage'))`;
}

export async function readAccountPermissions(
  db: D1DatabaseSession,
  mode: SelfServiceMode,
  owner: { issuer: string; subject: string },
) {
  const rows = await db
    .prepare(
      `SELECT g.permission, g.operator_grant FROM ${accountPermissionSource(mode)} g
      JOIN hub_login_principal p ON p.issuer = g.issuer AND p.subject = g.subject
      WHERE g.issuer = ? AND g.subject = ? AND p.disabled_at IS NULL`,
    )
    .bind(owner.issuer, owner.subject)
    .all<{ permission: string; operator_grant: number }>();
  return {
    grants: new Set(rows.results.map((row) => row.permission)),
    operatorDashboard: rows.results.some(
      (row) =>
        row.operator_grant === 1 && row.permission === "dashboard:manage",
    ),
  };
}
