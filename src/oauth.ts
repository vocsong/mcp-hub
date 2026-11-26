import { selectLoginProfile, capabilityScopes } from "./login/profile";
/** Disabled-by-default OAuth trial. Protocol cryptography/lifecycle belongs to the official library.
 * D1 guards add primary-consistent source-session, consent and redemption/revocation checks.
 */
import {
  OAuthAuthorizationServer,
  OAuthResourceServer,
  OAuthError,
  AuthorizationError,
  insufficientScope,
  type AuthRequest,
} from "@cloudflare/workers-oauth-provider";
import {
  readLoginSession,
  hashLoginToken,
  returnCookie,
  type LoginEnv,
} from "./login/worker";
import { boundedBody, digest } from "./security";
import { consentHtml, signInRequiredHtml } from "./oauth-ui";
import { hubAccessNote } from "./ui/shell";
import { Fault, type Identity } from "./types";
import {
  accountPermissionSource,
  readAccountPermissions,
  type SelfServiceMode,
} from "./self-service";
export interface OAuthEnv extends LoginEnv {
  APP_MODE?: string;
  CAPABILITY_AUTH_ENABLED?: string;
  OAUTH_ENABLED?: string;
  OAUTH_DCR_ENABLED?: string;
  OAUTH_KV?: KVNamespace;
}
/** Consent to code exchange: a code-stage grant lives at most this long. */
const CODE_WINDOW_MS = 300_000;
/** Access tokens are short; clients renew them with their refresh token. */
export const ACCESS_TOKEN_TTL = 900;
/** A connection (and its refresh token) ends this long after the code exchange, however
 * often it is refreshed. The user can revoke it sooner on the dashboard. */
export const CONNECTION_TTL = 30 * 86_400;
const safeHeaders = {
  "Cache-Control": "no-store",
  Pragma: "no-cache",
  "Referrer-Policy": "no-referrer",
  "X-Content-Type-Options": "nosniff",
};
const json = (value: unknown, status = 200) =>
  Response.json(value, { status, headers: safeHeaders });
export function oauthEnabled(env: OAuthEnv) {
  return (
    env.CAPABILITY_AUTH_ENABLED === "true" &&
    env.OAUTH_ENABLED === "true" &&
    env.APP_MODE === "production" &&
    env.PRODUCT_LOGIN_ENABLED === "true"
  );
}
/** CSP source for a validated redirect URI: its origin (http/https), else its scheme. */
export function formActionSource(redirectUri: string): string {
  const url = new URL(redirectUri);
  if (url.protocol === "https:" || url.protocol === "http:") return url.origin;
  if (!/^[a-z][a-z0-9+.-]*:$/.test(url.protocol))
    throw new Fault("invalid_request");
  return url.protocol;
}
function originCheck(req: Request, origin: string) {
  if (
    req.headers.get("Origin") !== origin ||
    req.headers.get("Sec-Fetch-Site") === "cross-site"
  )
    throw new Fault("invalid_origin", 403);
}
function scopeCheck(auth: AuthRequest, resource: string, allowed: string[]) {
  if (
    auth.codeChallengeMethod !== "S256" ||
    !auth.codeChallenge ||
    !/^[A-Za-z0-9_-]{43}$/.test(auth.codeChallenge)
  )
    throw new Fault("invalid_request");
  if (auth.resource !== resource) throw new Fault("invalid_target");
  if (
    !auth.scope.includes("models:read") ||
    auth.scope.some((s) => !allowed.includes(s))
  )
    throw new Fault("invalid_scope");
}
// These predicates are repeated inside writes, not merely checked before them.
// Alias and scope expressions are SQL literals supplied by this module, not requests.
function grantGuards(mode: SelfServiceMode) {
  const source = accountPermissionSource(mode);
  const holds = (owner: string, scopes: string) =>
    `NOT EXISTS (SELECT 1 FROM json_each(${scopes}) x WHERE NOT EXISTS
    (SELECT 1 FROM ${source} g WHERE g.issuer=${owner}.issuer AND g.subject=${owner}.subject AND g.permission=x.value))`;
  // A code-stage grant also depends on its source session. Binds now, then now + 5000.
  const current = `EXISTS (SELECT 1 FROM hub_login_session s JOIN hub_login_principal p ON p.issuer=s.issuer AND p.subject=s.subject
   WHERE s.token_hash=hub_oauth_grant.session_hash AND s.issuer=hub_oauth_grant.issuer AND s.subject=hub_oauth_grant.subject
   AND p.disabled_at IS NULL AND s.expires_at > ? AND s.authenticated_at <= ?)
   AND ${holds("hub_oauth_grant", "hub_oauth_grant.scopes")}`;
  // Lasting connections no longer depend on the browser session. Binds one now.
  const live = (c: string) => `${c}.revoked_at IS NULL AND ${c}.expires_at > ?
   AND EXISTS (SELECT 1 FROM hub_login_principal p WHERE p.issuer=${c}.issuer AND p.subject=${c}.subject AND p.disabled_at IS NULL)
   AND ${holds(c, `${c}.scopes`)}`;
  return { holds, current, live };
}
type Guard = {
  id: string;
  issuer: string;
  subject: string;
  scopes: string;
  expires_at: number;
};
const unavailable = () =>
  new OAuthError("invalid_grant", { description: "Grant is unavailable" });
