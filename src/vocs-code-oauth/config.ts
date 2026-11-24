import { z } from "zod";
import { STAGING_LOGIN } from "../login/profile";

export const ORIGIN = STAGING_LOGIN.origin;
export const RESOURCE_PATH = "/vocs-code";
export const RESOURCE = ORIGIN + RESOURCE_PATH;
export const ISSUER_METADATA_PATH =
  "/.well-known/oauth-authorization-server" + RESOURCE_PATH;
export const AUTHORIZE_PATH = RESOURCE_PATH + "/oauth/authorize";
export const TOKEN_PATH = RESOURCE_PATH + "/oauth/token";
export const CONNECTIONS_PATH = RESOURCE_PATH + "/connections";
export const DISCOVERY_SCOPE = "control:discover";
export const CLIENT_ID = /^[A-Za-z0-9]{16}$/;
export const ACCOUNT_ID = /^(vocs-v1|github:[1-9]\d{0,19})$/;
export const BINDING_ID = /^[a-f0-9]{32}$/;
export const GRANT_ID = /^[A-Za-z0-9_-]{1,128}$/;

const registeredClient = z.strictObject({
  id: z.string().regex(CLIENT_ID),
  name: z
    .string()
    .trim()
    .min(1)
    .max(80)
    .refine((value) => !/[\x00-\x1f\x7f]/.test(value)),
  redirectUri: z
    .string()
    .min(1)
    .max(1024)
    .refine((value) => {
      try {
        const url = new URL(value);
        if (
          url.href !== value ||
          url.username ||
          url.password ||
          value.includes("#") ||
          url.origin === ORIGIN
        )
          return false;
        return (
          url.protocol === "https:" ||
          (url.protocol === "http:" &&
            !!url.port &&
            ["127.0.0.1", "[::1]"].includes(url.hostname))
        );
      } catch {
        return false;
      }
    }),
});
export type RegisteredClient = z.infer<typeof registeredClient>;
const registry = z.array(registeredClient).min(1).max(8);

/** This is operator provisioning, not a public registration or capability. An absent or
 * malformed registry never adds a test client or enables access. */
export function registeredClients(
  value: string | undefined,
): RegisteredClient[] | null {
  if (!value || value.length > 16 * 1024) return null;
  try {
    const checked = registry.safeParse(JSON.parse(value));
    if (
      !checked.success ||
      new Set(checked.data.map(({ id }) => id)).size !== checked.data.length
    )
      return null;
    return checked.data;
  } catch {
    return null;
  }
}
