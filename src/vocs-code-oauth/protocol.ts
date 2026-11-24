import {
  AuthorizationError,
  GrantType,
  OAuthAuthorizationServer,
  OAuthError,
  type AuthRequest,
  type Grant,
  type OAuthHelpers,
  type ValidatedAccessToken,
} from "@cloudflare/workers-oauth-provider";
import { boundedBody } from "../security";
import { Fault } from "../types";
import {
  ACCOUNT_ID,
  AUTHORIZE_PATH,
  BINDING_ID,
  CLIENT_ID,
  DISCOVERY_SCOPE,
  GRANT_ID,
  ORIGIN,
  RESOURCE,
  TOKEN_PATH,
} from "./config";
import { consentPage } from "./consent-page";
import type { ControllerProps, ProtocolEnv } from "./coordinator";
import { bindingIsCurrent, type BrowserIdentity } from "./directory";

const CONSENT_TTL_MS = 10 * 60_000; // Matches the provider's cookie and transaction.
const MAX_OAUTH_BYTES = 16 * 1024;
const ACCESS_TOKEN_TTL = 5 * 60;
const REFRESH_TOKEN_TTL = 30 * 24 * 60 * 60;
const CONSENT_FIELDS = ["client_id", "handle", "proof", "decision"];
const PROOF_PURPOSE = "vocs.mcp-hub.vocs-code.consent.v1";
const SHA256_BASE64URL = /^[A-Za-z0-9_-]{43}$/;
const CONTROLLER_ID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true });
const safeHeaders = { "Cache-Control": "no-store", Pragma: "no-cache" };

interface ConsentProof {
  clientId: string;
  handle: string;
  controllerId: string;
  expiresAt: number;
}
interface GrantOwner {
  userId: string;
  grantId: string;
  clientId: string;
}

function base64url(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}
function decodeBase64url(value: string): Uint8Array<ArrayBuffer> {
  return Uint8Array.from(
    atob(value.replace(/-/g, "+").replace(/_/g, "/")),
    (char) => char.charCodeAt(0),
  );
}
async function userId(
  identity: Pick<BrowserIdentity, "bindingId" | "subject">,
): Promise<string> {
  const value = JSON.stringify([
    "vocs.mcp-hub.vocs-code.user.v1",
    RESOURCE,
    identity.bindingId,
    identity.subject,
  ]);
  return base64url(
    new Uint8Array(
      await crypto.subtle.digest("SHA-256", encoder.encode(value)),
    ),
  );
}

function proofMessage(
  payload: string,
  identity: BrowserIdentity,
): Uint8Array<ArrayBuffer> {
  // The browser sees only the transaction/controller identifiers and expiry, not the session
  // hash or the login subject. The MAC authenticates those fields against today's identity.
  return encoder.encode(
    JSON.stringify([
      PROOF_PURPOSE,
      RESOURCE,
      identity.bindingId,
      identity.subject,
      identity.accountId,
      identity.sessionHash,
      identity.sessionExpiresAt,
      payload,
    ]),
  );
}
function proofKey(secret: string): Promise<CryptoKey> {
  return crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign", "verify"],
  );
}
async function sealProof(
  proof: ConsentProof,
  identity: BrowserIdentity,
  secret: string,
): Promise<string> {
  const payload = base64url(encoder.encode(JSON.stringify(proof)));
  const mac = await crypto.subtle.sign(
    "HMAC",
    await proofKey(secret),
    proofMessage(payload, identity),
  );
  return `${payload}.${base64url(new Uint8Array(mac))}`;
}
async function openProof(
  token: string,
  identity: BrowserIdentity,
  secret: string,
): Promise<ConsentProof | null> {
  if (token.length > 1024 || !/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]{43}$/.test(token))
    return null;
  const [payload, signature] = token.split(".") as [string, string];
  const mac = decodeBase64url(signature);
  if (
    base64url(mac) !== signature ||
    !(await crypto.subtle.verify(
      "HMAC",
      await proofKey(secret),
      mac,
      proofMessage(payload, identity),
    ))
  )
    return null;
  try {
    const proof: Partial<ConsentProof> | null = JSON.parse(
      decoder.decode(decodeBase64url(payload)),
    );
    if (
      !proof ||
      typeof proof.clientId !== "string" ||
      !CLIENT_ID.test(proof.clientId) ||
      typeof proof.handle !== "string" ||
      !SHA256_BASE64URL.test(proof.handle) ||
      typeof proof.controllerId !== "string" ||
      !CONTROLLER_ID.test(proof.controllerId) ||
      typeof proof.expiresAt !== "number" ||
      !Number.isSafeInteger(proof.expiresAt) ||
      proof.expiresAt <= Date.now() ||
      proof.expiresAt > identity.sessionExpiresAt
    )
      return null;
    return {
      clientId: proof.clientId,
      handle: proof.handle,
      controllerId: proof.controllerId,
      expiresAt: proof.expiresAt,
    };
  } catch {
    return null;
  }
}

