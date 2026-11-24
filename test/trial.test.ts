import { env, runInDurableObject } from "cloudflare:test";
import { describe, it, expect, vi, afterEach } from "vitest";
import { unseal } from "../src/security";
import { PRICE_URL } from "../src/provider";
import type { Env } from "../src/types";
const bindings = env as Env;
const fakeKey = "sk-or-v1-fixture-not-a-real-secret-00000000000000";
const input = (text = "Private request") => ({
  text,
  voice: "en_paul_neutral" as const,
  requestId: crypto.randomUUID(),
});
const price = (prompt: string, completion = "0", id = "mistralai/voxtral-mini-tts-2603") =>
  Response.json({
    data: { id, endpoints: [{ pricing: { prompt, completion } }] },
  });
/** Production Tenant with its own env. `priced` skips the live price fetch for tests that
 * are not about it; the price gate itself is exercised below with a mocked fetch. */
async function production(live = true, priced = true) {
  const name = crypto.randomUUID(),
    stub = bindings.TENANTS.getByName(name);
  await stub.bindTenant(name);
  await runInDurableObject(stub, async (instance) => {
    // Each DO gets a private env override for this test, without changing Worker bindings.
    Reflect.set(instance, "env", {
      ...bindings,
      APP_MODE: "production",
      LIVE_PROVIDER: live ? "enabled" : "disabled",
    });
    if (priced) Reflect.set(instance, "priceCheckedUntil", Date.now() + 3600000);
  });
  return { name, stub };
}
afterEach(() => vi.restoreAllMocks());
describe("production limits", () => {
  it("requires storage consent and retains only tenant-bound ciphertext", async () => {
    const { name, stub } = await production(false);
    await expect(
      Promise.resolve(stub.connectKey(name, { key: fakeKey, consent: false })),
    ).rejects.toThrow();
    await expect(
      Promise.resolve(stub.connectKey(name, { key: "bad key", consent: true })),
    ).rejects.toThrow();
    await stub.connectKey(name, { key: fakeKey, consent: true });
    const saved = await runInDurableObject(
      stub,
      async (_, state) =>
        state.storage.sql
          .exec<{ value: string }>("SELECT value FROM kv WHERE key='key'")
          .one().value,
    );
    expect(saved).not.toContain(fakeKey);
    const record = JSON.parse(saved);
    expect(await unseal(record.encrypted, name, bindings)).toBe(fakeKey);
    expect(JSON.stringify(await stub.status())).not.toContain("encrypted");
    expect((await stub.status()).keyConsent!.consentedAt).toBeGreaterThan(0);
    await stub.disconnectKey();
    expect((await stub.status()).keyConsent).toBeNull();
    expect((await stub.status()).keyConnected).toBe(false);
  });
  it("never produces a demo success when production live calls are disabled", async () => {
    const { name, stub } = await production(false);
    await stub.connectKey(name, { key: fakeKey, consent: true });
    await expect(Promise.resolve(stub.speech(name, input()))).rejects.toThrow(
      "live_provider_disabled",
    );
    expect((await stub.status()).reservedToday).toBe(0);
  });
  it("applies the account's own limits up to the $10 daily ceiling", async () => {
    const { stub } = await production();
    expect((await stub.status()).policy).toEqual({
      dailyMicros: 1_000_000,
      approvalRequired: true,
      retentionHours: 24,
    });
    const open = { dailyMicros: 10_000_000, approvalRequired: false, retentionHours: 6 };
    expect(await stub.configurePolicy(open)).toEqual(open);
    expect((await stub.status()).policy).toEqual(open);
    for (const policy of [
      { dailyMicros: 10_000_001, approvalRequired: true, retentionHours: 1 },
      { dailyMicros: 100000, approvalRequired: true, retentionHours: 25 },
      { dailyMicros: 100000, approvalRequired: true, retentionHours: 0 },
    ])
      await expect(Promise.resolve(stub.configurePolicy(policy))).rejects.toThrow();
    expect((await stub.status()).policy).toEqual(open);
  });
  it("bounds UTF-8 text at 2,000 bytes and requires a key before preparing", async () => {
    const { name, stub } = await production();
    await expect(Promise.resolve(stub.speech(name, input()))).rejects.toThrow(
      "provider_key_required",
    );
    await stub.connectKey(name, { key: fakeKey, consent: true });
    await expect(
      Promise.resolve(stub.speech(name, input("😀".repeat(501)))),
    ).rejects.toThrow();
    expect((await stub.speech(name, input("😀".repeat(500)))).status).toBe(
      "pending",
    );
  });
  it("replacement and disconnect invalidate unexecuted approvals", async () => {
    const { name, stub } = await production();
    await stub.connectKey(name, { key: fakeKey, consent: true });
    const a = input();
    await stub.speech(name, a);
    await stub.approve(a.requestId, a);
    await stub.connectKey(name, { key: fakeKey + "x", consent: true });
    expect((await stub.speech(name, a)).status).toBe("cancelled");
    const b = input();
    await stub.speech(name, b);
    await stub.approve(b.requestId, b);
    await stub.disconnectKey();
    expect((await stub.speech(name, b)).status).toBe("cancelled");
    expect((await stub.status()).reservedToday).toBe(0);
  });
  it("a failed replacement cancels old approvals without reserving", async () => {
    const { name, stub } = await production();
    await stub.connectKey(name, { key: fakeKey, consent: true });
    const a = input();
    await stub.speech(name, a);
    await stub.approve(a.requestId, a);
    await runInDurableObject(stub, async (instance) => {
      const cfg = Reflect.get(instance, "env");
      const saved = cfg.KEY_ENCRYPTION_KEY;
      cfg.KEY_ENCRYPTION_KEY = undefined;
      await expect(
        instance.connectKey(name, {
          key: fakeKey + "replacement",
          consent: true,
        }),
      ).rejects.toThrow("encryption_not_configured");
      cfg.KEY_ENCRYPTION_KEY = saved;
    });
    expect((await stub.speech(name, a)).status).toBe("cancelled");
    expect((await stub.status()).reservedToday).toBe(0);
    expect((await stub.status()).keyConnected).toBe(true);
  });
  it("disconnect wins against a key encryption already in progress", async () => {
    const { name, stub } = await production();
    await runInDurableObject(stub, async (instance) => {
      const saving = instance.connectKey(name, { key: fakeKey, consent: true });
      await instance.disconnectKey();
      await expect(saving).rejects.toThrow("key_update_cancelled");
    });
    expect((await stub.status()).keyConnected).toBe(false);
  });
  it("keeps the reservation on uncertain outcomes, never retries, and enforces the daily budget", async () => {
    const { name, stub } = await production();
    await stub.connectKey(name, { key: fakeKey, consent: true });
    await stub.configurePolicy({
      dailyMicros: 100000,
      approvalRequired: true,
      retentionHours: 1,
    });
    // Mock inside DO execution context. No network or paid request occurs.
    await runInDurableObject(stub, async (instance) => {
      const outbound = vi
        .spyOn(globalThis, "fetch")
        .mockRejectedValue(new Error("uncertain"));
      const a = input();
      await instance.speech(name, a);
      await instance.approve(a.requestId, a);
      expect((await instance.speech(name, a)).status).toBe("uncertain");
      expect((await instance.speech(name, a)).status).toBe("uncertain");
      const b = input();
      await instance.speech(name, b);
      await instance.approve(b.requestId, b);
      await expect(instance.speech(name, b)).rejects.toThrow(
        "daily_budget_exceeded",
      );
      expect(outbound).toHaveBeenCalledTimes(1);
      outbound.mockRestore();
    });
    expect((await stub.status()).reservedToday).toBe(100000);
  });
  it("admits nothing while the live price is unreadable or could exceed the reservation", async () => {
    const { name, stub } = await production(true, false);
    await stub.connectKey(name, { key: fakeKey, consent: true });
    await runInDurableObject(stub, async (instance) => {
      const urls: string[] = [];
      let quote: () => Response | Promise<Response> = () => {
        throw new Error("offline");
      };
      const outbound = vi
        .spyOn(globalThis, "fetch")
        .mockImplementation(async (url) => {
          urls.push(String(url));
          return String(url) === PRICE_URL
            ? quote()
            : new Response("mock-audio", {
                headers: { "Content-Type": "audio/mpeg" },
              });
        });
      for (const next of [
        () => {
          throw new Error("offline");
        },
        () => new Response("nope", { status: 503 }),
        () => price("0.0001"), // 2,000 bytes × $0.0001 = $0.20 > $0.10
        () => price("0.000016", "0.00001"), // output is charged: unknown units
        () => price("0.000016", "0", "another/model"),
        () => Response.json({ data: { id: "mistralai/voxtral-mini-tts-2603", endpoints: [] } }),
      ]) {
        quote = next;
        await expect(instance.speech(name, input())).rejects.toThrow(
          "price_review_required",
        );
      }
      expect((await instance.status()).jobs).toHaveLength(0);
      expect((await instance.status()).reservedToday).toBe(0);
      // A reviewed-range price admits the request and is reused for the next hour.
      quote = () => price("0.000016");
      const a = input();
      expect((await instance.speech(name, a)).status).toBe("pending");
      await instance.approve(a.requestId, a);
      expect((await instance.speech(name, a)).status).toBe("complete");
      expect(urls.filter((u) => u === PRICE_URL)).toHaveLength(7);
      expect(urls.filter((u) => u !== PRICE_URL)).toEqual([
        "https://openrouter.ai/api/v1/audio/speech",
      ]);
      outbound.mockRestore();
    });
  });
  it("completes a mocked approved request with private audio and no retained text", async () => {
    const { name, stub } = await production();
    await stub.connectKey(name, { key: fakeKey, consent: true });
    await runInDurableObject(stub, async (instance, state) => {
      const outbound = vi.spyOn(globalThis, "fetch").mockResolvedValue(
        new Response("mock-audio", {
          headers: { "Content-Type": "audio/mpeg" },
        }),
      );
      const a = input();
      await instance.speech(name, a);
      await instance.approve(a.requestId, a);
      const done = await instance.speech(name, a);
      expect(done.status).toBe("complete");
      expect(done.expires! - Date.now()).toBeLessThanOrEqual(24 * 3600000);
      const rows = JSON.stringify(
        state.storage.sql.exec("SELECT * FROM kv").toArray(),
      );
      expect(rows).not.toContain(a.text);
      expect(rows).not.toContain(fakeKey);
      expect(outbound).toHaveBeenCalledTimes(1);
      outbound.mockRestore();
    });
  });
  it("without required approval, a prepared request runs at once within the budget", async () => {
    const { name, stub } = await production();
    await stub.connectKey(name, { key: fakeKey, consent: true });
    await stub.configurePolicy({
      dailyMicros: 1_000_000,
      approvalRequired: false,
      retentionHours: 1,
    });
    await runInDurableObject(stub, async (instance) => {
      vi.spyOn(globalThis, "fetch").mockResolvedValue(
        new Response("mock-audio", {
          headers: { "Content-Type": "audio/mpeg" },
        }),
      );
      expect((await instance.speech(name, input())).status).toBe("complete");
    });
    expect((await stub.status()).reservedToday).toBe(100000);
  });
});
