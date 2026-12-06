import { describe, expect, it, vi } from "vitest";
import {
  EastmoneyProvider,
  EastmoneyProviderError,
} from "../src/real-market/EastmoneyProvider.js";
import { RealMarketRepository } from "../src/real-market/RealMarketRepository.js";
import { RealMarketRuntime } from "../src/real-market/RealMarketRuntime.js";
import {
  RealMarketSweepPages,
  sweepFailureReason,
  type RealMarketSweepDiagnostic,
} from "../src/real-market/RealMarketSweepDiagnostics.js";
import type {
  ProviderInstrumentSnapshot,
  ProviderPage,
  ProviderPageDescriptor,
  ProviderPageState,
  RealQuoteRecord,
} from "../src/real-market/types.js";

const runtimeConfig = {
  enabled: true,
  pageSize: 2,
  concurrency: 8,
  fullSweepTargetMs: 5_000,
  hotRefreshIntervalMs: 500,
  hotPagesPerRound: 8,
  requestTimeoutMs: 2_000,
  quoteMaximumReceiveAgeMs: 120_000,
};

describe("真实行情运行时公平调度", () => {
  it("按一轮报告失败、重试恢复和上一轮失败恢复，不输出未经筛选的错误正文", async () => {
    const priorSuccess = "2026-12-04T00:00:00.000Z";
    const pageStates: ProviderPageState[] = [2, 3].map(page => ({
      market: "US", page, pageSize: 2, providerTotal: 6, rowCount: 2,
      lastSweepId: null, lastDurationMs: null, lastAttemptAt: null,
      lastSuccessAt: priorSuccess, consecutiveFailures: 2,
      lastError: "unstable provider token=prior-secret",
    }));
    const recordPageFailure = vi.fn();
    const repository = fakeRepository({
      pageStates,
      recordPageFailure,
    });
    const provider = fakeProvider(async (market, page) => {
      if (market === "US" && page === 2) {
        throw new EastmoneyProviderError("secret cookie=never-log", "HTTP_ERROR", { httpStatus: 429 });
      }
      if (market === "CN" && page === 1 && cnAttempts++ === 0) {
        throw new Error("secret source URL", { cause: { code: "UND_ERR_CONNECT_TIMEOUT" } });
      }
      return providerPage(market, page, market === "US" ? 6 : 1);
    });
    let cnAttempts = 0;
    let report!: (event: RealMarketSweepDiagnostic) => void;
    const observed = new Promise<RealMarketSweepDiagnostic>(resolve => { report = resolve; });
    const log = vi.fn(report);
    const runtime = new RealMarketRuntime(
      repository, provider, runtimeConfig, undefined, undefined, undefined, undefined, log,
    );

    await runtime.initialize();
    runtime.start();
    try {
      const event = await observed;
      expect(log).toHaveBeenCalledOnce();
      expect(event).toMatchObject({
        event: "real_market_sweep", outcome: "degraded", totalPages: 6,
        completedPages: 5, failedPages: 1, retriedPages: 2, recoveredPages: 2,
        failedPageSamples: [{
          market: "US", page: 2, attempts: 3, lastSuccessAt: priorSuccess,
          previousConsecutiveFailures: 2,
          failures: Array.from({ length: 3 }, () => ({ stage: "fetch", code: "HTTP_ERROR", httpStatus: 429 })),
        }],
        recoveredPageSamples: expect.arrayContaining([
          { market: "CN", page: 1, attempts: 2, lastSuccessAt: null, previousConsecutiveFailures: 0,
            failures: [{ stage: "fetch", code: "TIMEOUT" }] },
          { market: "US", page: 3, attempts: 1, lastSuccessAt: priorSuccess, previousConsecutiveFailures: 2, failures: [] },
        ]),
        markets: expect.arrayContaining([expect.objectContaining({ market: "US", totalPages: 3, completedPages: 2, failedPages: 1 })]),
      });
      expect(JSON.stringify(event)).not.toMatch(/secret|cookie|token/);
      expect(recordPageFailure).toHaveBeenCalledOnce();
      expect(runtime.getStatus().state).toBe("DEGRADED");
    } finally {
      runtime.stop();
      await runtime.waitForStop();
    }
  });

  it("截断分片日志样本，保留全量计数", () => {
    const pages = new RealMarketSweepPages([], 2);
    const failure = sweepFailureReason(new Error("do not expose"), "write");
    for (let page = 1; page <= 40; page += 1) {
      pages.record({ market: "US", page }, [failure, failure], false);
      pages.record({ market: "UK", page }, [failure], true);
    }
    expect(pages.failedPageSamples).toHaveLength(24);
    expect(pages.recoveredPageSamples).toHaveLength(24);
    expect(pages.retriedPages).toBe(80);
    expect(pages.recoveredPages).toBe(40);
    expect(failure).toEqual({ stage: "write", code: "PAGE_WRITE_ERROR" });
  });

  it("整轮存储异常不会令状态永久显示同步中", async () => {
    const repository = fakeRepository({ startSweep: () => { throw new Error("private DB details"); } });
    const provider = fakeProvider(async (market, page) => providerPage(market, page, 1));
    let report!: (event: RealMarketSweepDiagnostic) => void;
    const observed = new Promise<RealMarketSweepDiagnostic>(resolve => { report = resolve; });
    const runtime = new RealMarketRuntime(
      repository, provider, runtimeConfig, undefined, undefined, undefined, undefined, report,
    );
    await runtime.initialize();
    runtime.start();
    try {
      await expect(observed).resolves.toMatchObject({ outcome: "error", errorCode: "SWEEP_ERROR" });
      expect(runtime.getStatus()).toMatchObject({
        state: "DEGRADED", activeSweepId: null, activeSweepStartedAt: null,
        lastError: "全量行情同步异常（SWEEP_ERROR）",
      });
    } finally {
      runtime.stop();
      await runtime.waitForStop();
    }
  });

  it("上游 429 保留结构化状态码，不需从错误文本提取", async () => {
    const provider = new EastmoneyProvider({
      pageSize: 2,
      requestTimeoutMs: 1_000,
      fetchImplementation: vi.fn(async () => new Response("", { status: 429 })),
    });
    const result = await provider.fetchPage("US", 2).catch((error: unknown) => sweepFailureReason(error, "fetch"));
    expect(result).toEqual({ stage: "fetch", code: "HTTP_ERROR", httpStatus: 429 });
  });

  it("空的有效美股分页重试失败后不进入成功市场集合，保留上一轮覆盖", async () => {
    const emptyFetch = vi.fn(async () => new Response(JSON.stringify({ rc: 0, data: { total: 3, diff: [] } })));
    const upstream = new EastmoneyProvider({
      pageSize: 2, requestTimeoutMs: 1_000, fetchImplementation: emptyFetch,
    });
    // An empty page beyond the newly reported total can be legitimate.
    await expect(upstream.fetchPage("US", 3)).resolves.toMatchObject({ items: [], providerTotal: 3 });
    emptyFetch.mockResolvedValueOnce(new Response(JSON.stringify({ rc: 0, data: { total: 3, diff: [{ f12: "X" }] } })));
    await expect(upstream.fetchPage("US", 2)).rejects.toMatchObject({ code: "INVALID_RESPONSE" });
    emptyFetch.mockClear();

    const completeSweep = vi.fn();
    const recordPageFailure = vi.fn();
    const repository = fakeRepository({ completeSweep, recordPageFailure });
    const provider = fakeProvider(async (market, page) => {
      if (market === "US" && page === 2) return upstream.fetchPage(market, page);
      return providerPage(market, page, market === "US" ? 3 : 0);
    });
    let report!: (event: RealMarketSweepDiagnostic) => void;
    const observed = new Promise<RealMarketSweepDiagnostic>(resolve => { report = resolve; });
    const runtime = new RealMarketRuntime(
      repository, provider, runtimeConfig, undefined, undefined, undefined, undefined, report,
    );
    await runtime.initialize();
    runtime.start();
    try {
      await expect(observed).resolves.toMatchObject({ outcome: "degraded", completedPages: 4,
        failedPageSamples: [{ market: "US", page: 2, attempts: 3,
          failures: Array.from({ length: 3 }, () => ({ stage: "fetch", code: "INVALID_RESPONSE" })) }],
      });
      expect(emptyFetch).toHaveBeenCalledTimes(3);
      expect(recordPageFailure).toHaveBeenCalledOnce();
      expect(completeSweep).toHaveBeenCalledWith(expect.objectContaining({
        failedPages: 1,
        successfulMarkets: new Set(["CN", "HK", "UK"]),
      }));
    } finally {
      runtime.stop();
      await runtime.waitForStop();
    }
  });

  it("全量同步按并发批次让出宏任务，HTTP 心跳不会等到 326 页全部写完", async () => {
    const totals = { CN: 646, HK: 1, US: 1, UK: 1 } as const;
    const fetchCalls: string[] = [];
    let sweepCompleted = false;
    let resolveFirstSweep!: () => void;
    const firstSweep = new Promise<void>((resolve) => {
      resolveFirstSweep = resolve;
    });
    const repository = fakeRepository({
      completeSweep: () => {
        sweepCompleted = true;
        resolveFirstSweep();
      },
    });
    const provider = fakeProvider(async (market, page) => {
      fetchCalls.push(`${market}:${page}`);
      return providerPage(market, page, totals[market]);
    });
    const runtime = new RealMarketRuntime(
      repository,
      provider,
      runtimeConfig,
    );

    let heartbeatRanBeforeCompletion = false;
    let fetchedPagesAtHeartbeat = 0;
    const heartbeat = new Promise<void>((resolve) => {
      setImmediate(() => {
        heartbeatRanBeforeCompletion = !sweepCompleted;
        fetchedPagesAtHeartbeat = fetchCalls.length;
        resolve();
      });
    });

    await runtime.initialize();
    runtime.start();
    try {
      await firstSweep;
      await heartbeat;

      expect(fetchCalls).toHaveLength(326);
      expect(heartbeatRanBeforeCompletion).toBe(true);
      expect(fetchedPagesAtHeartbeat).toBeGreaterThan(0);
      expect(fetchedPagesAtHeartbeat).toBeLessThan(326);
    } finally {
      runtime.stop();
      await runtime.waitForStop();
    }
  });

  it("全量同步超出目标周期后仍保留最短冷却时间", async () => {
    let nowMs = 0;
    const nowSpy = vi
      .spyOn(Date, "now")
      .mockImplementation(() => nowMs);
    let sweepStarts = 0;
    let completedSweeps = 0;
    let resolveFirstSweep!: () => void;
    const firstSweep = new Promise<void>((resolve) => {
      resolveFirstSweep = resolve;
    });
    const repository = fakeRepository({
      startSweep: () => {
        sweepStarts += 1;
      },
      completeSweep: () => {
        completedSweeps += 1;
        if (completedSweeps === 1) {
          resolveFirstSweep();
        }
      },
    });
    const provider = fakeProvider(async (market, page) => {
      nowMs += 2_000;
      return providerPage(market, page, 1);
    });
    const runtime = new RealMarketRuntime(
      repository,
      provider,
      runtimeConfig,
      async () => new Map(),
      () => new Date(nowMs),
    );

    await runtime.initialize();
    runtime.start();
    try {
      await firstSweep;
      await delay(50);

      expect(
        runtime.getStatus().lastCompletedSweepDurationMs,
      ).toBeGreaterThan(runtimeConfig.fullSweepTargetMs);
      expect(sweepStarts).toBe(1);
    } finally {
      runtime.stop();
      await runtime.waitForStop();
      nowSpy.mockRestore();
    }
  });

  it("首次热点刷新等待刷新间隔，不与启动时的全量首页争抢", async () => {
    const fetchCounts = new Map<string, number>();
    let resolveFirstSweep!: () => void;
    const firstSweep = new Promise<void>((resolve) => {
      resolveFirstSweep = resolve;
    });
    const repository = fakeRepository({
      completeSweep: resolveFirstSweep,
      sourcePage: () => ({ market: "CN", page: 1 }),
    });
    const provider = fakeProvider(async (market, page) => {
      const key = `${market}:${page}`;
      fetchCounts.set(key, (fetchCounts.get(key) ?? 0) + 1);
      return providerPage(market, page, 1);
    });
    const runtime = new RealMarketRuntime(
      repository,
      provider,
      runtimeConfig,
      async () => new Map([["hot-id", 10_000]]),
    );

    await runtime.initialize();
    runtime.start();
    try {
      await firstSweep;
      await delay(50);

      expect(fetchCounts.get("CN:1")).toBe(1);
    } finally {
      runtime.stop();
      await runtime.waitForStop();
    }
  });

  it("热点优先级读取单次失败不会产生未处理 rejection，后续轮次仍会继续", async () => {
    vi.useFakeTimers();
    const unhandledRejections: unknown[] = [];
    const onUnhandledRejection = (reason: unknown) => {
      unhandledRejections.push(reason);
    };
    process.on("unhandledRejection", onUnhandledRejection);

    const prioritySource = vi.fn(async () => {
      if (prioritySource.mock.calls.length === 2) {
        throw new Error("priority source failed once");
      }
      return new Map<string, number>();
    });
    const runtime = new RealMarketRuntime(
      fakeRepository(),
      fakeProvider(async (market, page) =>
        providerPage(market, page, 0),
      ),
      runtimeConfig,
      prioritySource,
    );

    await runtime.initialize();
    runtime.start();
    try {
      await vi.advanceTimersByTimeAsync(
        runtimeConfig.hotRefreshIntervalMs,
      );
      expect(prioritySource).toHaveBeenCalledTimes(2);
      expect(runtime.getStatus().lastError).toBe(
        "priority source failed once",
      );

      await vi.advanceTimersByTimeAsync(
        runtimeConfig.hotRefreshIntervalMs,
      );
      expect(prioritySource).toHaveBeenCalledTimes(3);
      expect(unhandledRejections).toEqual([]);
    } finally {
      runtime.stop();
      await vi.runAllTimersAsync();
      await runtime.waitForStop();
      process.off("unhandledRejection", onUnhandledRejection);
      vi.useRealTimers();
    }
  });
});

