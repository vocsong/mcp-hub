import { WorkerEntrypoint } from "cloudflare:workers";
import { returnCookie } from "../login/worker";
import { escapeHtml, signInRequiredHtml } from "../oauth-ui";
import { boundedBody } from "../security";
import { Fault } from "../types";
import { focusPage } from "../ui/shell";
import {
  AUTHORIZE_PATH,
  CONNECTIONS_PATH,
  DISCOVERY_SCOPE,
  GRANT_ID,
  ISSUER_METADATA_PATH,
  ORIGIN,
  RESOURCE,
  TOKEN_PATH,
  registeredClients,
  type RegisteredClient,
} from "./config";
import {
  fromReply,
  protocolMetadata,
  unwrapCredential,
  type OAuthInput,
} from "./coordinator";
import { bindingIsCurrent, browserIdentity } from "./directory";
import { DiscoveryAuthorization } from "./object";
import { createProtocol } from "./protocol";

export { DiscoveryAuthorization };
interface Env {
  VOCS_CODE_OAUTH_ENABLED?: string;
  VOCS_CODE_CLIENTS?: string;
  VOCS_CODE_CONSENT_SECRET?: string;
  VOCS_CODE_OAUTH_STATE?: DurableObjectNamespace<DiscoveryAuthorization>;
  LOGIN_DB?: D1Database;
}
const headers = {
  "Cache-Control": "no-store",
  Pragma: "no-cache",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
};
const csp =
  "default-src 'none'; style-src 'self'; font-src 'self'; img-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'";
const encoder = new TextEncoder();
const MAX_URL_BYTES = 2048;
const MAX_FORM_BYTES = 16 * 1024;
const json = (error: string, status: number, allow?: string) =>
  Response.json(
    { error },
    { status, headers: { ...headers, ...(allow ? { Allow: allow } : {}) } },
  );
const html = (
  body: string,
  status: number,
  extra: Record<string, string> = {},
) =>
  new Response(body, {
    status,
    headers: {
      ...headers,
      "Content-Type": "text/html; charset=utf-8",
      "Content-Security-Policy": csp,
      "Referrer-Policy": "same-origin",
      ...extra,
    },
  });
function secure(response: Response): Response {
  const out = new Response(response.body, response);
  for (const [name, value] of Object.entries(headers))
    if (!out.headers.has(name)) out.headers.set(name, value);
  out.headers.set("Cache-Control", "no-store");
  return out;
}
function exactFields(
  form: URLSearchParams,
  expected: readonly string[],
): boolean {
  return (
    expected.every(
      (name) => form.getAll(name).length === 1 && !!form.get(name),
    ) && [...form].length === expected.length
  );
}
function formInput(request: Request, body?: string): OAuthInput {
  const selected = new Headers();
  const type = request.headers.get("Content-Type"),
    origin = request.headers.get("Origin");
  if (type) selected.set("Content-Type", type);
  if (origin) selected.set("Origin", origin);
  if (
    new URL(request.url).pathname === AUTHORIZE_PATH &&
    request.method === "POST"
  ) {
    // Only the pinned provider's per-transaction cookie crosses into SQLite authority;
    // the product session credential is checked in this Worker and never forwarded.
    const cookies = (request.headers.get("Cookie") ?? "")
      .split(";")
      .map((part) => part.trim())
      .filter((part) => /^__Host-oauth-consent-[0-9a-f]{16}=/.test(part))
      .join("; ");
    if (cookies) selected.set("Cookie", cookies);
  }
  return {
    url: request.url,
    method: request.method,
    headers: [...selected],
    ...(body !== undefined ? { body } : {}),
  };
}
function tokenForm(form: URLSearchParams, client: RegisteredClient): boolean {
  const grant = form.get("grant_type");
  if (!grant)
    return (
      [null, "access_token", "refresh_token"].includes(
        form.get("token_type_hint"),
      ) &&
      exactFields(form, [
        "client_id",
        "token",
        ...(form.has("token_type_hint") ? ["token_type_hint"] : []),
      ])
    );
  if (
    form.get("resource") !== RESOURCE ||
    (form.has("scope") && form.get("scope") !== DISCOVERY_SCOPE)
  )
    return false;
  const common = [
    "client_id",
    "grant_type",
    "resource",
    ...(form.has("scope") ? ["scope"] : []),
  ];
  if (grant === "refresh_token")
    return exactFields(form, [...common, "refresh_token"]);
  return (
    grant === "authorization_code" &&
    form.get("redirect_uri") === client.redirectUri &&
    /^[A-Za-z0-9._~-]{43,128}$/.test(form.get("code_verifier") ?? "") &&
    exactFields(form, [...common, "code", "redirect_uri", "code_verifier"])
  );
}

