import { PGlite } from "@electric-sql/pglite";
import { describe, expect, it, vi } from "vitest";
import { createApplication } from "../src/application.js";
import { migrateRealDatabase } from "../src/real-market/db/migrations.js";
import { EastmoneyProvider } from "../src/real-market/EastmoneyProvider.js";
import { RealMarketRepository } from "../src/real-market/RealMarketRepository.js";
import type { ProviderPage } from "../src/real-market/types.js";
import { createTestHarness } from "./helpers.js";

// Recorded from public Eastmoney list data; CCB H1 2026 p76 verifies scope:
// 12.49 × 261,600,381,459 ordinary shares ≈ f20, and
// 12.49 × 9,593,657,606 unrestricted A shares ≈ f21. Neither is money in cents.
const CCB = {
  f12: "601939", f13: 1, f14: "CCB", f2: 12.49, f18: 12.45, f17: 12.46,
  f15: 12.50, f16: 12.41, f5: 10_000, f6: 10_000_000,
  f20: 3_267_388_764_423, f21: 119_824_783_499, f124: 1796371914,
};
const at = (delta = 0) => new Date((CCB.f124 + 60 + delta) * 1_000);
async function page(market: "CN" | "HK" | "US" | "UK", row: Record<string, unknown>, receivedAt = at()): Promise<ProviderPage> {
  const provider = new EastmoneyProvider({
    pageSize: 100,
    requestTimeoutMs: 500,
    clock: () => receivedAt,
    fetchImplementation: vi.fn(async () => new Response(JSON.stringify({
      rc: 0, data: { total: 1, diff: [row] },
    }))),
  });
  return await provider.fetchPage(market, 1);
}

describe("Eastmoney market cap scope and detail API", () => {
  it("decodes verified A-share units and independent observations without coupling them to a valid price", async () => {
    const observation = (await page("CN", { ...CCB, f2: "-" })).items[0]!;
    expect(observation.quote).toBeNull();
    expect(observation.marketCap).toEqual({
      total: {
        amount: CCB.f20, currency: "CNY", provider: "EASTMONEY",
        sourceUpdatedAt: new Date(CCB.f124 * 1000).toISOString(), observedAt: at().toISOString(),
      },
      circulating: {
        amount: CCB.f21, currency: "CNY", provider: "EASTMONEY",
        sourceUpdatedAt: new Date(CCB.f124 * 1000).toISOString(), observedAt: at().toISOString(),
      },
    });
    const partial = (await page("CN", { ...CCB, f20: "--", f124: "-" })).items[0]!;
    expect(partial.marketCap).toEqual({
      circulating: { amount: CCB.f21, currency: "CNY", provider: "EASTMONEY", observedAt: at().toISOString() },
    });
    expect((await page("CN", { ...CCB, f20: false, f21: "0" })).items[0]!.marketCap).toBeUndefined();
    expect((await page("CN", { ...CCB, f20: 55, f21: 60 })).items[0]!.marketCap?.circulating).toBeUndefined();
    expect((await page("CN", { ...CCB, f12: "900901" })).items[0]!.marketCap).toBeUndefined();
    expect((await page("CN", { ...CCB, f12: "689009" })).items[0]!.marketCap).toBeUndefined();
    for (const other of [
      ["HK", "00700", 116], ["US", "DELL", 105], ["UK", "SHEL", 155],
    ] as const) {
      expect((await page(other[0], { ...CCB, f12: other[1], f13: other[2] })).items[0]!.marketCap).toBeUndefined();
    }
  });

  it("keeps per-field provenance across fresh quotes, stale primary data and repository restart", async () => {
    const client = new PGlite();
    let app: Awaited<ReturnType<typeof createApplication>>["app"] | undefined;
    try {
      await migrateRealDatabase(client);
      await migrateRealDatabase(client);
      const repo = await RealMarketRepository.create(client);
      const first = await page("CN", CCB);
      const id = first.items[0]!.instrument.id;
      await repo.upsertProviderPage(first, null);
      const original = await repo.getMarketCap(id);
      const after = await page("CN", { ...CCB, f20: CCB.f20 + 1_000, f21: "-", f124: CCB.f124 + 60 }, at(70));
      await repo.upsertProviderPage(after, null);
      const next = await repo.getMarketCap(id);
      expect(original?.total?.amount).toBe(CCB.f20);
      expect(next?.total?.amount).toBe(CCB.f20 + 1_000);
      expect(next?.circulating).toEqual(original?.circulating);
      expect(next?.total?.sourceUpdatedAt).not.toBe(next?.circulating?.sourceUpdatedAt);
      const quoteOnly = await page("CN", { ...CCB, f20: "-", f21: "-", f124: CCB.f124 + 100 }, at(100));
      quoteOnly.items[0]!.quote!.dataProvider = "TENCENT";
      // A price-only writer must not touch cap even if metadata was copied.
      quoteOnly.items[0]!.marketCap = first.items[0]!.marketCap;
      await repo.upsertProviderPage(quoteOnly, null, new Set(), true);
      expect(repo.getQuote(id)?.dataProvider).toBe("TENCENT");
      expect(await repo.getMarketCap(id)).toEqual(next);
      await repo.upsertProviderPage(await page("CN", { ...CCB, f20: 1, f21: 1, f124: CCB.f124 - 20 }, at(170)), null);
      await repo.upsertProviderPage(await page("CN", { ...CCB, f20: 2, f21: 2, f124: "-" }, at(200)), null);
      const reloaded = await RealMarketRepository.create(client);
      expect(await reloaded.getMarketCap(id)).toEqual(next);

      const virtual = await createTestHarness({ registerAccount: false });
      ({ app } = await createApplication({
        repository: virtual.repository, realRepository: reloaded, realSyncEnabled: false, aiEnabled: false,
        clock: () => at(210),
      }));
      const detail = await app.inject({ method: "GET", url: `/api/instruments/${id}?mode=REAL` });
      expect(detail.statusCode).toBe(200);
      expect(detail.json().data.instrument.marketCap).toEqual(next);

      const list = await app.inject({ method: "GET", url: "/api/instruments?mode=REAL" });
      expect(list.statusCode).toBe(200);
      expect(list.json().data.items).toContainEqual(expect.objectContaining({ id }));
      expect(list.json().data.items[0].marketCap).toBeUndefined();

      const v = await app.inject({ method: "GET", url: "/api/instruments/cn-600519?mode=VIRTUAL" });
      expect(v.statusCode).toBe(200);
      expect(v.json().data.instrument.marketCap).toBeUndefined();
    } finally {
      await app?.close();
      await client.close();
    }
  }, 30_000);
});