function hasDiscoveryScope(scope: unknown): boolean {
  return (
    Array.isArray(scope) && scope.length === 1 && scope[0] === DISCOVERY_SCOPE
  );
}
function validProps(value: unknown): value is ControllerProps {
  if (!value || typeof value !== "object" || Object.keys(value).length !== 6)
    return false;
  const p = value as Partial<ControllerProps>;
  return (
    typeof p.bindingId === "string" &&
    BINDING_ID.test(p.bindingId) &&
    typeof p.accountId === "string" &&
    ACCOUNT_ID.test(p.accountId) &&
    typeof p.subject === "string" &&
    /^[A-Za-z0-9_-]{1,128}$/.test(p.subject) &&
    typeof p.sessionHash === "string" &&
    SHA256_BASE64URL.test(p.sessionHash) &&
    typeof p.sessionExpiresAt === "number" &&
    Number.isSafeInteger(p.sessionExpiresAt) &&
    p.sessionExpiresAt > 0 &&
    typeof p.controllerId === "string" &&
    CONTROLLER_ID.test(p.controllerId)
  );
}
function safeError(
  code: string,
  status = 400,
  headers?: HeadersInit,
): Response {
  const outgoing = new Headers(headers);
  for (const [name, value] of Object.entries(safeHeaders))
    outgoing.set(name, value);
  return Response.json({ error: code }, { status, headers: outgoing });
}
async function exactRegisteredRedirect(
  api: OAuthHelpers,
  clientId: string,
  redirectUri: string,
): Promise<boolean> {
  const client = await api.lookupClient(clientId);
  // The provider admits loopback port changes. Here the complete preregistered string is policy.
  return (
    client?.clientId === clientId && client.redirectUris.includes(redirectUri)
  );
}
function isDiscoveryRequest(auth: AuthRequest): boolean {
  return (
    auth.responseType === "code" &&
    CLIENT_ID.test(auth.clientId) &&
    auth.resource === RESOURCE &&
    auth.issuer === RESOURCE &&
    hasDiscoveryScope(auth.scope) &&
    !!auth.state.trim() &&
    auth.codeChallengeMethod === "S256" &&
    typeof auth.codeChallenge === "string" &&
    SHA256_BASE64URL.test(auth.codeChallenge)
  );
}
function grantIsUnexpired(grant: Grant): boolean {
  // Provider timestamps are Unix seconds; Hub browser session expiry is milliseconds.
  return (
    typeof grant.expiresAt === "number" &&
    Number.isSafeInteger(grant.expiresAt) &&
    grant.expiresAt > Date.now() / 1000
  );
}
async function exactGrant(
  env: ProtocolEnv,
  owner: GrantOwner,
  props: ControllerProps,
): Promise<Grant | null> {
  if (
    !GRANT_ID.test(owner.grantId) ||
    !CLIENT_ID.test(owner.clientId) ||
    owner.userId !== (await userId(props))
  )
    return null;
  const grant = await env.OAUTH_KV.get<Grant>(
    `grant:${owner.userId}:${owner.grantId}`,
    "json",
  );
  // 1.2.4 access tokens carry a grant snapshot. Verify the authoritative grant in the
  // same revisioned store as the provider operation, not just that embedded snapshot.
  return grant &&
    grant.id === owner.grantId &&
    grant.userId === owner.userId &&
    grant.clientId === owner.clientId &&
    grant.resource === RESOURCE &&
    hasDiscoveryScope(grant.scope) &&
    grant.metadata?.controllerId === props.controllerId
    ? grant
    : null;
}

