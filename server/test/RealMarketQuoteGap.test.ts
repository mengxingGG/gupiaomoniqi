import { describe, expect, it, vi } from "vitest";
import type { Quote, StockMarket } from "@gupiaomoniqi/shared";
import type { EastmoneyProvider } from "../src/real-market/EastmoneyProvider.js";
import type { RealMarketRepository } from "../src/real-market/RealMarketRepository.js";
import { RealMarketRuntime } from "../src/real-market/RealMarketRuntime.js";
import type { ProviderInstrumentSnapshot, ProviderPage, RealInstrumentRecord, RealQuoteRecord } from "../src/real-market/types.js";

const active = new Date("2026-12-04T02:00:00.000Z"); // 10:00 China
const weekend = new Date("2026-12-05T02:00:00.000Z");
const config = {
  enabled: true, pageSize: 5, concurrency: 2, fullSweepTargetMs: 10_000,
  hotRefreshIntervalMs: 500, hotPagesPerRound: 1, requestTimeoutMs: 1_000,
  quoteMaximumReceiveAgeMs: 120_000, quoteMaximumReceiveAgeOffHoursMs: 1_800_000,
};
const stock = (symbol: string): RealInstrumentRecord => ({
  id: `real-cn-1-${symbol}`, providerSecId: `1.${symbol}`, symbol, name: symbol, market: "CN",
  sourceCurrency: "CNY", quoteCurrency: "CNY", type: "STOCK_REAL", industry: "electricity",
  lotSize: 100, settlementCycle: "T1", exchangeCode: "1", isTradable: true,
  sourcePage: 1, sourceRank: 0, sourceUpdatedAt: active.toISOString(), isActive: true,
});
const a = stock("600900"), b = stock("600901"), c = stock("600902");
function quote(instrument: RealInstrumentRecord, now: Date, ageMs: number, source: "EASTMONEY" | "TENCENT" = "EASTMONEY",
  price = 31): RealQuoteRecord {
  return {
    instrumentId: instrument.id, symbol: instrument.symbol, market: instrument.market, quoteCurrency: instrument.quoteCurrency,
    currentPrice: price, openPrice: price, previousClose: price, highPrice: price, lowPrice: price,
    rawCurrentPrice: price, rawOpenPrice: price, rawPreviousClose: price, rawHighPrice: price, rawLowPrice: price,
    volume: 100, amount: 3100, changeAmount: 0, changePercent: 0,
    updatedAt: new Date(now.getTime() - ageMs).toISOString(), receivedAt: now.toISOString(), dataProvider: source,
  };
}
function harness(options: {
  now?: Date;
  hot?: RealInstrumentRecord[];
  known?: RealInstrumentRecord[];
  fetchChina: () => { items: ProviderInstrumentSnapshot[]; total?: number };
  fetchQuotes: (instruments: RealInstrumentRecord[]) => Promise<RealQuoteRecord[]>;
}) {
  const now = options.now ?? active;
  const stored = new Map<string, RealQuoteRecord>();
  const emitted: Quote[] = [];
  let completedSweeps = 0;
  const write = vi.fn(async (page: ProviderPage, _sweepId: string | null, _hot: ReadonlySet<string>, supplemental?: boolean) => {
    const seen = new Set<string>();
    for (const { quote: candidate } of page.items) {
      if (!candidate || seen.has(candidate.instrumentId)) continue;
      seen.add(candidate.instrumentId);
      const previous = stored.get(candidate.instrumentId);
      if (!previous || (candidate.sourceTimestampKnown === false
        ? previous.sourceTimestampKnown === false && candidate.receivedAt >= previous.receivedAt
        : previous.sourceTimestampKnown === false || candidate.updatedAt >= previous.updatedAt)) {
        stored.set(candidate.instrumentId, candidate);
      }
    }
    // Preserve supplemental flag in the mock signature for assertions.
    void supplemental;
  });
  const marketProvider = {
    fetchPage: vi.fn(async (market: StockMarket, page: number): Promise<ProviderPage> => {
      const incoming = market === "CN" ? options.fetchChina() : { items: [], total: 0 };
      return { market, page, pageSize: config.pageSize, providerTotal: incoming.total ?? incoming.items.length,
        receivedAt: now.toISOString(), durationMs: 1, items: incoming.items };
    }),
  } as unknown as EastmoneyProvider;
  const repository = {
    getPageStates: () => [],
    latestCompletedSweep: async () => null,
    startSweep: async () => undefined,
    upsertProviderPage: write,
    completeSweep: async () => { completedSweeps += 1; },
    recordPageFailure: async () => undefined,
    getSourcePage: () => ({ market: "CN", page: 1 }),
    listHeldInstrumentIds: async () => new Set(),
    listInstrumentsForPage: (market: StockMarket) => market === "CN" ? options.known ?? [] : [],
    getQuote: (id: string) => stored.get(id),
    countByMarket: () => 0,
    instrumentCount: 0,
    quotedInstrumentCount: 0,
  } as unknown as RealMarketRepository;
  const lookup = vi.fn(options.fetchQuotes);
  const runtime = new RealMarketRuntime(repository, marketProvider, config,
    async () => new Map((options.hot ?? []).map(instrument => [instrument.id, 10_000])),
    () => now, undefined,
    { fetchQuotes: lookup, fetchHistory: vi.fn(), fetchOrderBook: vi.fn() },
  );
  runtime.subscribe(quotes => emitted.push(...quotes));
  return { stored, write, lookup, runtime, emitted, sweeps: () => completedSweeps,
    hotWrites: () => write.mock.calls.filter(([page, sweep, , supplemental]) => page.market === "CN" && sweep === null && !supplemental) };
}

