import { env } from "cloudflare:test";
import { beforeEach, afterEach, it, expect, vi } from "vitest";
import { generateKeyPair, exportJWK, SignJWT } from "jose";
import { identity, requestDigest } from "../src/security";
import { synthesize, verifyLivePrice, PRICE_URL } from "../src/provider";
import type { Env } from "../src/types";
beforeEach(() => {
  vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
    throw new Error("Unexpected network access");
  });
});
afterEach(() => vi.restoreAllMocks());
const e: Env = {
  ...(env as Env),
  APP_MODE: "production",
  PUBLIC_ORIGIN: "https://mcp.vocs.io",
  AUTH_ISSUER: "https://auth.example.test",
  AUTH_JWKS_URL: "https://auth.example.test/jwks",
  AUTH_AUDIENCE: "vocs-mcp",
  INVITED_SUBJECTS: "alice",
};
it("validates signed identity, issuer, audience, invitation and scopes", async () => {
  const { privateKey, publicKey } = await generateKeyPair("RS256", {
    extractable: true,
  });
  const jwk = {
    ...(await exportJWK(publicKey)),
    kid: "test",
    alg: "RS256",
    use: "sig",
  };
  vi.mocked(fetch).mockImplementation(async (url) => {
    expect(String(url)).toBe("https://auth.example.test/jwks");
    return Response.json({ keys: [jwk] });
  });
  const token = async (aud: string, sub = "alice", iss = e.AUTH_ISSUER!) =>
    new SignJWT({ scope: "speech:write" })
      .setProtectedHeader({ alg: "RS256", kid: "test" })
      .setIssuer(iss)
      .setAudience(aud)
      .setSubject(sub)
      .setIssuedAt()
      .setExpirationTime("5m")
      .sign(privateKey);
  const req = (t: string) =>
    new Request(e.PUBLIC_ORIGIN + "/openrouter", {
      headers: { Authorization: "Bearer " + t },
    });
  const good = await identity(req(await token("vocs-mcp")), e);
  expect(good.scopes).toEqual(["speech:write"]);
  expect(good.dashboard).toBe(false);
  await expect(identity(req(await token("wrong")), e)).rejects.toThrow(
    "invalid_identity",
  );
  await expect(
    identity(req(await token("vocs-mcp", "bob")), e),
  ).rejects.toThrow("invalid_identity");
  await expect(
    identity(req(await token("vocs-mcp", "alice", "https://evil.test")), e),
  ).rejects.toThrow("invalid_identity");
});
it("HMAC fingerprints are tenant-bound and not raw content hashes", async () => {
  expect(await requestDigest("hello", "alice", env as Env)).not.toBe(
    await requestDigest("hello", "bob", env as Env),
  );
});
const quote = (endpoints: unknown, id = "mistralai/voxtral-mini-tts-2603") =>
  Response.json({ data: { id, endpoints } });
it("live price gate reads only the fixed model endpoint list, without redirects", async () => {
  vi.mocked(fetch).mockImplementation(async (url, init) => {
    expect(String(url)).toBe(PRICE_URL);
    expect(init?.redirect).toBe("manual");
    return quote([
      { pricing: { prompt: "0.000016", completion: "0" } },
      { pricing: { prompt: "0.00002", completion: "0", request: "0.001" } },
    ]);
  });
  await expect(verifyLivePrice()).resolves.toBeUndefined();
  expect(fetch).toHaveBeenCalledTimes(1);
});
it.each([
  ["any endpoint over the reservation", quote([{ pricing: { prompt: "0.000016" } }, { pricing: { prompt: "0.00006" } }])],
  ["charged output", quote([{ pricing: { prompt: "0.000016", completion: "0.000001" } }])],
  ["a non-numeric price", quote([{ pricing: { prompt: "free" } }])],
  ["a negative price", quote([{ pricing: { prompt: "-1" } }])],
  ["another model", quote([{ pricing: { prompt: "0.000016" } }], "other/model")],
  ["no endpoints", quote([])],
  ["a redirect", new Response(null, { status: 302, headers: { Location: "https://evil.test" } })],
  ["an error status", new Response("{}", { status: 500 })],
  ["invalid JSON", new Response("not json")],
])("live price gate fails closed on %s", async (_case, answer) => {
  vi.mocked(fetch).mockResolvedValue(answer as Response);
  await expect(verifyLivePrice()).rejects.toThrow("price_review_required");
});
it("live price gate fails closed when OpenRouter is unreachable", async () => {
  await expect(verifyLivePrice()).rejects.toThrow("price_review_required");
});
it("live speech uses only fixed endpoint, model and privacy controls, returning bounded raw audio", async () => {
  vi.mocked(fetch).mockImplementation(async (url, init) => {
    expect(String(url)).toBe("https://openrouter.ai/api/v1/audio/speech");
    expect(init?.redirect).toBe("manual");
    expect(new Request(url, init).redirect).toBe("manual");
    const x = JSON.parse(init?.body as string);
    expect(x.model).toBe("mistralai/voxtral-mini-tts-2603");
    expect(x.provider).toEqual({ zdr: true, data_collection: "deny" });
    return new Response("audio", { headers: { "Content-Type": "audio/mpeg" } });
  });
  const audio = await synthesize(
    { text: "hello", voice: "en_paul_neutral", requestId: crypto.randomUUID() },
    "test-not-secret",
    {
      ...e,
      LIVE_PROVIDER: "enabled",
    },
  );
  expect(new TextDecoder().decode(audio.bytes)).toBe("audio");
  expect(fetch).toHaveBeenCalledTimes(1);
});
it.each([301, 302, 303, 307, 308])(
  "rejects provider HTTP %i without forwarding the key or retrying",
  async (status) => {
    vi.mocked(fetch).mockImplementation(async (input, init) => {
      expect(new Request(input, init).redirect).toBe("manual");
      return new Response(null, {
        status,
        headers: { Location: "https://untrusted.example/speech" },
      });
    });
    await expect(
      synthesize(
        {
          text: "synthetic fixture",
          voice: "en_paul_neutral",
          requestId: crypto.randomUUID(),
        },
        "test-not-secret",
        {
          ...e,
          LIVE_PROVIDER: "enabled",
        },
      ),
    ).rejects.toThrow("provider_outcome_uncertain");
    expect(fetch).toHaveBeenCalledTimes(1);
  },
);