describe("RealMarketRuntime PGlite 写入队列", () => {
  it("全量页面写入保持单路，不并发冲击数据库主线程", async () => {
    let activeWrites = 0;
    let maximumActiveWrites = 0;
    let resolveFirstSweep!: () => void;
    const firstSweep = new Promise<void>((resolve) => {
      resolveFirstSweep = resolve;
    });
    const repository = fakeRepository({
      completeSweep: resolveFirstSweep,
      upsertProviderPage: async () => {
        activeWrites += 1;
        maximumActiveWrites = Math.max(
          maximumActiveWrites,
          activeWrites,
        );
        await delay(2);
        activeWrites -= 1;
      },
    });
    const provider = fakeProvider(async (market, page) =>
      providerPage(market, page, market === "CN" ? 40 : 1),
    );
    const runtime = new RealMarketRuntime(
      repository,
      provider,
      {
        ...runtimeConfig,
        pageSize: 2,
        concurrency: 8,
      },
    );

    await runtime.initialize();
    runtime.start();
    try {
      await firstSweep;
      expect(maximumActiveWrites).toBe(1);
    } finally {
      runtime.stop();
      await runtime.waitForStop();
    }
  });
});

describe("RealMarketRuntime 报价通知", () => {
  it("同一股票重复报价只向监听器发布首条", async () => {
    let resolveFirstSweep!: () => void;
    const firstSweep = new Promise<void>((resolve) => {
      resolveFirstSweep = resolve;
    });
    const repository = fakeRepository({
      completeSweep: resolveFirstSweep,
    });
    const duplicatePage = providerPage("CN", 1, 2);
    duplicatePage.items = [
      providerSnapshot(100, 0),
      providerSnapshot(999, 1),
    ];
    const provider = fakeProvider(async (market, page) =>
      market === "CN" && page === 1
        ? duplicatePage
        : providerPage(market, page, 0),
    );
    const runtime = new RealMarketRuntime(
      repository,
      provider,
      runtimeConfig,
    );
    const listener = vi.fn();
    runtime.subscribe(listener);

    await runtime.initialize();
    runtime.start();
    try {
      await firstSweep;

      expect(listener).toHaveBeenCalledTimes(1);
      expect(listener.mock.calls[0]?.[0]).toEqual([
        expect.objectContaining({
          instrumentId: "real-cn-1-600519",
          currentPrice: 100,
        }),
      ]);
    } finally {
      runtime.stop();
      await runtime.waitForStop();
    }
  });
});

