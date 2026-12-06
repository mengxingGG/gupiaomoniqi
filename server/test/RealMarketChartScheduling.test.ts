import { afterEach, describe, expect, it, vi } from "vitest";
import { RealMarketDetailService } from "../src/real-market/RealMarketDetailService.js";
import type { RealMarketRepository } from "../src/real-market/RealMarketRepository.js";
import type { HistoryResult, RealMarketRuntime } from "../src/real-market/RealMarketRuntime.js";

afterEach(() => vi.restoreAllMocks());

describe("真实行情图表按标的和周期重试", () => {
  it("同时请求共用一次刷新，缺失年线两分钟后按需重试", async () => {
    const time = Date.UTC(2026, 11, 4, 7);
    const now = vi.spyOn(Date, "now").mockReturnValue(time);
    let resolve!: (result: HistoryResult) => void;
    const ensureHistory = vi.fn<() => Promise<HistoryResult>>()
      .mockImplementationOnce(() => new Promise(done => { resolve = done; }))
      .mockResolvedValue({ fetched: true, error: null });
    const runtime = { touchInstrument: vi.fn(), ensureHistory } as unknown as RealMarketRuntime;
    const repository = {
      getInstrumentById: () => ({ market: "CN" }),
      getQuote: () => ({ previousClose: 31, updatedAt: new Date(time).toISOString() }),
      listCandles: vi.fn(async () => []),
    } as unknown as RealMarketRepository;
    const service = new RealMarketDetailService(repository, runtime);
    const requests = [service.getChart("600900", "YEAR"), service.getChart("600900", "YEAR")];

    expect(ensureHistory).toHaveBeenCalledTimes(1);
    resolve({ fetched: false, error: "东方财富年线暂缺", fallbackError: "没有可验证的同口径数据" });
    const results = await Promise.all(requests);
    expect(results.map(chart => chart?.notice)).toEqual([
      expect.stringContaining("备用行情"), expect.stringContaining("备用行情"),
    ]);

    now.mockReturnValue(time + 119_999);
    await service.getChart("600900", "YEAR");
    expect(ensureHistory).toHaveBeenCalledTimes(1);
    now.mockReturnValue(time + 120_000);
    await service.getChart("600900", "YEAR");
    expect(ensureHistory).toHaveBeenCalledTimes(2);
    now.mockReturnValue(time + 240_000);
    await service.getChart("600900", "YEAR");
    expect(ensureHistory).toHaveBeenCalledTimes(2);
  });
});
