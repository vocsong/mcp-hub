import { boundedBody } from "./security";
import {
  Fault,
  MAX_INPUT_BYTES,
  MODEL,
  RESERVATION,
  type Env,
  type Speech,
} from "./types";
export const PRICE_URL = `https://openrouter.ai/api/v1/models/${MODEL}/endpoints`;
/** Live price gate: every endpoint OpenRouter lists for the model must charge nothing for
 * output and no more than the per-request reservation for the largest admitted input
 * (input bytes bound characters and tokens alike). Anything unreadable fails closed. */
export async function verifyLivePrice(): Promise<void> {
  let worst = Infinity;
  try {
    const response = await fetch(PRICE_URL, {
      redirect: "manual",
      signal: AbortSignal.timeout(5000),
      headers: { Accept: "application/json" },
    });
    if (response.ok) {
      const body = JSON.parse(
        new TextDecoder().decode(
          await boundedBody(
            new Request("https://internal.invalid", {
              method: "POST",
              body: response.body,
              duplex: "half",
            } as RequestInit),
            262_144,
          ),
        ),
      ) as { data?: { id?: unknown; endpoints?: unknown } };
      const endpoints = body.data?.endpoints;
      if (body.data?.id === MODEL && Array.isArray(endpoints) && endpoints.length)
        worst = Math.max(
          ...endpoints.map((e: { pricing?: Record<string, unknown> }) => {
            const p = e?.pricing ?? {};
            const unit = (k: string) =>
              p[k] === undefined ? 0 : Number(p[k] as string);
            const prompt = unit("prompt"),
              request = unit("request"),
              completion = unit("completion");
            if (![prompt, request, completion].every(Number.isFinite) || prompt < 0 || request < 0)
              return Infinity;
            return completion === 0 ? prompt * MAX_INPUT_BYTES + request : Infinity;
          }),
        );
    } else await response.body?.cancel();
  } catch {
    worst = Infinity;
  }
  if (!(worst <= RESERVATION / 1e6)) throw new Fault("price_review_required", 503);
}
export async function synthesize(
  input: Speech,
  key: string | undefined,
  env: Env,
): Promise<{ bytes: Uint8Array; contentType: string }> {
  if (env.LIVE_PROVIDER !== "enabled") {
    // One second of a soft 440 Hz tone: clearly a transport demo, not synthesized speech.
    const rate = 8000,
      data = new Uint8Array(44 + rate * 2),
      v = new DataView(data.buffer);
    const str = (s: string, o: number) =>
      [...s].forEach((c, i) => v.setUint8(o + i, c.charCodeAt(0)));
    str("RIFF", 0);
    v.setUint32(4, data.length - 8, true);
    str("WAVEfmt ", 8);
    v.setUint32(16, 16, true);
    v.setUint16(20, 1, true);
    v.setUint16(22, 1, true);
    v.setUint32(24, rate, true);
    v.setUint32(28, rate * 2, true);
    v.setUint16(32, 2, true);
    v.setUint16(34, 16, true);
    str("data", 36);
    v.setUint32(40, rate * 2, true);
    for (let i = 0; i < rate; i++)
      v.setInt16(
        44 + i * 2,
        Math.sin((i * 2 * Math.PI * 440) / rate) * 1800,
        true,
      );
    return { bytes: data, contentType: "audio/wav" };
  }
  // The caller (Tenant.speech) has passed verifyLivePrice before reserving.
  if (env.APP_MODE !== "production" || !key)
    throw new Fault("live_provider_disabled", 503);
  const response = await fetch("https://openrouter.ai/api/v1/audio/speech", {
    method: "POST",
    // Workers supports manual but not error. Never forward the key on a redirect;
    // every non-2xx response, including 3xx, is rejected below without a retry.
    redirect: "manual",
    signal: AbortSignal.timeout(25000),
    headers: {
      Authorization: `Bearer ${key}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      model: MODEL,
      input: input.text,
      voice: input.voice,
      response_format: "mp3",
      provider: { zdr: true, data_collection: "deny" },
    }),
  });
  if (!response.ok) {
    await response.body?.cancel();
    throw new Fault("provider_outcome_uncertain", 502);
  }
  const type = response.headers.get("Content-Type")?.split(";")[0];
  if (type !== "audio/mpeg" && type !== "audio/mp3") {
    await response.body?.cancel();
    throw new Fault("unexpected_provider_response", 502);
  }
  const bytes = await boundedBody(
    new Request("https://internal.invalid", {
      method: "POST",
      body: response.body,
      duplex: "half",
    } as RequestInit),
    8 * 1024 * 1024,
  );
  if (!bytes.length) throw new Fault("empty_provider_response", 502);
  return { bytes, contentType: "audio/mpeg" };
}