function fakeRepository(
  options: {
    startSweep?: () => void;
    completeSweep?: (completion: Parameters<RealMarketRepository["completeSweep"]>[1]) => void;
    pageStates?: ProviderPageState[];
    recordPageFailure?: () => void;
    upsertProviderPage?: () => Promise<void>;
    sourcePage?: (
      instrumentId: string,
    ) => ProviderPageDescriptor | undefined;
  } = {},
): RealMarketRepository {
  const quotes = new Map<string, RealQuoteRecord>();
  return {
    getQuote: (id: string) => quotes.get(id),
    getPageStates: () => options.pageStates ?? [],
    latestCompletedSweep: async () => null,
    startSweep: async () => options.startSweep?.(),
    upsertProviderPage: async (page: ProviderPage) => {
      for (const { quote } of page.items) {
        if (quote && !quotes.has(quote.instrumentId)) quotes.set(quote.instrumentId, quote);
      }
      await options.upsertProviderPage?.();
    },
    completeSweep: async (_id: string, completion: Parameters<RealMarketRepository["completeSweep"]>[1]) =>
      options.completeSweep?.(completion),
    recordPageFailure: async () => options.recordPageFailure?.(),
    getSourcePage: (instrumentId: string) =>
      options.sourcePage?.(instrumentId),
    listHeldInstrumentIds: async () => new Set<string>(),
    countByMarket: () => 0,
    instrumentCount: 0,
    quotedInstrumentCount: 0,
  } as unknown as RealMarketRepository;
}