describe("hot stock quote source freshness", () => {
  it("repairs only the stale hot symbol, not fresh hot or stale cold, using source time instead of receipt", async () => {
    const h = harness({
      hot: [a, b],
      fetchChina: () => ({ items: [a, b, c].map(instrument => ({
        instrument, quote: quote(instrument, active, instrument === b ? 30_000 : 600_000),
      })) }),
      fetchQuotes: async () => [quote(a, active, 15_000, "TENCENT", 32)],
    });
    await h.runtime.initialize();
    h.runtime.start();
    try {
      await vi.waitFor(() => expect(h.sweeps()).toBeGreaterThan(0));
      expect(h.lookup).not.toHaveBeenCalled();
      await vi.waitFor(() => expect(h.stored.get(a.id)?.currentPrice).toBe(32), { timeout: 2500 });
      expect(h.lookup).toHaveBeenCalledExactlyOnceWith([a], expect.any(AbortSignal));
      expect(h.stored.get(b.id)?.dataProvider).toBe("EASTMONEY");
      expect(h.stored.get(c.id)?.dataProvider).toBe("EASTMONEY");
      expect(h.runtime.getStatus().gapFill.quotes).toBe(1);

      // The next raw primary page is still stale. It must not regress live updates.
      await vi.waitFor(() => expect(h.hotWrites()).toHaveLength(2), { timeout: 2500 });
      expect(h.emitted.filter(row => row.instrumentId === a.id).map(row => row.currentPrice)).toEqual([31, 31, 32]);
    } finally {
      h.runtime.stop();
      await h.runtime.waitForStop();
    }
  });

  it("does not mistake an unknown provider time for a fresh receipt", async () => {
    const h = harness({
      hot: [a],
      fetchChina: () => ({ items: [{ instrument: a, quote: {
        ...quote(a, active, 0), sourceTimestampKnown: false,
      } }] }),
      fetchQuotes: async () => [{ ...quote(a, active, 15_000, "TENCENT", 32), sourceTimestampKnown: true }],
    });
    await h.runtime.initialize();
    h.runtime.start();
    try {
      await vi.waitFor(() => expect(h.stored.get(a.id)?.currentPrice).toBe(32), { timeout: 2500 });
      expect(h.lookup).toHaveBeenCalledExactlyOnceWith([a], expect.any(AbortSignal));
      expect(h.stored.get(a.id)?.sourceTimestampKnown).toBe(true);
      expect(h.runtime.getStatus().gapFill.quotes).toBe(1);
      await vi.waitFor(() => expect(h.hotWrites()).toHaveLength(2), { timeout: 2500 });
      expect(h.emitted.filter(row => row.instrumentId === a.id).map(row => row.sourceTimestampKnown)).toEqual([false, false, true]);
    } finally {
      h.runtime.stop();
      await h.runtime.waitForStop();
    }
  });

  it("keeps a fresh primary that arrived while the supplemental call was waiting, even if backup is newer", async () => {
    let reply!: (quotes: RealQuoteRecord[]) => void;
    const pending = new Promise<RealQuoteRecord[]>(resolve => { reply = resolve; });
    const h = harness({
      hot: [a],
      fetchChina: () => ({ items: [{ instrument: a, quote: quote(a, active, 600_000) }] }),
      fetchQuotes: () => pending,
    });
    await h.runtime.initialize();
    h.runtime.start();
    try {
      await vi.waitFor(() => expect(h.lookup).toHaveBeenCalledOnce(), { timeout: 2500 });
      h.stored.set(a.id, quote(a, active, 45_000, "EASTMONEY", 33));
      reply([quote(a, active, 5_000, "TENCENT", 99)]);
      await vi.waitFor(() => expect(h.hotWrites()).toHaveLength(2), { timeout: 2500 });
      expect(h.stored.get(a.id)).toMatchObject({ currentPrice: 33, dataProvider: "EASTMONEY" });
      expect(h.runtime.getStatus().gapFill.quotes).toBe(0);
      expect(h.lookup).toHaveBeenCalledOnce();
    } finally {
      reply([]);
      h.runtime.stop();
      await h.runtime.waitForStop();
    }
  });

  it("does not initiate stale-only hot lookups while the market is closed", async () => {
    const h = harness({
      now: weekend, hot: [a],
      fetchChina: () => ({ items: [{ instrument: a, quote: quote(a, weekend, 86_400_000) }] }),
      fetchQuotes: async () => [quote(a, weekend, 5_000, "TENCENT", 99)],
    });
    await h.runtime.initialize();
    h.runtime.start();
    try {
      await vi.waitFor(() => expect(h.hotWrites()).toHaveLength(2), { timeout: 2500 });
      expect(h.lookup).not.toHaveBeenCalled();
      expect(h.stored.get(a.id)?.currentPrice).toBe(31);
    } finally {
      h.runtime.stop();
      await h.runtime.waitForStop();
    }
  });

  it("keeps short-page coverage and rejects stale, future, malformed, wrong-source and wrong-symbol quotes", async () => {
    const fresh = quote(b, active, 20_000, "TENCENT", 32);
    const rejected = quote(b, active, 20_000, "TENCENT", 99);
    const h = harness({
      known: [b, b, c],
      fetchChina: () => ({ items: [{ instrument: a, quote: quote(a, active, 20_000) }], total: 3 }),
      fetchQuotes: async () => [
        quote(b, active, 600_000, "TENCENT", 99), quote(b, active, -1_000, "TENCENT", 99),
        { ...rejected, dataProvider: undefined }, { ...rejected, amount: -1 },
        { ...rejected, receivedAt: new Date(active.getTime() + 1_000).toISOString() },
        { ...rejected, symbol: "UNKNOWN" }, fresh,
        { ...quote(c, active, 10_000, "TENCENT"), previousClose: 0 },
      ],
    });
    await h.runtime.initialize();
    h.runtime.start();
    try {
      await vi.waitFor(() => expect(h.sweeps()).toBeGreaterThan(0));
      expect(h.lookup).toHaveBeenCalledExactlyOnceWith([b, c], expect.any(AbortSignal));
      expect(h.stored.get(a.id)?.dataProvider).toBe("EASTMONEY");
      expect(h.stored.get(b.id)).toEqual(fresh);
      expect(h.stored.get(c.id)).toBeUndefined();
      expect(h.runtime.getStatus().gapFill.quotes).toBe(1);
    } finally {
      h.runtime.stop();
      await h.runtime.waitForStop();
    }
  });
});
