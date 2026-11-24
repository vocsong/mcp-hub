/** Adapted from vocs.io@c26eea5:code/worker/oauth-coordinator.ts. No MCP content. */
import {
  AuthorizationError,
  type ClientInfo,
  type OAuthAuthorizationServer,
  type ValidatedAccessToken,
} from "@cloudflare/workers-oauth-provider";
import {
  AUTHORIZE_PATH,
  CLIENT_ID,
  DISCOVERY_SCOPE,
  GRANT_ID,
  ISSUER_METADATA_PATH,
  ORIGIN,
  RESOURCE,
  TOKEN_PATH,
  type RegisteredClient,
} from "./config";
import type { BrowserIdentity } from "./directory";
import {
  OAuthOverlay,
  OAuthSqlStore,
  OAuthUnavailable,
  OAUTH_LIMITS,
  type OAuthKv,
  type OAuthRecord,
} from "./store";

export interface ControllerProps extends BrowserIdentity {
  controllerId: string;
}
export interface ProtocolEnv {
  OAUTH_KV: OAuthKv;
  SESSION_SECRET: string;
}
export interface OAuthInput {
  url: string;
  method: string;
  headers: [string, string][];
  body?: string;
}
export interface OAuthReply {
  status: number;
  headers: { name: string; value: string }[];
  body: string;
}
export interface OAuthProtocol {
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
  userId(
    identity: Pick<BrowserIdentity, "bindingId" | "subject">,
  ): Promise<string>;
}
type Connection = { id: string; expiresAt: number };
export interface AuthorizationRpc {
  consent(
    client: RegisteredClient,
    input: OAuthInput,
    identity: BrowserIdentity,
  ): Promise<OAuthReply>;
  token(client: RegisteredClient, input: OAuthInput): Promise<OAuthReply>;
  validate(
    client: RegisteredClient,
    audience: string,
    token: string,
  ): Promise<ValidatedAccessToken<ControllerProps> | null>;
  connections(
    client: RegisteredClient,
    identity: BrowserIdentity,
  ): Promise<Connection[]>;
  disconnect(
    client: RegisteredClient,
    identity: BrowserIdentity,
    grantId: string,
  ): Promise<boolean>;
}

type OverlayEnv = ProtocolEnv & { OAUTH_KV: OAuthOverlay };
type GrantOwner = {
  id: string;
  userId: string;
  clientId: string;
  expiresAt?: number;
};
const encoder = new TextEncoder();
const MAX_CREDENTIAL = 1024;
const RAW_CREDENTIAL = /^[A-Za-z0-9_-]+:[A-Za-z0-9_-]+:[A-Za-z0-9_-]+$/;
const CONNECTION_LIMIT = 20;

/** Detached protocol work must fail closed, never write after CAS publication. */
const protocolContext: ExecutionContext = {
  props: {},
  get exports(): never {
    throw new OAuthUnavailable();
  },
  waitUntil() {
    throw new OAuthUnavailable();
  },
  passThroughOnException() {
    throw new OAuthUnavailable();
  },
  mapVirtualHost() {
    throw new OAuthUnavailable();
  },
  get tracing(): never {
    throw new OAuthUnavailable();
  },
  abort() {
    throw new OAuthUnavailable();
  },
};

