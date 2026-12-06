import { describe, expect, it, vi } from "vitest";
import { SupplementalMarketProvider } from "../src/real-market/SupplementalMarketProvider.js";
import type { RealInstrumentRecord } from "../src/real-market/types.js";

const now = new Date("2026-12-05T08:00:00.000Z");
const cnInstrument: RealInstrumentRecord = {
  id: "real-cn-1-600900", providerSecId: "1.600900", symbol: "600900",
  name: "长江电力", market: "CN", sourceCurrency: "CNY", quoteCurrency: "CNY",
  type: "STOCK_REAL", industry: "电力", lotSize: 100, settlementCycle: "T1",
  exchangeCode: "1", isTradable: true, sourcePage: 1, sourceRank: 0,
  sourceUpdatedAt: now.toISOString(), isActive: true,
};

function monthly(year: number, month: number) {
  const date = `${year}-${String(month).padStart(2, "0")}-01`;
  // Tencent qfq bar order is date, open, close, high, low, volume.
  return [date, String(month + 10), String(month + 11), String(month + 12), String(month + 9), "100"];
}

function months(year: number, start = 1, end = 12) {
  return Array.from({ length: end - start + 1 }, (_, index) => monthly(year, start + index));
}

function fixture(data: Record<string, unknown>, clock: () => Date = () => now) {
  const fetcher = vi.fn<typeof fetch>(async () => Response.json({ code: 0, data: { sh600900: data } }));
  return { fetcher, provider: new SupplementalMarketProvider({ fetchImplementation: fetcher, clock }) };
}

describe("Tencent China adjusted annual history fallback", () => {
  it("requests only explicit qfqmonth, sorts months, and aggregates complete historical years and current YTD", async () => {
    const { fetcher, provider } = fixture({ qfqmonth: [
      ...months(2023, 9), ...months(2024), ...months(2025).filter(row => row[0] !== "2025-07-01"),
      ...months(2026, 1, 4),
    ].reverse() });
    const bars = await provider.fetchHistory(cnInstrument, "YEAR");
    expect(fetcher).toHaveBeenCalledOnce();
    const url = new URL(String(fetcher.mock.calls[0]![0]));
    expect(url.searchParams.get("param")).toBe("sh600900,month,,,120,qfq");
    expect(bars).toEqual([
      { instrumentId: cnInstrument.id, interval: "YEAR", time: "2024-01-01T00:00:00.000Z",
        open: 11, close: 23, high: 24, low: 10, volume: 1200, source: "REAL_TENCENT_HISTORY",
        isPartial: false, updatedAt: now.toISOString() },
      { instrumentId: cnInstrument.id, interval: "YEAR", time: "2026-01-01T00:00:00.000Z",
        open: 11, close: 15, high: 16, low: 10, volume: 400, source: "REAL_TENCENT_HISTORY",
        isPartial: true, updatedAt: now.toISOString() },
    ]);
  });

  it("uses the Shanghai calendar year for current partial and does not bridge missing months", async () => {
    const rollover = () => new Date("2026-12-31T16:30:00.000Z");
    const { provider } = fixture({ qfqmonth: [...months(2026), ...months(2027, 1, 1)] }, rollover);
    const bars = await provider.fetchHistory(cnInstrument, "YEAR");
    expect(bars.map(bar => [bar.time, bar.isPartial])).toEqual([
      ["2026-01-01T00:00:00.000Z", false],
      ["2027-01-01T00:00:00.000Z", true],
    ]);
    const gapped = fixture({ qfqmonth: [monthly(2026, 1), monthly(2026, 3)] });
    await expect(gapped.provider.fetchHistory(cnInstrument, "YEAR")).rejects.toThrow("连续月数据");
  });

  it("shows a new listing's contiguous midyear coverage only as a partial candle", async () => {
    const { provider } = fixture({ qfqmonth: months(2026, 8, 10) });
    const [bar] = await provider.fetchHistory(cnInstrument, "YEAR");
    expect(bar).toMatchObject({ time: "2026-01-01T00:00:00.000Z", open: 18, close: 21,
      high: 22, low: 17, volume: 300, isPartial: true });
    const gapped = fixture({ qfqmonth: [monthly(2026, 8), monthly(2026, 10)] });
    await expect(gapped.provider.fetchHistory(cnInstrument, "YEAR")).rejects.toThrow("连续月数据");
  });

  it("rejects raw month/year records and never attempts YEAR for unverified markets", async () => {
    const { provider, fetcher } = fixture({ month: months(2025), year: [monthly(2026, 12)] });
    await expect(provider.fetchHistory(cnInstrument, "YEAR")).rejects.toThrow("前复权历史");
    const us: RealInstrumentRecord = {
      ...cnInstrument, market: "US", sourceCurrency: "USD", quoteCurrency: "USD", symbol: "DELL",
    };
    await expect(provider.fetchHistory(us, "YEAR")).rejects.toThrow("暂不支持");
    expect(fetcher).toHaveBeenCalledOnce();
  });

  it.each([
    ["impossible date", ["2026-02-31", "11", "12", "14", "10", "100"], "日期"],
    ["future date", ["2027-01-01", "11", "12", "14", "10", "100"], "日期"],
    ["negative price", ["2026-02-01", "-11", "12", "14", "10", "100"], "无效价格"],
    ["false high", ["2026-02-01", "11", "12", "10", "9", "100"], "无效价格"],
    ["negative volume", ["2026-02-01", "11", "12", "14", "10", "-100"], "成交量"],
    ["null volume", ["2026-02-01", "11", "12", "14", "10", null], "成交量"],
    ["duplicate month", ["2026-01-15", "11", "12", "14", "10", "100"], "重复月份"],
  ])("rejects %s rather than outputting a misleading candle", async (_case, row, reason) => {
    const { provider } = fixture({ qfqmonth: [monthly(2026, 1), row] });
    await expect(provider.fetchHistory(cnInstrument, "YEAR")).rejects.toThrow(reason);
  });
});
