import { z } from "zod";
import { boundedBody } from "./security";
import { Fault } from "./types";

const resourcePath = "/vocs-code";
const metadataPath = "/.well-known/oauth-protected-resource" + resourcePath;
const issuerMetadataPath =
  "/.well-known/oauth-authorization-server" + resourcePath;
const discoveryScope = "control:discover";
const maxBody = 256 * 1024;
const authorizationTimeoutMs = 5_000;
const bodyTimeoutMs = 5_000;
const relayDeadlineMs = 30_000;
const safeHeaders = {
  "Cache-Control": "no-store",
  "Content-Security-Policy":
    "default-src 'none'; frame-ancestors 'none'; base-uri 'none'",
  "Referrer-Policy": "no-referrer",
  "X-Content-Type-Options": "nosniff",
};

const proofSchema = z.object({
  resource: z.string(),
  // Keep the IDs in sync with the relay's shared controlPrincipalSchema.
  accountId: z.string().regex(/^(vocs-v1|github:[1-9]\d{0,19})$/),
  controllerId: z.string().uuid(),
  scopes: z.tuple([z.literal(discoveryScope)]),
  validUntil: z.number().int().positive(),
});
export type VocsCodePrincipal = Omit<z.infer<typeof proofSchema>, "resource">;

type Authorization = {
  // Fresh exact-audience and liveness check. Returns null or {resource, ...principal}.
  authorize(token: string, resource: string): Promise<unknown>;
};

export interface VocsCodeEnv {
  VOCS_CODE_DISCOVERY_ENABLED?: string;
  VOCS_CODE_AUTHORIZATION?: Authorization;
  VOCS_CODE_DISCOVERY?: {
    discover(request: Request, principal: VocsCodePrincipal): Promise<Response>;
  };
}

export function isVocsCodePath(path: string): boolean {
  return [resourcePath, metadataPath, issuerMetadataPath].some(
    (base) => path === base || path.startsWith(base + "/"),
  );
}

const error = (code: string, status: number, extra?: Record<string, string>) =>
  Response.json(
    { error: code },
    { status, headers: { ...safeHeaders, ...extra } },
  );

function mediaType(headers: Headers) {
  const type = headers.get("Content-Type");
  if (type && !type.includes(","))
    return type.split(";", 1)[0].trim().toLowerCase();
}

function identityEncoding(headers: Headers): boolean {
  const encoding = headers.get("Content-Encoding");
  return encoding === null || encoding.toLowerCase() === "identity";
}

async function authorize(
  binding: Authorization,
  token: string,
  audience: string,
): Promise<VocsCodePrincipal | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const proof = await Promise.race([
      binding.authorize(token, audience),
      new Promise<never>((_, reject) => {
        timer = setTimeout(reject, authorizationTimeoutMs);
      }),
    ]);
    const checked = proofSchema.safeParse(proof);
    if (!checked.success) return null;
    const { resource, ...principal } = checked.data;
    if (resource !== audience || principal.validUntil <= Date.now())
      return null;
    return principal;
  } catch {
    throw new Fault("discovery_authority_unavailable", 503);
  } finally {
    clearTimeout(timer);
  }
}

/** Staging only, after the entry's origin, profile and explicit enablement checks. */
export async function handleVocsCode(
  request: Request,
  url: URL,
  env: VocsCodeEnv,
): Promise<Response> {
  const auth = env.VOCS_CODE_AUTHORIZATION;
  const relay = env.VOCS_CODE_DISCOVERY;
  if (
    !auth ||
    !relay ||
    typeof auth.authorize !== "function" ||
    typeof relay.discover !== "function"
  )
    return error("discovery_not_configured", 503);
  const { origin, pathname } = url;
  const resource = origin + resourcePath;
  const caller = request.headers.get("Origin");
  if (
    (caller !== null && caller !== origin) ||
    request.headers.get("Sec-Fetch-Site") === "cross-site"
  )
    return error("invalid_origin", 403);
  // No authorization server, login or OAuth endpoint proxy in this checkpoint.
  if (pathname !== metadataPath && pathname !== resourcePath)
    return error("not_found", 404);
  if (url.href !== origin + pathname) return error("invalid_request", 400);
  if (pathname === metadataPath) {
    if (request.method !== "GET")
      return error("method_not_allowed", 405, { Allow: "GET" });
    return Response.json(
      {
        resource,
        authorization_servers: [resource],
        scopes_supported: [discoveryScope],
        bearer_methods_supported: ["header"],
      },
      { headers: safeHeaders },
    );
  }
  if (request.method !== "POST")
    return error("method_not_allowed", 405, { Allow: "POST" });
  const challenge = () =>
    error("authentication_required", 401, {
      "WWW-Authenticate": `Bearer resource_metadata="${origin}${metadataPath}", scope="${discoveryScope}"`,
    });
  const header = request.headers.get("Authorization");
  const token =
    header &&
    header.length <= 4096 &&
    /^Bearer +([A-Za-z0-9._~+/-]+=*)$/i.exec(header)?.[1];
  if (!token) return challenge();
  if (
    !identityEncoding(request.headers) ||
    mediaType(request.headers) !== "application/json"
  )
    return error("unsupported_media_type", 415);

  const initial = await authorize(auth, token, resource);
  if (!initial) return challenge();
  const body = await boundedBody(request, maxBody, bodyTimeoutMs);
  const current = await authorize(auth, token, resource);
  if (
    !current ||
    current.accountId !== initial.accountId ||
    current.controllerId !== initial.controllerId
  )
    return challenge();

  // Do not extend the earlier authorization window, even after a successful recheck.
  const now = Date.now();
  const validUntil = Math.min(
    initial.validUntil,
    current.validUntil,
    now + relayDeadlineMs,
  );
  if (validUntil <= now) return challenge();

  const headers = new Headers({ "Content-Type": "application/json" });
  for (const name of ["Accept", "MCP-Protocol-Version"]) {
    const value = request.headers.get(name);
    if (value !== null) headers.set(name, value);
  }
  try {
    const upstream = await relay.discover(
      new Request(resource, {
        method: "POST",
        headers,
        body,
        redirect: "manual",
      }),
      { ...current, validUntil },
    );
    const { status } = upstream;
    const type = mediaType(upstream.headers);
    const mcpType =
      type === "application/json" ||
      (upstream.ok && type === "text/event-stream");
    if (
      (!upstream.ok && status !== 400 && status !== 429) ||
      upstream.redirected ||
      upstream.webSocket ||
      upstream.headers.has("Upgrade") ||
      upstream.headers.has("Location") ||
      !identityEncoding(upstream.headers) ||
      (upstream.body && !mcpType)
    ) {
      void upstream.body?.cancel().catch(() => {});
      return error("discovery_relay_failed", 502);
    }
    const outgoing = new Headers(safeHeaders);
    if (mcpType) outgoing.set("Content-Type", type);
    const retryAfter = upstream.headers.get("Retry-After");
    if (status === 429 && retryAfter !== null && /^\d{1,6}$/.test(retryAfter))
      outgoing.set("Retry-After", retryAfter);
    return new Response(upstream.body, { status, headers: outgoing });
  } catch {
    return error("discovery_relay_failed", 502);
  }
}