/** Public authorization-code clients only; refresh_token is the one extra grant allowed. */
function publicCodeClient(grantTypes: unknown): boolean {
  if (grantTypes === undefined) return true;
  return (
    Array.isArray(grantTypes) &&
    grantTypes.includes("authorization_code") &&
    grantTypes.every(
      (g) => g === "authorization_code" || g === "refresh_token",
    ) &&
    new Set(grantTypes).size === grantTypes.length
  );
}
export async function handleOAuth(
  req: Request,
  env: OAuthEnv,
  ctx: ExecutionContext,
  authorizedHandler: (who: Identity) => Promise<Response>,
  mode: SelfServiceMode = "off",
): Promise<Response | null> {
  const url = new URL(req.url),
    path = url.pathname;
  const owns =
    path.startsWith("/oauth/") ||
    path.startsWith("/.well-known/oauth-") ||
    path === "/api/oauth/grants" ||
    path.startsWith("/api/oauth/grants/") ||
    path === "/openrouter" ||
    path.startsWith("/openrouter/");
  if (!owns || !oauthEnabled(env)) return null;
  try {
    const profile = selectLoginProfile(env);
    if (!profile) throw new Fault("oauth_not_configured", 503);
    const origin = profile.origin;
    const allowed = capabilityScopes(profile);
    const selfService = profile.name === "production" ? mode : "off";
    const { holds, current, live } = grantGuards(selfService);
    if (
      !env.LOGIN_DB ||
      !env.OAUTH_KV ||
      new URL(origin).protocol !== "https:" ||
      new URL(origin).origin !== origin
    )
      throw new Fault("oauth_not_configured", 503);
    if (url.origin !== origin) throw new Fault("invalid_host", 403);
    const resource = origin + "/openrouter",
      db = env.LOGIN_DB.withSession("first-primary");
    let issuing: { id: string; clientId: string } | undefined;
    const server = new OAuthAuthorizationServer<OAuthEnv>({
      issuer: origin,
      authorizeEndpoint: "/oauth/authorize",
      tokenEndpoint: "/oauth/token",
      resources: [resource],
      defaultResource: resource,
      accessTokenTTL: ACCESS_TOKEN_TTL,
      refreshTokenTTL: CONNECTION_TTL,
      scopesSupported: allowed,
      allowTokenExchangeGrant: false,
      clientIdMetadataDocumentEnabled: true,
      ...(env.OAUTH_DCR_ENABLED === "true"
        ? {
            clientRegistrationEndpoint: "/oauth/register",
            clientRegistrationTTL: 86400,
          }
        : {}),
      onError: ({ code, status, headers }) =>
        Response.json(
          { error: code, error_description: "OAuth request rejected" },
          { status, headers: { ...headers, ...safeHeaders } },
        ),
      clientRegistrationCallback: async ({ clientMetadata: m }) => {
        if (
          m.token_endpoint_auth_method !== "none" ||
          m.software_statement ||
          m.jwks_uri ||
          m.jwks ||
          !publicCodeClient(m.grant_types) ||
          (m.response_types && JSON.stringify(m.response_types) !== '["code"]')
        )
          return {
            description: "Only public authorization-code clients are supported",
          };
        for (const [id, window, limit] of [
          [1, Math.floor(Date.now() / 60000), 10],
          [2, Math.floor(Date.now() / 86400000), 1000],
        ]) {
          const ok = await db
            .prepare(
              `INSERT INTO hub_oauth_rate VALUES (?, ?, 1) ON CONFLICT(id) DO UPDATE SET window=excluded.window,count=CASE WHEN window=excluded.window THEN count+1 ELSE 1 END WHERE window!=excluded.window OR count < ? RETURNING count`,
            )
            .bind(id, window, limit)
            .first();
          if (!ok)
            return {
              code: "temporarily_unavailable",
              description: "Registration limit reached",
              status: 429,
            };
        }
      },
      tokenExchangeCallback: async (o) => {
        const bridge = o.props?.bridgeId;
        if (typeof bridge !== "string" || o.resource !== resource)
          throw unavailable();
        const now = Date.now();
        const owned = async (row: Guard | null) =>
          !!row &&
          (await digest(row.issuer + "\0" + row.subject)) === o.userId &&
          o.requestedScope.every(
            (s) => allowed.includes(s) && JSON.parse(row.scopes).includes(s),
          );
        if (o.grantType === "authorization_code") {
          // Exactly one exchange claims the consented grant, while its source session lives.
          const row = await db
            .prepare(
              `UPDATE hub_oauth_grant SET exchanged=1 WHERE id=? AND client_id=? AND resource=? AND issuer=? AND exchanged=0 AND revoked_at IS NULL AND expires_at>=? AND ${current} RETURNING *`,
            )
            .bind(
              bridge,
              o.clientId,
              resource,
              profile.issuer,
              now,
              now,
              now + 5000,
            )
            .first<Guard>();
          if (!row || !(await owned(row))) throw unavailable();
          // The connection outlives the session. Recheck when inserting so revocation
          // or logout while checking ownership cannot turn a code into a usable grant.
          const createdAt = Date.now();
          const created = await db
            .prepare(
              `INSERT INTO hub_oauth_connection(id,issuer,subject,client_id,client_name,resource,scopes,created_at,expires_at,last_used_at)
               SELECT id,issuer,subject,client_id,client_name,resource,scopes,?,?,? FROM hub_oauth_grant
               WHERE id=? AND exchanged=1 AND revoked_at IS NULL AND expires_at>=? AND ${current}
               ON CONFLICT(id) DO NOTHING RETURNING id`,
            )
            .bind(
              createdAt,
              createdAt + CONNECTION_TTL * 1000,
              createdAt,
              row.id,
              createdAt,
              createdAt,
              createdAt + 5000,
            )
            .first();
          if (!created) throw unavailable();
          issuing = { id: row.id, clientId: o.clientId };
          return {
            accessTokenTTL: ACCESS_TOKEN_TTL,
            refreshTokenTTL: CONNECTION_TTL,
            accessTokenScope: o.requestedScope,
          };
        }
        if (o.grantType === "refresh_token") {
          // The library rotates the refresh token; D1 decides whether the connection lives.
          const row = await db
            .prepare(
              `UPDATE hub_oauth_connection SET last_used_at=? WHERE id=? AND client_id=? AND resource=? AND issuer=? AND ${live("hub_oauth_connection")} RETURNING *`,
            )
            .bind(now, bridge, o.clientId, resource, profile.issuer, now)
            .first<Guard>();
          if (!row || !(await owned(row))) throw unavailable();
          issuing = { id: row.id, clientId: o.clientId };
          return {
            accessTokenTTL: Math.max(
              1,
              Math.min(
                ACCESS_TOKEN_TTL,
                Math.floor((row.expires_at - now) / 1000),
              ),
            ),
            accessTokenScope: o.requestedScope,
          };
        }
        throw unavailable();
      },
    });
    const api = server.getOAuthApi(env);
    const rs = new OAuthResourceServer<OAuthEnv, Identity>({
      resourceMetadata: {
        resource,
        authorization_servers: [origin],
        resource_name: "Vocs OpenRouter",
      },
      requiredScopes: ["models:read"],
      validateToken: () => async (r, t) => {
        const token = await server.validateToken<{ bridgeId: string }>(
          r,
          t,
          env,
        );
        if (!token || typeof token.props?.bridgeId !== "string") return null;
        const now = Date.now();
        // The access token must be one the Hub recorded, for a connection that is live now.
        const row = await db
          .prepare(
            `SELECT c.* FROM hub_oauth_credential t JOIN hub_oauth_connection c ON c.id=t.connection_id
           WHERE t.token_hash=? AND t.kind='access' AND t.connection_id=? AND t.client_id=? AND t.expires_at>?
           AND c.client_id=t.client_id AND c.resource=? AND c.issuer=? AND ${live("c")}`,
          )
          .bind(
            await hashLoginToken(t),
            token.props.bridgeId,
            token.clientId,
            now,
            r,
            profile.issuer,
            now,
          )
          .first<Guard>();
        if (
          !row ||
          token.userId !== (await digest(row.issuer + "\0" + row.subject)) ||
          token.scope.some(
            (s) => !allowed.includes(s) || !JSON.parse(row.scopes).includes(s),
          )
        )
          return null;
        return {
          ...token,
          props: {
            tenant: token.userId,
            scopes: token.scope,
            dashboard: false,
          },
        };
      },
      handler: {
        fetch: async (request, _env, context) => {
          const required = ["models:read"];
          if (path.startsWith("/openrouter/audio/"))
            required.push("audio:read");
          if (request.method === "POST") {
            const raw = await boundedBody(request.clone() as Request);
            try {
              const body = JSON.parse(new TextDecoder().decode(raw));
              if (
                body.method === "tools/call" &&
                body.params?.name === "openrouter_speech"
              )
                required.push("speech:write");
            } catch {}
          }
          if (required.some((s) => !context.auth.scope.includes(s)))
            return insufficientScope(context.auth, required);
          return authorizedHandler(context.props);
        },
      },
    });
    if (path === "/openrouter" || path.startsWith("/openrouter/")) {
      if (
        (req.headers.has("Origin") && req.headers.get("Origin") !== origin) ||
        req.headers.get("Sec-Fetch-Site") === "cross-site"
      )
        throw new Fault("invalid_origin", 403);
      if (
        req.headers.has("Cookie") ||
        req.headers.has("Cf-Access-Jwt-Assertion")
      )
        throw new Fault("invalid_identity", 401);
    }
    if (
      path === "/openrouter" ||
      path.startsWith("/openrouter/") ||
      path.startsWith("/.well-known/oauth-protected-resource")
    )
      return await rs.fetch(req, env, ctx);
    if (path === "/oauth/authorize" || path.startsWith("/api/oauth/grants")) {
      if (
        req.headers.has("Authorization") ||
        req.headers.has("Cf-Access-Jwt-Assertion")
      )
        throw new Fault("invalid_identity", 401);
      if (req.method !== "GET") originCheck(req, origin);
      const session = await readLoginSession(req, db, env);
      // A session about to lapse cannot see consent through to the code exchange.
      if (!session || session.expires_at < Date.now() + 60000) {
        const accessNote =
          profile.name === "production"
            ? hubAccessNote(selfService !== "off")
            : undefined;
        const page = new Response(signInRequiredHtml(accessNote), {
          status: 401,
          headers: {
            ...safeHeaders,
            "Content-Type": "text/html; charset=utf-8",
            "Content-Security-Policy":
              "default-src 'none'; style-src 'self'; font-src 'self'; img-src 'self'; frame-ancestors 'none'; base-uri 'none'",
          },
        });
        // Finishing sign-in returns the browser to this exact authorization request.
        const resume =
          req.method === "GET" && path === "/oauth/authorize"
            ? returnCookie(path + url.search)
            : null;
        if (resume) page.headers.append("Set-Cookie", resume);
        return page;
      }
      if (path.startsWith("/api/oauth/grants")) {
        if (req.method === "GET" && path === "/api/oauth/grants") {
          const rows = await db
            .prepare(
              "SELECT id,client_id,client_name,scopes,resource,created_at,expires_at,last_used_at,revoked_at FROM hub_oauth_connection WHERE issuer=? AND subject=? ORDER BY created_at DESC LIMIT 100",
            )
            .bind(session.issuer, session.subject)
            .all();
          return json({
            grants: rows.results.map((r: any) => ({
              id: r.id,
              clientId: r.client_id,
              clientName: r.client_name,
              scopes: JSON.parse(r.scopes),
              resource: r.resource,
              createdAt: r.created_at,
              expiresAt: r.expires_at,
              lastUsedAt: r.last_used_at,
              revokedAt: r.revoked_at,
            })),
          });
        }
        if (
          req.method === "DELETE" &&
          /^\/api\/oauth\/grants\/[a-f0-9-]{36}$/.test(path)
        ) {
          const id = path.split("/").pop(),
            now = Date.now();
          // Ends the lasting connection and any code it has not exchanged yet.
          await db.batch([
            db
              .prepare(
                "UPDATE hub_oauth_connection SET revoked_at=? WHERE id=? AND issuer=? AND subject=? AND revoked_at IS NULL",
              )
              .bind(now, id, session.issuer, session.subject),
            db
              .prepare(
                "UPDATE hub_oauth_grant SET revoked_at=? WHERE id=? AND issuer=? AND subject=? AND revoked_at IS NULL",
              )
              .bind(now, id, session.issuer, session.subject),
          ]);
          return json({ revoked: true });
        }
        throw new Fault("method_not_allowed", 405);
      }
      const now = Date.now(),
        expiry = Math.min(session.expires_at, now + CODE_WINDOW_MS);
      if (session.authenticated_at > now + 5000)
        throw new Fault("fresh_authentication_required", 401);
      const { grants } = await readAccountPermissions(db, selfService, session);
      if (req.method === "GET") {
        const auth = await api.parseAuthRequest(req);
        scopeCheck(auth, resource, allowed);
        if (auth.scope.some((s) => !grants.has(s)))
          throw new Fault("invalid_scope", 403);
        const description = await api.describeConsent(auth);
        await db
          .prepare("DELETE FROM hub_oauth_consent WHERE expires_at<=?")
          .bind(now)
          .run();
        const reservation = await hashLoginToken(crypto.randomUUID());
        const inserted = await db
          .prepare(
            `INSERT INTO hub_oauth_consent(handle_hash,session_hash,requested,expires_at) SELECT ?,?,?,? WHERE (SELECT count(*) FROM hub_oauth_consent WHERE session_hash=?)<20 RETURNING handle_hash`,
          )
          .bind(
            reservation,
            session.token_hash,
            JSON.stringify(auth.scope),
            Math.min(expiry, now + 300000),
            session.token_hash,
          )
          .first();
        if (!inserted) throw new Fault("try_later", 429);
        const transaction = await api.beginConsent(auth);
        await db
          .prepare(
            "UPDATE hub_oauth_consent SET handle_hash=? WHERE handle_hash=? AND session_hash=?",
          )
          .bind(
            await hashLoginToken(transaction.handle),
            reservation,
            session.token_hash,
          )
          .run();
        const h = new Headers(transaction.headers);
        Object.entries(safeHeaders).forEach(([k, v]) => h.set(k, v));
        h.set("Content-Type", "text/html; charset=utf-8");
        // no-referrer makes Chromium send `Origin: null` on the consent POST, which
        // originCheck rightly rejects. same-origin keeps the CSRF-verifiable Origin for the
        // same-origin form submission without ever sending this URL to the client.
        h.set("Referrer-Policy", "same-origin");
        // Chromium also applies form-action to the redirect that follows the POST, so the
        // library-validated redirect origin must be allowed alongside 'self'.
        h.set(
          "Content-Security-Policy",
          `default-src 'none'; style-src 'self'; font-src 'self'; img-src 'self'; form-action 'self' ${formActionSource(description.redirectUri)}; frame-ancestors 'none'; base-uri 'none'`,
        );
        return new Response(
          consentHtml({
            clientName: description.clientName,
            clientDomain: description.clientDomain,
            redirectHost: description.redirectHost,
            redirectUri: description.redirectUri,
            redirectIsLoopback: description.redirectIsLoopback,
            resource,
            handle: transaction.handle,
            scopes: auth.scope,
            staging: profile.name === "staging",
            selfService: selfService !== "off",
          }),
          { headers: h },
        );
      }
      if (
        req.method !== "POST" ||
        req.headers.get("Content-Type")?.split(";")[0] !==
          "application/x-www-form-urlencoded"
      )
        throw new Fault("invalid_request");
      const form = new URLSearchParams(
        new TextDecoder().decode(await boundedBody(req, 8192)),
      );
      if (
        form.getAll("handle").length !== 1 ||
        form.getAll("decision").length !== 1
      )
        throw new Fault("invalid_request");
      const handle = form.get("handle")!,
        selected = [...new Set(form.getAll("scope"))];
      const binding = await db
        .prepare(
          "UPDATE hub_oauth_consent SET consumed=1 WHERE handle_hash=? AND session_hash=? AND consumed=0 AND expires_at>? RETURNING requested",
        )
        .bind(await hashLoginToken(handle), session.token_hash, now)
        .first<{ requested: string }>();
      if (!binding) throw new Fault("invalid_request");
      if (form.get("decision") === "deny") {
        const denied = await api.denyConsent(req, handle);
        denied.headers.set("Referrer-Policy", "no-referrer");
        return new Response(null, { status: 302, headers: denied.headers });
      }
      if (
        form.get("decision") !== "approve" ||
        !selected.includes("models:read") ||
        selected.some(
          (s) =>
            !allowed.includes(s) ||
            !grants.has(s) ||
            !JSON.parse(binding.requested).includes(s),
        )
      )
        throw new Fault("invalid_scope");
      const approved = await api.approveConsent(req, handle, {
        scope: selected,
      });
      scopeCheck(approved.request, resource, allowed);
      const id = crypto.randomUUID();
      // Display only: the dashboard names the connection with the client's registered name.
      const clientName =
        (await api.lookupClient(approved.request.clientId))?.clientName?.slice(
          0,
          120,
        ) || null;
      // Atomically require the exact source session, current principal and every selected grant.
      const inserted = await db
        .prepare(
          `INSERT INTO hub_oauth_grant(id,session_hash,issuer,subject,client_id,resource,scopes,created_at,expires_at,exchanged,revoked_at,client_name)
 SELECT ?,s.token_hash,s.issuer,s.subject,?,?,?,?,?,0,NULL,?
 FROM hub_login_session s JOIN hub_login_principal p ON p.issuer=s.issuer AND p.subject=s.subject
 WHERE s.token_hash=? AND s.issuer=? AND s.subject=? AND p.disabled_at IS NULL AND s.expires_at>?
 AND s.authenticated_at<=? AND ${holds("s", "?")} RETURNING id`,
        )
        .bind(
          id,
          approved.request.clientId,
          resource,
          JSON.stringify(selected),
          now,
          expiry,
          clientName,
          session.token_hash,
          session.issuer,
          session.subject,
          now,
          now + 5000,
          JSON.stringify(selected),
        )
        .first();
      if (!inserted) throw new Fault("invalid_grant");
      const result = await api.completeAuthorization({
        request: approved.request,
        userId: await digest(session.issuer + "\0" + session.subject),
        metadata: {},
        scope: selected,
        props: { bridgeId: id },
        revokeExistingGrants: false,
      });
      approved.headers.set("Location", result.redirectTo);
      approved.headers.set("Referrer-Policy", "no-referrer");
      return new Response(null, { status: 302, headers: approved.headers });
    }
    // Bound library form/JSON parsers before dispatch, including requests lacking Content-Length.
    if (req.method === "POST") {
      const bytes = await boundedBody(req, 16384);
      req = new Request(req, { body: bytes as Uint8Array<ArrayBuffer> });
      if (path === "/oauth/token") {
        const form = new URLSearchParams(new TextDecoder().decode(bytes));
        if (
          form.get("grant_type") === "authorization_code" &&
          (form.getAll("code_verifier").length !== 1 ||
            !/^[A-Za-z0-9._~-]{43,128}$/.test(form.get("code_verifier") || ""))
        )
          throw new Fault("invalid_request");
        if (!form.has("grant_type") && form.get("token")) {
          if (
            form.getAll("token").length !== 1 ||
            form.getAll("client_id").length > 1
          )
            throw new Fault("invalid_request");
          // Either recorded token kind identifies its connection; revoking one ends both.
          const token = await db
            .prepare(
              "SELECT connection_id,client_id FROM hub_oauth_credential WHERE token_hash=?",
            )
            .bind(await hashLoginToken(form.get("token")!))
            .first<{ connection_id: string; client_id: string }>();
          let claimedClient = form.get("client_id");
          // Extract only a routing identity. The library below exclusively authenticates it.
          const authorization = req.headers.get("Authorization");
          if (authorization) {
            if (claimedClient || !/^Basic /i.test(authorization))
              throw new Fault("invalid_request");
            try {
              const raw = atob(authorization.slice(6));
              const split = raw.indexOf(":");
              if (split < 0) throw Error();
              claimedClient = decodeURIComponent(
                raw.slice(0, split).replace(/\+/g, " "),
              );
            } catch {
              throw new Fault("invalid_client", 401);
            }
          } else if (!claimedClient && token) {
            // Bind an assertion-only request to the token owner, then let the library verify
            // assertion issuer, subject, audience, signature and replay protections.
            claimedClient = token.client_id;
            form.set("client_id", claimedClient);
            req = new Request(req, { body: form });
          }
          const response = await server.fetch(req, env, ctx);
          if (
            response.ok &&
            token &&
            claimedClient === token.client_id &&
            typeof token.connection_id === "string"
          ) {
            await db
              .prepare(
                "UPDATE hub_oauth_connection SET revoked_at=? WHERE id=? AND client_id=? AND issuer=? AND resource=? AND revoked_at IS NULL",
              )
              .bind(
                Date.now(),
                token.connection_id,
                token.client_id,
                profile.issuer,
                resource,
              )
              .run();
          }
          const h = new Headers(response.headers);
          Object.entries(safeHeaders).forEach(([k, v]) => h.set(k, v));
          return new Response(response.body, {
            status: response.status,
            headers: h,
          });
        }
      }
    }
    const response = await server.fetch(req, env, ctx);
    if (path === "/oauth/token" && req.method === "POST" && response.ok) {
      const body = (await response.clone().json()) as {
        access_token?: unknown;
        refresh_token?: unknown;
        expires_in?: unknown;
      };
      if (typeof body.access_token !== "string" || !issuing)
        throw new Fault("temporarily_unavailable", 503);
      const now = Date.now();
      const lifetime =
        typeof body.expires_in === "number" && body.expires_in > 0
          ? Math.min(body.expires_in, ACCESS_TOKEN_TTL)
          : ACCESS_TOKEN_TTL;
      // Record before returning: a token the Hub never recorded never validates, and a
      // connection revoked while the library worked records nothing.
      const record = (
        token: string,
        kind: "access" | "refresh",
        expires: number,
      ) =>
        db
          .prepare(
            `INSERT INTO hub_oauth_credential(token_hash,connection_id,client_id,kind,expires_at)
           SELECT ?,c.id,c.client_id,?,min(?,c.expires_at) FROM hub_oauth_connection c
           WHERE c.id=? AND c.client_id=? AND c.issuer=? AND c.resource=? AND ${live("c")} RETURNING token_hash`,
          )
          .bind(
            token,
            kind,
            expires,
            issuing!.id,
            issuing!.clientId,
            profile.issuer,
            resource,
            now,
          );
      const statements = [
        record(
          await hashLoginToken(body.access_token),
          "access",
          now + lifetime * 1000,
        ),
      ];
      if (typeof body.refresh_token === "string")
        statements.push(
          record(
            await hashLoginToken(body.refresh_token),
            "refresh",
            now + CONNECTION_TTL * 1000,
          ),
        );
      const saved = await db.batch(statements);
      if (saved.some((r) => r.results.length !== 1))
        throw new Fault("temporarily_unavailable", 503);
    }
    return response;
  } catch (error) {
    if (error instanceof AuthorizationError)
      return error.redirectTo
        ? new Response(null, {
            status: 302,
            headers: { ...safeHeaders, Location: error.redirectTo },
          })
        : json({ error: error.code }, 400);
    if (error instanceof Fault)
      return json({ error: error.code }, error.status);
    return json({ error: "temporarily_unavailable" }, 503);
  }
}

