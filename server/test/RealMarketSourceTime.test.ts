import { PGlite } from "@electric-sql/pglite";
import { describe, expect, it } from "vitest";
import { EastmoneyProvider } from "../src/real-market/EastmoneyProvider.js";
import { parseTencentQuote } from "../src/real-market/SupplementalMarketProvider.js";
import { RealMarketRepository } from "../src/real-market/RealMarketRepository.js";
import { migrateRealDatabase } from "../src/real-market/db/migrations.js";
import type { ProviderPage } from "../src/real-market/types.js";

const receivedAt = new Date("2026-12-04T02:00:00.000Z");
const sourceTime = "2026-12-04T01:59:20.000Z";
const sourceSeconds = Date.parse(sourceTime) / 1_000;

function fixturePage(timestamp: unknown): Promise<ProviderPage> {
  const provider = new EastmoneyProvider({
    pageSize: 2, requestTimeoutMs: 500, clock: () => receivedAt,
    fetchImplementation: async () => Response.json({ rc: 0, data: { total: 1, diff: [{
      f2: 31, f3: 0, f4: 0, f5: 100, f6: 3100, f12: "600900", f13: 1,
      f14: "Fixture", f15: 32, f16: 30, f17: 31, f18: 31, f100: "Fixture", f124: timestamp,
    }] } }),
  });
  return provider.fetchPage("CN", 1);
}

describe("quote source time provenance", () => {
  it.each([undefined, 0, "-", 1.8e20, sourceSeconds + 120])(
    "keeps the receipt time distinct when source timestamp %s cannot be trusted",
    async value => {
      const quote = (await fixturePage(value)).items[0]!.quote;
      expect(quote).toMatchObject({
        updatedAt: receivedAt.toISOString(), sourceTimestampKnown: false, receivedAt: receivedAt.toISOString(),
      });
    },
  );

  it("preserves a valid provider epoch time separately from receipt", async () => {
    const quote = (await fixturePage(sourceSeconds)).items[0]!.quote;
    expect(quote).toMatchObject({ updatedAt: sourceTime, sourceTimestampKnown: true, receivedAt: receivedAt.toISOString() });
  });

  it("requires valid calendar and wall-clock values from the Tencent/Sina fallback parser", async () => {
    const instrument = (await fixturePage(sourceSeconds)).items[0]!.instrument;
    const row = Array.from({ length: 38 }, () => "");
    Object.assign(row, { 2: "600900", 3: "31", 4: "31", 5: "31", 6: "100", 33: "32", 34: "30", 37: "1" });
    for (const stamp of ["20261204095920", "2026-12-04 09:59:20"]) {
      row[30] = stamp;
      expect(parseTencentQuote(instrument, row, receivedAt)).toMatchObject({ updatedAt: sourceTime, sourceTimestampKnown: true });
    }
    // Nov 34 is Dec 4 if silently normalized; 10:00:01 is in the future.
    for (const stamp of ["20261134095920", "20261204096000", "prefix20261204095920", "20261204100001"]) {
      row[30] = stamp;
      expect(parseTencentQuote(instrument, row, receivedAt)).toBeNull();
    }
  });

  it("writes an untimed price without candles, permits verified replacement, and survives reload", async () => {
    const db = new PGlite();
    try {
      await migrateRealDatabase(db);
      const repository = await RealMarketRepository.create(db);
      const untimed = await fixturePage(undefined);
      const id = untimed.items[0]!.instrument.id;
      const hot = new Set([id]);
      await repository.upsertProviderPage(untimed, null, hot);
      expect(repository.getQuote(id)?.sourceTimestampKnown).toBe(false);
      expect(await repository.listCandles(id, "DAY", 10)).toEqual([]);
      expect(await repository.listCandles(id, "MINUTE", 10)).toEqual([]);

      const verified = await fixturePage(sourceSeconds);
      await repository.upsertProviderPage(verified, null, hot, true);
      expect(repository.getQuote(id)).toMatchObject({ sourceTimestampKnown: true, updatedAt: sourceTime });
      expect(await repository.listCandles(id, "DAY", 10)).toHaveLength(1);
      expect(await repository.listCandles(id, "MINUTE", 10)).toHaveLength(1);

      const now = "2026-12-04T02:03:00.000Z";
      const newerReceipt = { ...untimed, receivedAt: now, items: untimed.items.map(row => ({
        ...row, quote: { ...row.quote!, updatedAt: now, receivedAt: now, currentPrice: 32 },
      })) };
      await repository.upsertProviderPage(newerReceipt, null, hot);
      expect(repository.getQuote(id)).toMatchObject({ sourceTimestampKnown: true, updatedAt: sourceTime, currentPrice: 31 });
      expect(await repository.listCandles(id, "MINUTE", 10)).toHaveLength(1);
      const afterReload = await RealMarketRepository.create(db);
      expect(afterReload.getQuote(id)).toMatchObject({ sourceTimestampKnown: true, updatedAt: sourceTime, currentPrice: 31 });
    } finally {
      await db.close();
    }
  });
});