export function createProtocol(db: D1Database): {
  server: OAuthAuthorizationServer<ProtocolEnv>;
  consent(
    request: Request,
    env: ProtocolEnv,
    identity: BrowserIdentity,
  ): Promise<Response>;
  validate(
    audience: string,
    rawToken: string,
    env: ProtocolEnv,
  ): Promise<ValidatedAccessToken<ControllerProps> | null>;
  userId: typeof userId;
} {
  async function liveSession(identity: BrowserIdentity): Promise<boolean> {
    return (
      (await bindingIsCurrent(db, identity, identity)) &&
      identity.sessionExpiresAt > Date.now()
    );
  }

  // The provider resolves an omitted resource to its sole configured audience even without
  // defaultResource, and normalizes requested token scopes before the callback. The outer
  // Worker checks the raw token resource/scope and exact code redirect before provider dispatch.
  const server: OAuthAuthorizationServer<ProtocolEnv> =
    new OAuthAuthorizationServer<ProtocolEnv>({
      issuer: RESOURCE,
      resources: [RESOURCE],
      authorizeEndpoint: AUTHORIZE_PATH,
      tokenEndpoint: TOKEN_PATH,
      scopesSupported: [DISCOVERY_SCOPE],
      accessTokenTTL: ACCESS_TOKEN_TTL,
      refreshTokenTTL: REFRESH_TOKEN_TTL,
      clientIdMetadataDocumentEnabled: false,
      allowTokenExchangeGrant: false,
      onError: ({ code, status, headers }) => safeError(code, status, headers),
      async tokenExchangeCallback(exchange) {
        const invalidGrant = () =>
          new OAuthError("invalid_grant", { description: "Grant unavailable" });
        const { props, env, grantType, clientId } = exchange;
        if (
          !validProps(props) ||
          exchange.resource !== RESOURCE ||
          clientId !== exchange.subjectClientId ||
          !hasDiscoveryScope(exchange.scope) ||
          (grantType !== GrantType.AUTHORIZATION_CODE &&
            grantType !== GrantType.REFRESH_TOKEN)
        )
          throw invalidGrant();
        if (!hasDiscoveryScope(exchange.requestedScope)) {
          throw new OAuthError("invalid_scope", {
            description: "Only discovery is supported",
          });
        }
        const grant = await exactGrant(env, exchange, props);
        if (
          !grant?.redirectUri ||
          !(await exactRegisteredRedirect(
            server.getOAuthApi(env),
            clientId,
            grant.redirectUri,
          ))
        ) {
          throw invalidGrant();
        }
        // A code may be redeemed only while the exact consenting session is still live.
        // Issued connections deliberately outlive that session, but not the D1 mapping.
        if (grantType === GrantType.AUTHORIZATION_CODE) {
          if (
            !grant.authCodeWrappedKey ||
            grant.codeChallengeMethod !== "S256" ||
            !SHA256_BASE64URL.test(grant.codeChallenge ?? "") ||
            !(await liveSession(props))
          )
            throw invalidGrant();
        } else if (
          !(await bindingIsCurrent(db, props)) ||
          !grantIsUnexpired(grant)
        ) {
          throw invalidGrant();
        }
      },
    });

  async function consent(
    request: Request,
    env: ProtocolEnv,
    identity: BrowserIdentity,
  ): Promise<Response> {
    const url = new URL(request.url);
    if (url.origin !== ORIGIN || url.pathname !== AUTHORIZE_PATH)
      return safeError("not_found", 404);
    if (request.method !== "GET" && request.method !== "POST")
      return safeError("method_not_allowed", 405, { Allow: "GET, POST" });
    const oauth = server.getOAuthApi(env);
    try {
      if (request.method === "GET") {
        if (encoder.encode(request.url).byteLength > MAX_OAUTH_BYTES)
          return safeError("invalid_request", 414);
        const params = url.searchParams;
        if (
          [...params.keys()].some((key) => params.getAll(key).length !== 1) ||
          !CLIENT_ID.test(params.get("client_id") ?? "")
        ) {
          return safeError("invalid_request");
        }
        if (params.get("resource") !== RESOURCE)
          return safeError("invalid_target");
        if (params.get("scope") !== DISCOVERY_SCOPE)
          return safeError("invalid_scope");
        const auth = await oauth.parseAuthRequest(request);
        if (
          !isDiscoveryRequest(auth) ||
          !(await exactRegisteredRedirect(
            oauth,
            auth.clientId,
            auth.redirectUri,
          ))
        ) {
          return safeError("invalid_request");
        }
        const callbackOrigin = new URL(auth.redirectUri).origin;
        // Reject anything outside the CSP source grammar, not just HTML delimiters.
        if (
          !/^https?:\/\/(?:[a-z0-9.-]+|\[[0-9a-f:]+\])(?::\d+)?$/i.test(
            callbackOrigin,
          )
        )
          return safeError("invalid_request");
        const details = await oauth.describeConsent(auth);
        if (!(await liveSession(identity)))
          return safeError("access_denied", 403);
        const transaction = await oauth.beginConsent(auth);
        const proof: ConsentProof = {
          clientId: auth.clientId,
          handle: transaction.handle,
          controllerId: crypto.randomUUID(),
          expiresAt: Math.min(
            identity.sessionExpiresAt,
            Date.now() + CONSENT_TTL_MS,
          ),
        };
        return consentPage(
          {
            details,
            accountId: identity.accountId,
            controllerId: proof.controllerId,
            handle: proof.handle,
            proof: await sealProof(proof, identity, env.SESSION_SECRET),
          },
          transaction.headers,
          callbackOrigin,
        );
      }

      if (
        request.headers.get("Origin") !== ORIGIN ||
        request.headers.get("Sec-Fetch-Site") === "cross-site"
      ) {
        return safeError("invalid_origin", 403);
      }
      if (
        request.headers
          .get("Content-Type")
          ?.split(";", 1)[0]
          ?.trim()
          .toLowerCase() !== "application/x-www-form-urlencoded"
      ) {
        return safeError("invalid_request", 415);
      }
      const bytes = await boundedBody(request, MAX_OAUTH_BYTES);
      let form: URLSearchParams;
      try {
        form = new URLSearchParams(decoder.decode(bytes));
      } catch {
        return safeError("invalid_request");
      }
      if (
        [...form].length !== CONSENT_FIELDS.length ||
        CONSENT_FIELDS.some(
          (name) => form.getAll(name).length !== 1 || !form.get(name),
        )
      ) {
        return safeError("invalid_request");
      }
      const decision = form.get("decision");
      if (decision !== "approve" && decision !== "deny")
        return safeError("invalid_request");
      const proof = await openProof(
        form.get("proof")!,
        identity,
        env.SESSION_SECRET,
      );
      if (
        !proof ||
        proof.handle !== form.get("handle") ||
        proof.clientId !== form.get("client_id")
      )
        return safeError("invalid_request");

      // The transaction is cookie-bound and consumed in the provider. Post parameters cannot
      // choose the authorization request, identity, controller ID, callback, or scope.
      const transaction =
        decision === "approve"
          ? await oauth.approveConsent(request, proof.handle)
          : await oauth.denyConsent(request, proof.handle);
      const auth = transaction.request;
      if (
        auth.clientId !== proof.clientId ||
        !isDiscoveryRequest(auth) ||
        !(await exactRegisteredRedirect(oauth, auth.clientId, auth.redirectUri))
      )
        return safeError("invalid_request");
      if (!(await liveSession(identity)) || proof.expiresAt <= Date.now())
        return safeError("access_denied", 403);
      if (decision === "approve") {
        const props: ControllerProps = {
          bindingId: identity.bindingId,
          subject: identity.subject,
          accountId: identity.accountId,
          sessionHash: identity.sessionHash,
          sessionExpiresAt: identity.sessionExpiresAt,
          controllerId: proof.controllerId,
        };
        const { redirectTo } = await oauth.completeAuthorization({
          request: auth,
          userId: await userId(identity),
          metadata: { controllerId: props.controllerId },
          props,
          scope: [DISCOVERY_SCOPE],
        });
        transaction.headers.set("Location", redirectTo);
      }
      transaction.headers.set("Pragma", "no-cache");
      transaction.headers.set("Referrer-Policy", "same-origin");
      return new Response(null, { status: 302, headers: transaction.headers });
    } catch (error) {
      // Never redirect a parse/consent error to a callback whose exact registration is unproven.
      if (error instanceof AuthorizationError)
        return safeError("invalid_request");
      if (error instanceof Fault) return safeError(error.code, error.status);
      throw error; // Storage or D1 faults are not definitive denials.
    }
  }

  async function validate(
    audience: string,
    rawToken: string,
    env: ProtocolEnv,
  ): Promise<ValidatedAccessToken<ControllerProps> | null> {
    if (audience !== RESOURCE || rawToken.length > 1024) return null;
    const [tokenUserId, grantId, secret, ...extra] = rawToken.split(":");
    if (
      extra.length ||
      !SHA256_BASE64URL.test(tokenUserId ?? "") ||
      !grantId ||
      !GRANT_ID.test(grantId) ||
      !/^[A-Za-z0-9_-]{32}$/.test(secret ?? "")
    )
      return null;
    const checked = await server.validateToken<ControllerProps>(
      audience,
      rawToken,
      env,
    );
    if (
      !checked ||
      checked.audience !== RESOURCE ||
      checked.userId !== tokenUserId ||
      !validProps(checked.props) ||
      !hasDiscoveryScope(checked.scope)
    )
      return null;
    const grant = await exactGrant(
      env,
      { userId: checked.userId, grantId, clientId: checked.clientId },
      checked.props,
    );
    if (
      !grant?.redirectUri ||
      !(await exactRegisteredRedirect(
        server.getOAuthApi(env),
        checked.clientId,
        grant.redirectUri,
      )) ||
      !(await bindingIsCurrent(db, checked.props)) ||
      !grantIsUnexpired(grant) ||
      checked.expiresAt <= Date.now() / 1000
    )
      return null;
    return checked;
  }

  return { server, consent, validate, userId };
}