function fakeProvider(
  fetchPage: (
    market: "CN" | "HK" | "US" | "UK",
    page: number,
  ) => Promise<ProviderPage>,
): EastmoneyProvider {
  return {
    fetchPage: vi.fn(fetchPage),
    fetchHistory: vi.fn(async () => []),
    fetchOrderBook: vi.fn(),
  } as unknown as EastmoneyProvider;
}

function providerPage(
  market: "CN" | "HK" | "US" | "UK",
  page: number,
  providerTotal: number,
): ProviderPage {
  return {
    market,
    page,
    pageSize: 2,
    providerTotal,
    receivedAt: new Date().toISOString(),
    durationMs: 1,
    items: [],
  };
}

function providerSnapshot(
  currentPrice: number,
  sourceRank: number,
): ProviderInstrumentSnapshot {
  const receivedAt = "2026-07-30T12:00:00.000Z";
  return {
    instrument: {
      id: "real-cn-1-600519",
      providerSecId: "1.600519",
      symbol: "600519",
      name: sourceRank === 0 ? "贵州茅台" : "重复条目",
      market: "CN",
      sourceCurrency: "CNY",
      quoteCurrency: "CNY",
      type: "STOCK_REAL",
      industry: "白酒",
      isTradable: true,
      lotSize: 100,
      settlementCycle: "T1",
      exchangeCode: "1",
      sourcePage: 1,
      sourceRank,
      sourceUpdatedAt: receivedAt,
      isActive: true,
    },
    quote: {
      instrumentId: "real-cn-1-600519",
      symbol: "600519",
      market: "CN",
      quoteCurrency: "CNY",
      currentPrice,
      previousClose: 98,
      openPrice: 99,
      highPrice: currentPrice,
      lowPrice: 97,
      volume: 10_000,
      amount: currentPrice * 10_000,
      changeAmount: currentPrice - 98,
      changePercent: ((currentPrice - 98) / 98) * 100,
      updatedAt: receivedAt,
      receivedAt,
      rawCurrentPrice: currentPrice,
      rawPreviousClose: 98,
      rawOpenPrice: 99,
      rawHighPrice: currentPrice,
      rawLowPrice: 97,
    },
  };
}

function delay(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}
