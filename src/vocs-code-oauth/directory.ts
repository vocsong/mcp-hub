import { STAGING_LOGIN } from "../login/profile";
import { readLoginSession } from "../login/worker";
import { ACCOUNT_ID, BINDING_ID } from "./config";

interface BindingIdentity {
  bindingId: string;
  accountId: string;
  subject: string;
}
export interface BrowserIdentity extends BindingIdentity {
  sessionHash: string;
  sessionExpiresAt: number;
}
const subjectPattern = /^[A-Za-z0-9_-]{1,128}$/;
const sessionPattern = /^[A-Za-z0-9_-]{43}$/;
const live = `b.issuer = ? AND b.subject = ? AND b.retired_at IS NULL AND p.disabled_at IS NULL`;
const directory = `hub_vocs_code_binding b JOIN hub_login_principal p ON p.issuer=b.issuer AND p.subject=b.subject`;

/** Login identifies the user but never infers a relay account. Only a live operator binding does. */
export async function browserIdentity(
  request: Request,
  db: D1Database,
): Promise<BrowserIdentity | null | false> {
  const primary = db.withSession("first-primary");
  const session = await readLoginSession(request, primary, {
    LOGIN_PROFILE: "staging",
    PUBLIC_ORIGIN: STAGING_LOGIN.origin,
  });
  if (!session) return null;
  const binding = await primary
    .prepare(
      `SELECT b.binding_id AS bindingId, b.relay_account AS accountId FROM ${directory} WHERE ${live}`,
    )
    .bind(STAGING_LOGIN.issuer, session.subject)
    .first<{ bindingId: string; accountId: string }>();
  if (
    !binding ||
    !BINDING_ID.test(binding.bindingId) ||
    !ACCOUNT_ID.test(binding.accountId)
  )
    return false;
  return {
    ...binding,
    subject: session.subject,
    sessionHash: session.token_hash,
    sessionExpiresAt: session.expires_at,
  };
}

/** Primary reads only. A replacement mapping never reactivates tokens bound to the old id. */
export async function bindingIsCurrent(
  db: D1Database,
  identity: BindingIdentity,
  session?: Pick<BrowserIdentity, "sessionHash" | "sessionExpiresAt">,
): Promise<boolean> {
  if (
    !subjectPattern.test(identity.subject) ||
    !BINDING_ID.test(identity.bindingId) ||
    !ACCOUNT_ID.test(identity.accountId)
  )
    return false;
  const primary = db.withSession("first-primary");
  const where = `${live} AND b.binding_id = ? AND b.relay_account = ?`;
  const keys = [
    STAGING_LOGIN.issuer,
    identity.subject,
    identity.bindingId,
    identity.accountId,
  ];
  if (!session)
    return !!(await primary
      .prepare(`SELECT 1 FROM ${directory} WHERE ${where}`)
      .bind(...keys)
      .first());
  const now = Date.now();
  if (
    !sessionPattern.test(session.sessionHash) ||
    !Number.isSafeInteger(session.sessionExpiresAt) ||
    session.sessionExpiresAt <= now
  )
    return false;
  return !!(await primary
    .prepare(
      `SELECT 1 FROM ${directory} WHERE ${where}
    AND EXISTS (SELECT 1 FROM hub_login_session s WHERE s.issuer=b.issuer AND s.subject=b.subject
      AND s.token_hash = ? AND s.expires_at = ? AND s.expires_at > ?)`,
    )
    .bind(...keys, session.sessionHash, session.sessionExpiresAt, now)
    .first());
}