/** Bounded cleanup is safe when disabled too; it never creates credentials. */
export async function cleanupOAuth(env: OAuthEnv) {
  if (!env.LOGIN_DB) return;
  const db = env.LOGIN_DB.withSession("first-primary"),
    now = Date.now();
  await db.batch([
    db
      .prepare(
        "DELETE FROM hub_oauth_consent WHERE handle_hash IN (SELECT handle_hash FROM hub_oauth_consent WHERE expires_at<=? LIMIT 500)",
      )
      .bind(now),
    db
      .prepare(
        "DELETE FROM hub_oauth_grant WHERE id IN (SELECT id FROM hub_oauth_grant WHERE expires_at<=? LIMIT 500)",
      )
      .bind(now),
    db
      .prepare(
        "DELETE FROM hub_oauth_credential WHERE token_hash IN (SELECT token_hash FROM hub_oauth_credential WHERE expires_at<=? LIMIT 500)",
      )
      .bind(now),
    // Ended connections stay listed for a week so the dashboard can show what ended.
    db
      .prepare(
        "DELETE FROM hub_oauth_connection WHERE id IN (SELECT id FROM hub_oauth_connection WHERE expires_at<=? OR revoked_at<=? LIMIT 500)",
      )
      .bind(now - 7 * 86_400_000, now - 7 * 86_400_000),
  ]);
}