/** Not publicly routed. Only the staging Hub binds this named entrypoint. Do not add a shared
 * OpenRouter authorizer or a direct default-fetch fallback. */
export class VocsCodeAuthorization extends WorkerEntrypoint<Env> {
  #ready() {
    const db = this.env.LOGIN_DB,
      state = this.env.VOCS_CODE_OAUTH_STATE,
      secret = this.env.VOCS_CODE_CONSENT_SECRET;
    const clients = registeredClients(this.env.VOCS_CODE_CLIENTS);
    return this.env.VOCS_CODE_OAUTH_ENABLED === "true" &&
      db &&
      state &&
      secret &&
      encoder.encode(secret).length >= 32 &&
      clients
      ? { db, state, secret, clients }
      : null;
  }

  async authorize(token: string, resource: string) {
    const ready = this.#ready();
    if (!ready) throw new Error("Vocs Code OAuth unavailable");
    if (typeof token !== "string" || resource !== RESOURCE) return null;
    const credential = unwrapCredential(token);
    const client = ready.clients.find(({ id }) => id === credential?.clientId);
    if (!client) return null;
    const validated = await ready.state
      .getByName(client.id)
      .validate(client, resource, token);
    if (!validated) return null;
    return {
      resource,
      accountId: validated.props.accountId,
      controllerId: validated.props.controllerId,
      scopes: [DISCOVERY_SCOPE],
      validUntil: validated.expiresAt * 1000,
    };
  }

  async oauth(request: Request): Promise<Response> {
    const url = new URL(request.url),
      path = url.pathname;
    if (
      url.origin !== ORIGIN ||
      ![
        ISSUER_METADATA_PATH,
        AUTHORIZE_PATH,
        TOKEN_PATH,
        CONNECTIONS_PATH,
      ].includes(path) ||
      this.env.VOCS_CODE_OAUTH_ENABLED !== "true"
    )
      return json("not_found", 404);
    const ready = this.#ready();
    if (!ready) return json("temporarily_unavailable", 503);
    try {
      if (encoder.encode(request.url).byteLength > MAX_URL_BYTES)
        return json("invalid_request", 414);
      const allows =
        path === ISSUER_METADATA_PATH
          ? "GET"
          : path === TOKEN_PATH
            ? "POST"
            : "GET, POST";
      if (!allows.split(", ").includes(request.method))
        return json("method_not_allowed", 405, allows);
      const consentGet = path === AUTHORIZE_PATH && request.method === "GET";
      if (!consentGet && url.href !== ORIGIN + path)
        return json("invalid_request", 400);
      const origin = request.headers.get("Origin");
      const browserPost = request.method === "POST" && path !== TOKEN_PATH;
      // A client may launch consent as a cross-site top-level GET. It cannot approve it.
      if (
        (browserPost
          ? origin !== ORIGIN
          : origin !== null && origin !== ORIGIN) ||
        (!consentGet && request.headers.get("Sec-Fetch-Site") === "cross-site")
      )
        return json("invalid_origin", 403);
      if (
        request.headers.has("Authorization") ||
        request.headers.has("Cf-Access-Jwt-Assertion") ||
        request.headers.has("Upgrade")
      )
        return json("invalid_request", 400);
      if (path === ISSUER_METADATA_PATH) {
        const metadata = await protocolMetadata(
          request,
          createProtocol(ready.db),
          ready.secret,
        );
        if (!metadata.ok) return secure(metadata);
        return secure(
          Response.json(
            {
              ...(await metadata.json<Record<string, unknown>>()),
              token_endpoint_auth_methods_supported: ["none"],
              revocation_endpoint_auth_methods_supported: ["none"],
            },
            { headers: metadata.headers },
          ),
        );
      }
      let body: string | undefined;
      if (request.method === "POST") {
        const contentType = request.headers.get("Content-Type");
        const media = contentType?.split(";", 1)[0].trim().toLowerCase();
        if (
          (path === TOKEN_PATH && request.headers.has("Cookie")) ||
          request.headers.has("Content-Encoding") ||
          contentType?.includes(",") ||
          media !== "application/x-www-form-urlencoded"
        )
          return json("invalid_request", 415);
        const bytes = await boundedBody(request, MAX_FORM_BYTES, 5000);
        try {
          body = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
        } catch {
          return json("invalid_request", 400);
        }
      }
      const form = new URLSearchParams(body),
        params = consentGet ? url.searchParams : form;
      const chosen = ready.clients.find(
        ({ id }) => id === params.get("client_id"),
      );
      if (path === TOKEN_PATH) {
        if (!chosen) return json("invalid_client", 401);
        if (!tokenForm(form, chosen))
          return json(
            form.get("resource") !== RESOURCE && form.has("grant_type")
              ? "invalid_target"
              : "invalid_request",
            400,
          );
        return secure(
          fromReply(
            await ready.state
              .getByName(chosen.id)
              .token(chosen, formInput(request, body)),
          ),
        );
      }
      if (
        path === AUTHORIZE_PATH &&
        (!chosen ||
          params.getAll("client_id").length !== 1 ||
          (consentGet
            ? params.get("redirect_uri") !== chosen.redirectUri
            : !exactFields(form, ["client_id", "handle", "proof", "decision"])))
      )
        return json("invalid_request", 400);
      const identity = await browserIdentity(request, ready.db);
      if (identity === false) return json("access_denied", 403);
      if (!identity) {
        const resume = consentGet
          ? returnCookie(path + url.search, "staging")
          : null;
        return html(
          signInRequiredHtml(),
          401,
          resume ? { "Set-Cookie": resume } : {},
        );
      }
      if (!(await bindingIsCurrent(ready.db, identity, identity)))
        return json("access_denied", 403);
      if (path === AUTHORIZE_PATH && chosen)
        return secure(
          fromReply(
            await ready.state
              .getByName(chosen.id)
              .consent(chosen, formInput(request, body), identity),
          ),
        );
      if (path !== CONNECTIONS_PATH) return json("not_found", 404);
      if (request.method === "POST") {
        const grant = form.get("grant_id") ?? "";
        if (
          !chosen ||
          !GRANT_ID.test(grant) ||
          !exactFields(form, ["client_id", "grant_id"])
        )
          return json("invalid_request", 400);
        if (
          !(await ready.state
            .getByName(chosen.id)
            .disconnect(chosen, identity, grant))
        )
          return json("not_found", 404);
        return new Response(null, {
          status: 303,
          headers: { ...headers, Location: CONNECTIONS_PATH },
        });
      }
      const grants = await Promise.all(
        ready.clients.map(async (client) => ({
          client,
          grants: await ready.state
            .getByName(client.id)
            .connections(client, identity),
        })),
      );
      if (!(await bindingIsCurrent(ready.db, identity, identity)))
        return json("access_denied", 403);
      const rows = grants.flatMap(({ client, grants }) =>
        grants.map(
          (grant) =>
            `<li>${escapeHtml(client.name)} · expires ${escapeHtml(new Date(grant.expiresAt * 1000).toISOString())}<form method="post" action="${CONNECTIONS_PATH}"><input type="hidden" name="client_id" value="${escapeHtml(client.id)}"><input type="hidden" name="grant_id" value="${escapeHtml(grant.id)}"><button class="v-btn v-btn-secondary">Disconnect</button></form></li>`,
        ),
      );
      return html(
        focusPage({
          title: "Vocs Code staging connections",
          card: `<h1>Vocs Code staging connections</h1><p>Disconnecting stops new discovery requests for that client.</p>${rows.length ? `<ul>${rows.join("")}</ul>` : "<p>No connections.</p>"}`,
        }),
        200,
      );
    } catch (error) {
      return error instanceof Fault
        ? json(error.code, error.status)
        : json("temporarily_unavailable", 503);
    }
  }
}

// Even a default service binding has no OAuth or token-introspection surface.
export default {
  fetch: () => json("not_found", 404),
} satisfies ExportedHandler<Env>;