function base64url(raw: string): string {
  return btoa(raw).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
export function wrapCredential(clientId: string, raw: string): string {
  if (
    !CLIENT_ID.test(clientId) ||
    raw.length > MAX_CREDENTIAL ||
    !RAW_CREDENTIAL.test(raw)
  )
    throw new OAuthUnavailable();
  const wrapped = `vc1.${clientId}.${base64url(raw)}`;
  if (wrapped.length > MAX_CREDENTIAL) throw new OAuthUnavailable();
  return wrapped;
}
export function unwrapCredential(
  value: string,
): { clientId: string; raw: string } | null {
  if (typeof value !== "string" || value.length > MAX_CREDENTIAL) return null;
  const match = /^vc1\.([A-Za-z0-9]{16})\.([A-Za-z0-9_-]+)$/.exec(value);
  if (!match) return null;
  const [, clientId, encoded] = match;
  try {
    const raw = atob(encoded.replace(/-/g, "+").replace(/_/g, "/"));
    if (RAW_CREDENTIAL.test(raw) && wrapCredential(clientId, raw) === value)
      return { clientId, raw };
  } catch {
    /* Not a provider credential. */
  }
  return null;
}

function oauthFailure(code: string, status = 400): Response {
  return Response.json(
    { error: code },
    { status, headers: { "Cache-Control": "no-store" } },
  );
}
export function fromReply(reply: OAuthReply): Response {
  const headers = new Headers();
  for (const header of reply.headers) headers.append(header.name, header.value);
  const empty = [204, 205, 304].includes(reply.status);
  return new Response(empty ? null : reply.body, {
    status: reply.status,
    headers,
  });
}
async function reply(response: Response): Promise<OAuthReply> {
  const body = await response.text();
  if (encoder.encode(body).byteLength > 64 * 1024) throw new OAuthUnavailable();
  const headers = [...response.headers]
    .filter(([name]) => name !== "set-cookie")
    .map(([name, value]) => ({ name, value }));
  for (const cookie of response.headers.getSetCookie())
    headers.push({ name: "set-cookie", value: cookie });
  return { status: response.status, headers, body };
}

class InvalidRequest extends Error {}
class BrowserInactive extends Error {}
function protocolError(error: unknown): Promise<OAuthReply> {
  // Classify inside RPC; the Worker never receives provider errors containing inputs.
  if (error instanceof BrowserInactive)
    return reply(oauthFailure("access_denied", 403));
  if (error instanceof AuthorizationError || error instanceof InvalidRequest)
    return reply(oauthFailure("invalid_request"));
  return reply(oauthFailure("temporarily_unavailable", 503));
}
function request(input: OAuthInput, expectedPath: string): Request {
  if (
    encoder.encode(input.url).byteLength > 16 * 1024 ||
    encoder.encode(input.body ?? "").byteLength > 16 * 1024 ||
    encoder.encode(JSON.stringify(input.headers)).byteLength > 32 * 1024
  )
    throw new InvalidRequest();
  const url = new URL(input.url);
  if (
    url.origin !== ORIGIN ||
    url.pathname !== expectedPath ||
    url.username ||
    url.password ||
    url.href.includes("#") ||
    (input.method === "POST"
      ? url.href !== ORIGIN + expectedPath
      : input.method !== "GET" ||
        expectedPath !== AUTHORIZE_PATH ||
        input.body !== undefined)
  )
    throw new InvalidRequest();
  return new Request(input.url, {
    method: input.method,
    headers: input.headers,
    body: input.body,
  });
}
function pinClient(client: RegisteredClient): OAuthRecord {
  // The caller already parsed the private allowlist. Never obtain client data from an OAuth form.
  if (!CLIENT_ID.test(client.id)) throw new OAuthUnavailable();
  const value = JSON.stringify({
    clientId: client.id,
    clientName: client.name,
    redirectUris: [client.redirectUri],
    tokenEndpointAuthMethod: "none",
    grantTypes: ["authorization_code", "refresh_token"],
    responseTypes: ["code"],
  } satisfies ClientInfo);
  return {
    key: `client:${client.id}`,
    value,
    expiresAt: Number.MAX_SAFE_INTEGER,
  };
}

/** Provider discovery/preflight, with no storage or registration path. */
export async function protocolMetadata(
  request: Request,
  protocol: OAuthProtocol,
  secret: string,
): Promise<Response> {
  const method = request.method;
  if (
    !(
      ["GET", "HEAD", "OPTIONS"].includes(method) &&
      request.url === ORIGIN + ISSUER_METADATA_PATH
    ) &&
    !(method === "OPTIONS" && request.url === ORIGIN + TOKEN_PATH)
  )
    return oauthFailure("invalid_request");
  const staging = new OAuthOverlay(null);
  try {
    const response = await protocol.server.fetch(
      request,
      { OAUTH_KV: staging, SESSION_SECRET: secret },
      protocolContext,
    );
    if (!staging.ready() || staging.changes.size) throw new OAuthUnavailable();
    return response;
  } finally {
    staging.close();
  }
}

function owns(
  grant: GrantOwner | null,
  clientId: string,
  userId: string,
  grantId: string,
): boolean {
  return (
    !!grant &&
    grant.clientId === clientId &&
    grant.userId === userId &&
    grant.id === grantId &&
    (grant.expiresAt === undefined ||
      (Number.isSafeInteger(grant.expiresAt) &&
        grant.expiresAt > Date.now() / 1000))
  );
}

export class AuthorizationCoordinator implements AuthorizationRpc {
  #active = 0;
  constructor(
    private readonly store: OAuthSqlStore,
    private readonly secret: string,
    private readonly protocol: OAuthProtocol,
    private readonly browserIsCurrent: (
      identity: BrowserIdentity,
    ) => Promise<boolean>,
  ) {}

  async consent(
    client: RegisteredClient,
    input: OAuthInput,
    identity: BrowserIdentity,
  ): Promise<OAuthReply> {
    return this.#run(
      client,
      async (env) => {
        const incoming = request(input, AUTHORIZE_PATH);
        const get = incoming.method === "GET";
        const params = get
          ? new URL(incoming.url).searchParams
          : new URLSearchParams(input.body);
        if (
          params.getAll("client_id").length !== 1 ||
          params.get("client_id") !== client.id ||
          (get &&
            (params.getAll("redirect_uri").length !== 1 ||
              params.get("redirect_uri") !== client.redirectUri))
        )
          throw new InvalidRequest();
        // Provider 1.2.4 permits different loopback ports; this registration requires exact matching.
        const response = await this.protocol.consent(incoming, env, identity);
        if (response.status === 302) {
          const location = response.headers.get("Location");
          if (!location) throw new OAuthUnavailable();
          const target = new URL(location),
            pinned = new URL(client.redirectUri);
          if (
            target.origin !== pinned.origin ||
            target.pathname !== pinned.pathname ||
            target.username ||
            target.password ||
            target.href.includes("#")
          )
            throw new OAuthUnavailable();
          if (!get && params.get("decision") === "approve") {
            const code = target.searchParams.get("code");
            if (!code || target.searchParams.getAll("code").length !== 1)
              throw new OAuthUnavailable();
            target.searchParams.set("code", wrapCredential(client.id, code));
            response.headers.set("Location", target.href);
          }
        }
        return reply(response);
      },
      identity,
    ).catch(protocolError);
  }

  async token(
    client: RegisteredClient,
    input: OAuthInput,
  ): Promise<OAuthReply> {
    return this.#run(client, async (env) => {
      const incoming = request(input, TOKEN_PATH);
      const form = new URLSearchParams(input.body);
      if (
        form.getAll("client_id").length !== 1 ||
        form.get("client_id") !== client.id
      )
        return reply(oauthFailure("invalid_client", 401));
      if (
        form.get("grant_type") === "authorization_code" &&
        (form.getAll("redirect_uri").length !== 1 ||
          form.get("redirect_uri") !== client.redirectUri)
      )
        return reply(oauthFailure("invalid_grant"));
      for (const field of ["code", "refresh_token", "token"]) {
        if (!form.has(field)) continue;
        if (form.getAll(field).length !== 1) throw new InvalidRequest();
        const credential = unwrapCredential(form.get(field)!);
        // RFC 7009 still returns success for unowned tokens after provider client authentication.
        form.set(
          field,
          credential?.clientId === client.id ? credential.raw : "invalid",
        );
      }
      const isRefresh = form.get("grant_type") === "refresh_token";
      const isRevoke = !form.get("grant_type") && form.has("token");
      const presented = isRefresh
        ? form.get("refresh_token")
        : isRevoke
          ? form.get("token")
          : null;
      const headers = new Headers(incoming.headers);
      headers.delete("Content-Length");
      let response: Response;
      try {
        response = await this.protocol.server.fetch(
          new Request(incoming, { headers, body: form.toString() }),
          env,
          protocolContext,
        );
      } catch (error) {
        // Once the provider has authenticated the presentation, a D1 callback outage must not
        // stop a known replay from revoking its family. Sticky overlay faults still prevent CAS.
        const revoked = await this.#strictRefresh(
          env,
          client.id,
          presented,
          isRefresh,
        );
        if (!revoked) throw error;
        return reply(revoked);
      }
      response =
        (await this.#strictRefresh(
          env,
          client.id,
          presented,
          isRefresh,
          response,
        )) ?? response;
      if (response.status === 200 && !isRevoke) {
        const tokens: Record<string, unknown> = await response.json();
        if (typeof tokens.access_token !== "string")
          throw new OAuthUnavailable();
        tokens.access_token = wrapCredential(client.id, tokens.access_token);
        if (tokens.refresh_token !== undefined) {
          if (typeof tokens.refresh_token !== "string")
            throw new OAuthUnavailable();
          tokens.refresh_token = wrapCredential(
            client.id,
            tokens.refresh_token,
          );
        }
        const headers = new Headers(response.headers);
        headers.delete("Content-Length");
        response = new Response(JSON.stringify(tokens), {
          status: response.status,
          headers,
        });
      }
      return reply(response);
    }).catch(protocolError);
  }

  async validate(
    client: RegisteredClient,
    audience: string,
    token: string,
  ): Promise<ValidatedAccessToken<ControllerProps> | null> {
    if (audience !== RESOURCE) return null;
    const credential = unwrapCredential(token);
    if (!credential || credential.clientId !== client.id) return null;
    return this.#run(client, async (env) => {
      const valid = await this.protocol.validate(audience, credential.raw, env);
      if (env.OAUTH_KV.changes.size) throw new OAuthUnavailable();
      return valid?.clientId === client.id &&
        valid.audience === RESOURCE &&
        valid.scope.length === 1 &&
        valid.scope[0] === DISCOVERY_SCOPE &&
        Number.isSafeInteger(valid.expiresAt) &&
        valid.expiresAt > Date.now() / 1000
        ? valid
        : null;
    }).catch((error) => {
      if (error instanceof AuthorizationError) return null;
      throw new OAuthUnavailable();
    });
  }

  async connections(
    client: RegisteredClient,
    identity: BrowserIdentity,
  ): Promise<Connection[]> {
    return this.#run(
      client,
      async (env) => {
        const userId = await this.#ownerId(identity);
        const oauth = this.protocol.server.getOAuthApi(env);
        const { items } = await oauth.listUserGrants(userId, {
          limit: CONNECTION_LIMIT,
        });
        const summaries: Connection[] = [];
        for (const grant of items) {
          if (
            grant.userId !== userId ||
            grant.clientId !== client.id ||
            !GRANT_ID.test(grant.id) ||
            grant.resource !== RESOURCE
          )
            continue;
          // A pending code also has a stored expiry even before the provider assigns
          // a refresh-family deadline. Its owner must be able to disconnect it too.
          const stored = env.OAUTH_KV.peek(`grant:${userId}:${grant.id}`);
          if (!stored) continue;
          const expiresAt = Math.min(
            stored.expiresAt,
            grant.expiresAt ?? stored.expiresAt,
          );
          if (Number.isSafeInteger(expiresAt) && expiresAt > Date.now() / 1000)
            summaries.push({ id: grant.id, expiresAt });
        }
        return summaries;
      },
      identity,
    ).catch((error) => {
      if (error instanceof BrowserInactive) return [];
      throw error;
    });
  }

  async disconnect(
    client: RegisteredClient,
    identity: BrowserIdentity,
    grantId: string,
  ): Promise<boolean> {
    if (!GRANT_ID.test(grantId)) return false;
    return this.#run(
      client,
      async (env) => {
        const userId = await this.#ownerId(identity);
        const grant = await env.OAUTH_KV.get<GrantOwner>(
          `grant:${userId}:${grantId}`,
          "json",
        );
        if (!owns(grant, client.id, userId, grantId)) return false;
        await this.protocol.server
          .getOAuthApi(env)
          .revokeGrant(grantId, userId);
        return true;
      },
      identity,
    ).catch((error) => {
      if (error instanceof BrowserInactive) return false;
      throw error;
    });
  }

  async #ownerId(identity: BrowserIdentity): Promise<string> {
    const userId = await this.protocol.userId(identity);
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(userId)) throw new OAuthUnavailable();
    return userId;
  }

  async #strictRefresh(
    env: OverlayEnv,
    clientId: string,
    token: string | null,
    isRefresh: boolean,
    response?: Response,
  ): Promise<Response | null> {
    if (!token || !RAW_CREDENTIAL.test(token)) return null;
    const kv = env.OAUTH_KV;
    const [userId, grantId] = token.split(":");
    const grantKey = `grant:${userId}:${grantId}`;
    // In 1.2.4 the provider only reads this grant after authenticating the client. A peek by
    // this coordinator does not count as a provider observation.
    const observed = kv.observed(grantKey);
    if (!observed || !kv.observed(`client:${clientId}`)) return null;
    const grant: GrantOwner = JSON.parse(observed.value);
    if (!owns(grant, clientId, userId, grantId)) return null;
    const digest = new Uint8Array(
      await crypto.subtle.digest("SHA-256", encoder.encode(token)),
    );
    const usedKey = `used:${grantKey}:${[...digest].map((byte) => byte.toString(16).padStart(2, "0")).join("")}`;
    if (kv.peek(usedKey)) {
      // Includes generations older than the provider's immediate-previous slot. All staged
      // successors (including tokens produced by this replay) are removed in the same commit.
      await this.protocol.server.getOAuthApi(env).revokeGrant(grantId, userId);
      return isRefresh
        ? oauthFailure("invalid_grant")
        : new Response(null, { status: 200 });
    }
    if (isRefresh && response?.status === 200) {
      const updated = await kv.get<GrantOwner>(grantKey, "json");
      // This authority uses an absolute family lifetime; extending it could outlive old markers.
      if (
        typeof grant.expiresAt !== "number" ||
        updated?.expiresAt !== grant.expiresAt
      )
        throw new OAuthUnavailable();
      await kv.put(usedKey, "1", { expiration: grant.expiresAt });
    }
    return null;
  }

  async #run<T>(
    client: RegisteredClient,
    execute: (env: OverlayEnv) => Promise<T>,
    identity?: BrowserIdentity,
  ): Promise<T> {
    if (this.#active >= OAUTH_LIMITS.concurrent) throw new OAuthUnavailable();
    const fixed = pinClient(client);
    this.#active++;
    const deadline = Date.now() + OAUTH_LIMITS.operationMs;
    try {
      for (
        let attempt = 0;
        attempt < OAUTH_LIMITS.attempts && Date.now() <= deadline;
        attempt++
      ) {
        const revision = this.store.revision();
        const pinned = this.store.client();
        if (pinned !== null && pinned !== fixed.value)
          throw new OAuthUnavailable();
        const overlay = new OAuthOverlay(this.store, fixed);
        try {
          let result: T;
          try {
            result = await execute({
              OAUTH_KV: overlay,
              SESSION_SECRET: this.secret,
            });
            // Only browser RPCs carry a session. Code exchange/refresh/access validate the
            // encrypted props via the protocol; no browser session is passed to the token endpoint.
            if (
              identity &&
              (!(await this.browserIsCurrent(identity)) ||
                identity.sessionExpiresAt <= Date.now())
            )
              throw new BrowserInactive();
          } catch (error) {
            if (this.store.revision() !== revision) continue;
            throw error;
          }
          if (Date.now() > deadline) throw new OAuthUnavailable();
          if (this.store.revision() !== revision) continue;
          if (
            overlay.ready() &&
            this.store.commit(revision, overlay.changes, fixed.value)
          )
            return result;
        } finally {
          overlay.close();
        }
      }
      throw new OAuthUnavailable();
    } finally {
      this.#active--;
    }
  }
}
