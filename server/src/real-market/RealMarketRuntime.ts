import { randomUUID } from "node:crypto";
import type {
  ChartRange,
  OrderBookSnapshot,
  Quote,
  RealMarketMarketStatus,
  RealMarketStatus,
  StockMarket,
} from "@gupiaomoniqi/shared";
import type { REAL_MARKET_CONFIG } from "../config.js";
import {
  EastmoneyProvider,
  REAL_MARKETS,
} from "./EastmoneyProvider.js";
import {
  RealMarketSweepPages,
  sweepFailureReason,
  type RealMarketSweepDiagnostic,
  type SweepFailureReason,
} from "./RealMarketSweepDiagnostics.js";
import { RealMarketRepository } from "./RealMarketRepository.js";
import type { SupplementalMarketProvider } from "./SupplementalMarketProvider.js";
import { isMarketTradingTime } from "./tradingHours.js";
import type {
  ProviderPage,
  ProviderPageDescriptor,
  RealInstrumentRecord,
  RealQuoteRecord,
} from "./types.js";

type RealMarketRuntimeConfig = typeof REAL_MARKET_CONFIG;
type QuoteListener = (quotes: Quote[]) => void;
type PrioritySource = () => Promise<Map<string, number>>;
type RuntimeSettingsSource = () => Partial<{
  concurrency: number;
  hotRefreshIntervalMs: number;
  hotPagesPerRound: number;
  fullSweepTargetMs: number;
}>;

interface MarketProgress {
  providerTotal: number;
  totalPages: number;
  completedPages: number;
  failedPages: number;
  instrumentRows: number;
  lastSuccessAt: string | null;
}

interface ViewPriority {
  score: number;
  expiresAt: number;
}

const DETAIL_PRIORITY_SCORE = 20_000;
const VISIBLE_PRIORITY_SCORE = 100;
const HELD_PRIORITY_SCORE = 15_000;
const MIN_FULL_SWEEP_COOLDOWN_MS = 1_000;

export class RealMarketRuntime {
  readonly #listeners = new Set<QuoteListener>();
  readonly #inFlightFetches = new Map<string, Promise<ProviderPage>>();
  readonly #viewPriorities = new Map<string, ViewPriority>();
  #latestPriorities = new Map<string, number>();
  readonly #historyRequests = new Map<string, Promise<HistoryResult>>();
  readonly #orderBookRequests = new Map<string, Promise<OrderBookResult>>();
  readonly #orderBookCache = new Map<
    string,
    { snapshot: OrderBookSnapshot; expiresAt: number }
  >();
  #writeQueue: Promise<void> = Promise.resolve();
  readonly #abortController = new AbortController();
  readonly #progress = new Map<StockMarket, MarketProgress>();
  #running = false;
  #stopped = false;
  #hotTimer: ReturnType<typeof setTimeout> | undefined;
  #hotRoundRunning = false;
  #fullLoop: Promise<void> | undefined;
  #activeSweepId: string | null = null;
  #activeSweepStartedAt: string | null = null;
  #lastCompletedSweepAt: string | null = null;
  #lastCompletedSweepDurationMs: number | null = null;
  #lastError: string | null = null;
  #lastSweepFailedPages = 0;
  #hotPageCount = 0;
  readonly #gapFill = { quotes: 0, histories: 0, orderBooks: 0, lastSuccessAt: null as string | null };
  #effectiveSettings!: {
    concurrency: number;
    hotRefreshIntervalMs: number;
    hotPagesPerRound: number;
    fullSweepTargetMs: number;
  };

  constructor(
    private readonly repository: RealMarketRepository,
    private readonly provider: EastmoneyProvider,
    private readonly config: RealMarketRuntimeConfig,
    private readonly prioritySource: PrioritySource = async () =>
      new Map(),
    private readonly clock: () => Date = () => new Date(),
    private readonly runtimeSettingsSource?: RuntimeSettingsSource,
    private readonly supplemental?: Pick<SupplementalMarketProvider, "fetchQuotes" | "fetchHistory" | "fetchOrderBook">,
    private readonly reportSweep?: (diagnostic: RealMarketSweepDiagnostic) => void,
  ) {
    this.#effectiveSettings = {
      concurrency: this.config.concurrency,
      hotRefreshIntervalMs: this.config.hotRefreshIntervalMs,
      hotPagesPerRound: this.config.hotPagesPerRound,
      fullSweepTargetMs: this.config.fullSweepTargetMs,
    };
    for (const market of REAL_MARKETS) {
      this.#progress.set(market, emptyProgress());
    }
  }

  async initialize(): Promise<void> {
    for (const state of this.repository.getPageStates()) {
      const progress = this.#progress.get(state.market) ?? emptyProgress();
      progress.providerTotal = Math.max(
        progress.providerTotal,
        state.providerTotal,
      );
      progress.totalPages = Math.max(progress.totalPages, state.page);
      progress.lastSuccessAt = latestIso(
        progress.lastSuccessAt,
        state.lastSuccessAt,
      );
      this.#progress.set(state.market, progress);
    }

    const latest = await this.repository.latestCompletedSweep();
    if (latest) {
      this.#lastCompletedSweepAt = latest.completedAt;
      this.#lastCompletedSweepDurationMs = latest.durationMs;
      this.#lastSweepFailedPages = latest.failedPages;
    }
  }

  start(): void {
    if (this.#running || this.#stopped || !this.config.enabled) {
      return;
    }
    this.#running = true;
    this.#fullLoop = this.#runFullLoop();
    this.#scheduleHotRefresh(
      this.#refreshEffectiveSettings().hotRefreshIntervalMs,
    );
  }

  stop(): void {
    this.#stopped = true;
    this.#running = false;
    this.#abortController.abort();
    if (this.#hotTimer) {
      clearTimeout(this.#hotTimer);
      this.#hotTimer = undefined;
    }
  }

  async waitForStop(): Promise<void> {
    await this.#fullLoop?.catch(() => undefined);
    await this.#writeQueue.catch(() => undefined);
  }

  subscribe(listener: QuoteListener): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  touchInstrument(
    instrumentId: string,
    kind: "DETAIL" | "VISIBLE" = "DETAIL",
  ): void {
    const score =
      kind === "DETAIL" ? DETAIL_PRIORITY_SCORE : VISIBLE_PRIORITY_SCORE;
    const ttl = kind === "DETAIL" ? 2 * 60_000 : 30_000;
    const previous = this.#viewPriorities.get(instrumentId);
    this.#viewPriorities.set(instrumentId, {
      score: Math.max(score, previous?.score ?? 0),
      expiresAt: Date.now() + ttl,
    });
  }

  getStatus(): RealMarketStatus {
    const markets: RealMarketMarketStatus[] = REAL_MARKETS.map(
      (market) => {
        const progress = this.#progress.get(market) ?? emptyProgress();
        return {
          market,
          providerTotal: progress.providerTotal,
          storedInstruments: this.repository.countByMarket(market),
          totalPages: progress.totalPages,
          completedPages: progress.completedPages,
          failedPages: progress.failedPages,
          lastSuccessAt: progress.lastSuccessAt,
        };
      },
    );
    const state = !this.config.enabled
      ? "DISABLED"
      : this.#activeSweepId
        ? "SYNCING"
        : this.#lastError || this.#lastSweepFailedPages > 0
          ? "DEGRADED"
          : this.#lastCompletedSweepAt
            ? "LIVE"
            : "STARTING";

    return {
      mode: "REAL",
      provider: "EASTMONEY_WEBGUEST",
      state,
      enabled: this.config.enabled,
      database: "PGLITE_SEPARATE",
      instrumentCount: this.repository.instrumentCount,
      quotedInstrumentCount: this.repository.quotedInstrumentCount,
      activeSweepId: this.#activeSweepId,
      activeSweepStartedAt: this.#activeSweepStartedAt,
      lastCompletedSweepAt: this.#lastCompletedSweepAt,
      lastCompletedSweepDurationMs:
        this.#lastCompletedSweepDurationMs,
      fullSweepTargetMs: this.#effectiveSettings.fullSweepTargetMs,
      hotRefreshIntervalMs: this.#effectiveSettings.hotRefreshIntervalMs,
      pageSize: this.config.pageSize,
      concurrency: this.#effectiveSettings.concurrency,
      hotPageCount: this.#hotPageCount,
      lastError: this.#lastError,
      markets,
      gapFill: { ...this.#gapFill },
    };
  }

  async ensureHistory(
    instrumentId: string,
    range: ChartRange,
  ): Promise<HistoryResult> {
    const key = `${instrumentId}:${range}`;
    const existing = this.#historyRequests.get(key);
    if (existing) {
      return existing;
    }

    const request = this.#loadHistory(instrumentId, range).finally(() => {
      this.#historyRequests.delete(key);
    });
    this.#historyRequests.set(key, request);
    return request;
  }

  async fetchOrderBook(
    instrumentId: string,
  ): Promise<OrderBookResult> {
    const cached = this.#orderBookCache.get(instrumentId);
    if (cached && cached.expiresAt > Date.now()) {
      return {
        snapshot: cached.snapshot,
        error: null,
      };
    }
    const existing = this.#orderBookRequests.get(instrumentId);
    if (existing) {
      return existing;
    }
    const request = this.#loadOrderBook(instrumentId).finally(() => {
      this.#orderBookRequests.delete(instrumentId);
    });
    this.#orderBookRequests.set(instrumentId, request);
    return request;
  }

  async #loadHistory(
    instrumentId: string,
    range: ChartRange,
  ): Promise<HistoryResult> {
    const instrument = this.repository.getInstrumentById(instrumentId);
    if (!instrument) {
      return { fetched: false, error: "没有找到这只真实股票" };
    }
    this.touchInstrument(instrumentId, "DETAIL");

    try {
      const candles = await this.provider.fetchHistory(
        instrument,
        range,
        this.#abortController.signal,
      );
      if (!candles.length) throw new Error("主源未返回有效历史");
      if (range === "MONTH" || range === "YEAR") {
        await this.repository.replacePeriodHistory(candles, range);
        if (instrument.market === "CN" && this.supplemental && !this.#stopped) {
          const latestQuote = this.repository.getQuote(instrumentId);
          const quoteTime = latestQuote?.sourceTimestampKnown === false ? undefined : latestQuote?.updatedAt;
          const quoteDate = quoteTime ? new Date(quoteTime) : undefined;
          const latestQuoteDate = quoteDate && Number.isFinite(quoteDate.getTime())
            ? CN_DATE_FORMAT.format(quoteDate) : undefined;
          const retained = await this.repository.listCandles(instrumentId, range, range === "YEAR" ? 20 : 60);
          if (hasPeriodCoverageGap(retained, range, latestQuoteDate)) {
            try {
              const alternate = await this.supplemental.fetchHistory(instrument, range, this.#abortController.signal);
              const written = await this.repository.replacePeriodHistory(alternate, range);
              if (written > 0) {
                this.#gapFill.histories++;
                this.#gapFill.lastSuccessAt = this.clock().toISOString();
              }
              if (hasPeriodCoverageGap([...retained, ...alternate], range, latestQuoteDate)) {
                return { fetched: true, error: null, fallbackError: "仍缺少部分周期的同口径数据" };
              }
            } catch (fallback) {
              return { fetched: true, error: null, fallbackError: publicFallbackHistoryError(fallback) };
            }
          }
        }
      } else {
        await this.repository.upsertCandles(candles);
      }
      return { fetched: true, error: null };
    } catch (error) {
      let fallbackError: string | undefined;
      if (this.supplemental && !this.#stopped) {
        try {
          const candles = await this.supplemental.fetchHistory(instrument, range, this.#abortController.signal);
          if (!candles.length) throw new Error("备用历史为空");
          if (range === "MONTH" || range === "YEAR") {
            const written = await this.repository.replacePeriodHistory(candles, range);
            if (written === 0) {
              return { fetched: false, error: errorMessage(error), fallbackError: "未找到可补齐的周期" };
            }
          } else {
            await this.repository.replaceHistoryWindow(candles);
          }
          this.#gapFill.histories++; this.#gapFill.lastSuccessAt = this.clock().toISOString();
          return { fetched: true, error: null };
        } catch (fallback) {
          fallbackError = publicFallbackHistoryError(fallback);
        }
      }
      // History availability is per instrument/range, not the full quote sweep status.
      return { fetched: false, error: errorMessage(error), fallbackError };
    }
  }

  async #loadOrderBook(
    instrumentId: string,
  ): Promise<OrderBookResult> {
    const instrument = this.repository.getInstrumentById(instrumentId);
    const quote = this.repository.getQuote(instrumentId);
    if (!instrument || !quote) {
      return { snapshot: null, error: "没有找到这只真实股票" };
    }
    this.touchInstrument(instrumentId, "DETAIL");

    try {
      let orderBook;
      try { orderBook = await this.provider.fetchOrderBook(
        instrument,
        this.#abortController.signal,
      ); } catch (error) {
        if (!this.supplemental || this.#stopped) throw error;
        orderBook = await this.supplemental.fetchOrderBook(instrument, this.#abortController.signal);
        this.#gapFill.orderBooks++; this.#gapFill.lastSuccessAt = this.clock().toISOString();
      }
      const snapshot: OrderBookSnapshot = {
        instrumentId,
        quoteCurrency: quote.quoteCurrency,
        mode: "REAL",
        asks: orderBook.asks.map((level) => ({
          price: level.price,
          quantity: level.quantity,
          orderCount: 0,
        })),
        bids: orderBook.bids.map((level) => ({
          price: level.price,
          quantity: level.quantity,
          orderCount: 0,
        })),
        updatedAt: orderBook.updatedAt,
        available: true,
        notice: orderBook.dataProvider === "TENCENT" ? "东方财富盘口暂缺，当前为腾讯完整五档快照" : undefined,
      };
      this.#orderBookCache.set(instrumentId, {
        snapshot,
        expiresAt: Date.now() + 5_000,
      });
      return { snapshot, error: null };
    } catch (error) {
      const message = errorMessage(error);
      this.#lastError = message;
      return { snapshot: null, error: message };
    }
  }

  async #runFullLoop(): Promise<void> {
    while (!this.#stopped) {
      const settings = this.#refreshEffectiveSettings();
      const started = Date.now();
      await this.#runSweep().catch(() => {
        const sweepId = this.#activeSweepId;
        const startedAt = this.#activeSweepStartedAt;
        this.#activeSweepId = null;
        this.#activeSweepStartedAt = null;
        if (!this.#stopped) {
          this.#lastError = "全量行情同步异常（SWEEP_ERROR）";
          if (sweepId) this.#publishSweepDiagnostic({
            event: "real_market_sweep",
            provider: "EASTMONEY_WEBGUEST",
            sweepId,
            startedAt,
            completedAt: this.clock().toISOString(),
            outcome: "error",
            errorCode: "SWEEP_ERROR",
          });
        }
      });
      const remaining = settings.fullSweepTargetMs - (Date.now() - started);
      if (!this.#stopped) {
        await abortableDelay(
          Math.max(MIN_FULL_SWEEP_COOLDOWN_MS, remaining),
          this.#abortController.signal,
        ).catch(() => undefined);
      }
    }
  }

  async #runSweep(): Promise<void> {
    const settings = this.#refreshEffectiveSettings();
    const sweepId = randomUUID();
    const startedAt = this.clock();
    this.#activeSweepId = sweepId;
    this.#activeSweepStartedAt = startedAt.toISOString();
    this.#lastError = null;
    const diagnostics = new RealMarketSweepPages(this.repository.getPageStates(), this.config.pageSize);
    const progress = new Map<StockMarket, MarketProgress>();
    // A usable page can still be incomplete. Only a consistent primary
    // membership scan can treat unseen instruments as no longer listed.
    const membership = new Map<StockMarket, { total: number; consistent: boolean; ids: Set<string> }>();
    const observeMembership = (page: ProviderPage) => {
      let coverage = membership.get(page.market);
      if (!coverage) {
        coverage = { total: page.providerTotal, consistent: page.page === 1, ids: new Set() };
        membership.set(page.market, coverage);
      }
      if (coverage.total !== page.providerTotal || page.items.length !== expectedPageRows(page)) {
        coverage.consistent = false;
      }
      for (const { instrument } of page.items) {
        if (coverage.ids.has(instrument.id)) coverage.consistent = false;
        coverage.ids.add(instrument.id);
      }
    };
    for (const market of REAL_MARKETS) {
      progress.set(market, emptyProgress());
    }
    this.#progress.clear();
    for (const [market, value] of progress) {
      this.#progress.set(market, value);
    }
    await this.repository.startSweep(
      sweepId,
      startedAt.toISOString(),
    );

    await Promise.all(
      REAL_MARKETS.map(async (market) => {
        const result = await this.#fetchFullPage(
          { market, page: 1 },
          sweepId,
        );
        diagnostics.record({ market, page: 1 }, result.failures, result.page !== null);
        const marketProgress = progress.get(market) ?? emptyProgress();

        if (result.page) {
          observeMembership(result.page);
          marketProgress.providerTotal = result.page.providerTotal;
          marketProgress.totalPages = Math.max(
            1,
            Math.ceil(
              result.page.providerTotal / this.config.pageSize,
            ),
          );
          marketProgress.completedPages = 1;
          marketProgress.instrumentRows = result.page.items.length;
          marketProgress.lastSuccessAt = result.page.receivedAt;
        } else {
          const cached = this.repository
            .getPageStates()
            .find(
              (state) =>
                state.market === market &&
                state.page === 1 &&
                state.pageSize === this.config.pageSize,
            );
          marketProgress.providerTotal = cached?.providerTotal ?? 0;
          marketProgress.totalPages = cached
            ? Math.max(
                1,
                Math.ceil(
                  cached.providerTotal / this.config.pageSize,
                ),
              )
            : 1;
          marketProgress.failedPages = 1;
        }
        progress.set(market, marketProgress);
        return { market, result };
      }),
    );
    await yieldToEventLoop();

    const descriptors: ProviderPageDescriptor[] = [];
    for (const market of REAL_MARKETS) {
      const totalPages = progress.get(market)?.totalPages ?? 1;
      for (let page = 2; page <= totalPages; page += 1) {
        descriptors.push({ market, page });
      }
    }
    const hotScores = await this.#collectPriorities().catch(() => new Map());
    this.#latestPriorities = hotScores;
    descriptors.sort(
      (left, right) =>
        pageScore(right, hotScores, this.repository) -
        pageScore(left, hotScores, this.repository),
    );

    for (
      let offset = 0;
      offset < descriptors.length && !this.#stopped;
      offset += settings.concurrency
    ) {
      const batch = descriptors.slice(
        offset,
        offset + settings.concurrency,
      );
      const results = await Promise.all(
        batch.map(async (descriptor) => ({
          descriptor,
          result: await this.#fetchFullPage(descriptor, sweepId),
        })),
      );

      for (const { descriptor, result } of results) {
        diagnostics.record(descriptor, result.failures, result.page !== null);
        const marketProgress =
          progress.get(descriptor.market) ?? emptyProgress();
        if (result.page) {
          observeMembership(result.page);
          marketProgress.completedPages += 1;
          marketProgress.instrumentRows += result.page.items.length;
          marketProgress.providerTotal = Math.max(
            marketProgress.providerTotal,
            result.page.providerTotal,
          );
          marketProgress.lastSuccessAt = latestIso(
            marketProgress.lastSuccessAt,
            result.page.receivedAt,
          );
        } else {
          marketProgress.failedPages += 1;
        }
        progress.set(descriptor.market, marketProgress);
      }

      await yieldToEventLoop();
    }

    const completedAt = this.clock();
    const durationMs = Math.max(
      0,
      completedAt.getTime() - startedAt.getTime(),
    );
    const totalPages = sumProgress(progress, "totalPages");
    const completedPages = sumProgress(progress, "completedPages");
    const failedPages = sumProgress(progress, "failedPages");
    const successfulMarkets = new Set(
      REAL_MARKETS.filter((market) => {
        const value = progress.get(market) ?? emptyProgress();
        const coverage = membership.get(market);
        return (
          value.failedPages === 0 &&
          value.completedPages === value.totalPages &&
          coverage?.consistent === true &&
          coverage.ids.size === coverage.total
        );
      }),
    );
    await this.repository.completeSweep(sweepId, {
      completedAt: completedAt.toISOString(),
      totalPages,
      completedPages,
      failedPages,
      instrumentRows: sumProgress(progress, "instrumentRows"),
      durationMs,
      successfulMarkets,
    });

    for (const [market, value] of progress) {
      this.#progress.set(market, value);
    }
    this.#lastCompletedSweepAt = completedAt.toISOString();
    this.#lastCompletedSweepDurationMs = durationMs;
    this.#lastSweepFailedPages = failedPages;
    this.#activeSweepId = null;
    this.#activeSweepStartedAt = null;
    this.#lastError =
      failedPages > 0
        ? `本轮有 ${failedPages}/${totalPages} 个全市场分片失败，已保留最后成功快照`
        : null;
    if (!this.#stopped) this.#publishSweepDiagnostic({
      event: "real_market_sweep",
      provider: "EASTMONEY_WEBGUEST",
      sweepId,
      startedAt: startedAt.toISOString(),
      completedAt: completedAt.toISOString(),
      outcome: failedPages > 0 ? "degraded" : "completed",
      durationMs,
      totalPages,
      completedPages,
      failedPages,
      retriedPages: diagnostics.retriedPages,
      recoveredPages: diagnostics.recoveredPages,
      failedPageSamples: diagnostics.failedPageSamples,
      recoveredPageSamples: diagnostics.recoveredPageSamples,
      markets: REAL_MARKETS.map(market => {
        const { totalPages, completedPages, failedPages, lastSuccessAt } = progress.get(market) ?? emptyProgress();
        return { market, totalPages, completedPages, failedPages, lastSuccessAt, membershipComplete: successfulMarkets.has(market) };
      }),
    });
  }

  #publishSweepDiagnostic(diagnostic: RealMarketSweepDiagnostic): void {
    try {
      this.reportSweep?.(diagnostic);
    } catch {
      // A logging failure must not change synchronization or persisted snapshots.
    }
  }

  async #fetchFullPage(
    descriptor: ProviderPageDescriptor,
    sweepId: string,
  ): Promise<{ page: ProviderPage | null; failures: SweepFailureReason[] }> {
    let lastError = "未知错误";
    const failures: SweepFailureReason[] = [];
    for (let attempt = 1; attempt <= 3 && !this.#stopped; attempt += 1) {
      let stage: SweepFailureReason["stage"] = "fetch";
      try {
        const page = await this.#fetchRawPage(descriptor);
        stage = "write";
        const hotIds = this.#hotIdsForPage(descriptor);
        await this.#enqueuePageWrite(async () => {
          await this.repository.upsertProviderPage(
            page,
            sweepId,
            hotIds,
          );
          this.#emitPage(page);
        });
        await this.#repairQuoteGaps(descriptor, page);
        return { page, failures };
      } catch (error) {
        lastError = errorMessage(error);
        failures.push(sweepFailureReason(error, stage));
        if (attempt < 3) {
          await abortableDelay(
            attempt * 250,
            this.#abortController.signal,
          ).catch(() => undefined);
        }
      }
    }

    await this.repository.recordPageFailure(
      descriptor.market,
      descriptor.page,
      this.config.pageSize,
      lastError,
      this.clock().toISOString(),
    );
    await this.#repairQuoteGaps(descriptor);
    return { page: null, failures };
  }

  async #refreshHotPages(): Promise<void> {
    if (
      this.#hotRoundRunning ||
      this.#stopped ||
      !this.config.enabled
    ) {
      return;
    }
    this.#hotRoundRunning = true;

    try {
      const settings = this.#refreshEffectiveSettings();
      const priorities = await this.#collectPriorities();
      this.#latestPriorities = priorities;
      const pages = new Map<
        string,
        {
          descriptor: ProviderPageDescriptor;
          score: number;
          instrumentIds: Set<string>;
        }
      >();
      for (const [instrumentId, score] of priorities) {
        const sourcePage = this.repository.getSourcePage(instrumentId);
        if (!sourcePage) {
          continue;
        }
        const key = descriptorKey(sourcePage);
        const entry = pages.get(key) ?? {
          descriptor: sourcePage,
          score: 0,
          instrumentIds: new Set<string>(),
        };
        entry.score += score;
        entry.instrumentIds.add(instrumentId);
        pages.set(key, entry);
      }
      const selected = [...pages.values()]
        .sort((left, right) => right.score - left.score)
        .slice(0, settings.hotPagesPerRound);
      this.#hotPageCount = selected.length;

      for (
        let offset = 0;
        offset < selected.length && !this.#stopped;
        offset += settings.concurrency
      ) {
        const batch = selected.slice(
          offset,
          offset + settings.concurrency,
        );
        await Promise.allSettled(
          batch.map(async ({ descriptor, instrumentIds }) => {
            const latestState = this.repository
              .getPageStates()
              .find(
                (state) =>
                  state.market === descriptor.market &&
                  state.page === descriptor.page &&
                  state.pageSize === this.config.pageSize,
              );
            if (
              latestState?.lastSuccessAt &&
              Date.now() -
                new Date(latestState.lastSuccessAt).getTime() <
                settings.hotRefreshIntervalMs * 0.75
            ) {
              return;
            }

            try {
              const page = await this.#fetchRawPage(descriptor);
              await this.#enqueuePageWrite(async () => {
                await this.repository.upsertProviderPage(
                  page,
                  null,
                  instrumentIds,
                );
                this.#emitPage(page);
              });
              await this.#repairQuoteGaps(descriptor, page, instrumentIds);
            } catch (error) {
              await this.repository.recordPageFailure(
                descriptor.market,
                descriptor.page,
                this.config.pageSize,
                errorMessage(error),
                this.clock().toISOString(),
              );
              await this.#repairQuoteGaps(descriptor, undefined, instrumentIds);
            }
          }),
        );
        await yieldToEventLoop();
      }
    } finally {
      this.#hotRoundRunning = false;
    }
  }

  #enqueuePageWrite(work: () => Promise<void>): Promise<void> {
    const operation = this.#writeQueue.then(async () => {
      try {
        await work();
      } finally {
        await yieldToEventLoop();
      }
    });
    this.#writeQueue = operation.catch(() => undefined);
    return operation;
  }

  async #repairQuoteGaps(
    descriptor: ProviderPageDescriptor,
    primary?: ProviderPage,
    onlyIds?: ReadonlySet<string>,
  ): Promise<void> {
    if (!this.supplemental || this.#stopped) return;
    const startedAt = this.clock();
    const isActive = isMarketTradingTime(descriptor.market, startedAt);
    const maxAgeMs = this.#quoteSourceAgeLimit(isActive);
    const candidates = new Map<string, RealInstrumentRecord>();
    const add = (instrument: RealInstrumentRecord) => {
      if (!onlyIds || onlyIds.has(instrument.id)) candidates.set(instrument.id, instrument);
    };
    if (primary) {
      for (const { instrument, quote } of primary.items) {
        // Valid-but-stale rows only expand fallback for active-session hot IDs.
        // The actual freshness gate below uses the committed repository state.
        if (!quote || (onlyIds && isActive)) add(instrument);
      }
      if (primary.items.length < expectedPageRows(primary)) {
        const present = new Set(primary.items.map(({ instrument }) => instrument.id));
        for (const instrument of this.repository.listInstrumentsForPage(descriptor.market, descriptor.page)) {
          if (!present.has(instrument.id)) add(instrument);
        }
      }
    } else {
      for (const instrument of this.repository.listInstrumentsForPage(descriptor.market, descriptor.page)) add(instrument);
    }
    const requested = new Map([...candidates].filter(([id, instrument]) =>
      !isFreshQuote(this.repository.getQuote(id), instrument, startedAt.getTime(), maxAgeMs)));
    if (!requested.size) return;

    try {
      const quotes = await this.supplemental.fetchQuotes([...requested.values()], this.#abortController.signal);
      if (this.#stopped) return;
      await this.#enqueuePageWrite(async () => {
        if (this.#stopped) return;
        const now = this.clock();
        const time = now.getTime();
        const currentMaxAgeMs = this.#quoteSourceAgeLimit(isMarketTradingTime(descriptor.market, now));
        const selected = new Map<string, { instrument: RealInstrumentRecord; quote: RealQuoteRecord }>();
        for (const quote of quotes) {
          const instrument = requested.get(quote.instrumentId);
          if (!instrument || (quote.dataProvider !== "TENCENT" && quote.dataProvider !== "SINA") ||
              !isFreshQuote(quote, instrument, time, currentMaxAgeMs)) continue;
          const sourceTime = canonicalQuoteTime(quote.updatedAt);
          const receivedTime = canonicalQuoteTime(quote.receivedAt);
          if (sourceTime === null || receivedTime === null || receivedTime < sourceTime || receivedTime > time) continue;

          // Another page may commit during the supplemental call. Never replace
          // any fresh quote, or commit data no newer than the current source time.
          const current = this.repository.getQuote(instrument.id);
          if (isFreshQuote(current, instrument, time, currentMaxAgeMs)) continue;
          if (current && current.sourceTimestampKnown !== false) {
            const currentTime = canonicalQuoteTime(current.updatedAt);
            if (currentTime === null || sourceTime <= currentTime) continue;
          }
          const previous = selected.get(instrument.id);
          if (!previous || quote.updatedAt > previous.quote.updatedAt) selected.set(instrument.id, { instrument, quote });
        }
        if (!selected.size) return;
        const page: ProviderPage = {
          ...descriptor,
          pageSize: this.config.pageSize,
          providerTotal: 0,
          durationMs: 0,
          receivedAt: now.toISOString(),
          items: [...selected.values()],
        };
        await this.repository.upsertProviderPage(page, null, onlyIds ?? this.#hotIdsForPage(descriptor), true);
        this.#gapFill.quotes += page.items.length;
        this.#gapFill.lastSuccessAt = page.receivedAt;
        this.#emitPage(page);
      });
    } catch { /* 分片失败状态由主流程保留，备用失败不清空最后成功行情。 */ }
  }

  #quoteSourceAgeLimit(isActive: boolean): number {
    return isActive ? this.config.quoteMaximumReceiveAgeMs : this.config.quoteMaximumReceiveAgeOffHoursMs;
  }

  #scheduleHotRefresh(delayMs: number): void {
    this.#hotTimer = setTimeout(() => {
      this.#hotTimer = undefined;
      if (this.#stopped || !this.#running) {
        return;
      }
      void this.#refreshHotPages()
        .catch((error: unknown) => {
          if (!this.#stopped && this.#running) {
            this.#lastError = errorMessage(error);
          }
        })
        .finally(() => {
          if (!this.#stopped && this.#running) {
            this.#scheduleHotRefresh(
              this.#refreshEffectiveSettings().hotRefreshIntervalMs,
            );
          }
        })
        .catch((error: unknown) => {
          if (!this.#stopped && this.#running) {
            this.#lastError = errorMessage(error);
            this.#scheduleHotRefresh(
              this.#effectiveSettings.hotRefreshIntervalMs,
            );
          }
        });
    }, delayMs);
    this.#hotTimer.unref?.();
  }

  #refreshEffectiveSettings() {
    const dynamic = this.runtimeSettingsSource?.() ?? {};
    this.#effectiveSettings = {
      concurrency: Math.max(
        1,
        Math.round(dynamic.concurrency ?? this.config.concurrency),
      ),
      hotRefreshIntervalMs: Math.max(
        500,
        Math.round(
          dynamic.hotRefreshIntervalMs ?? this.config.hotRefreshIntervalMs,
        ),
      ),
      hotPagesPerRound: Math.max(
        1,
        Math.round(
          dynamic.hotPagesPerRound ?? this.config.hotPagesPerRound,
        ),
      ),
      fullSweepTargetMs: Math.max(
        5_000,
        Math.round(
          dynamic.fullSweepTargetMs ?? this.config.fullSweepTargetMs,
        ),
      ),
    };
    return this.#effectiveSettings;
  }

  async #fetchRawPage(
    descriptor: ProviderPageDescriptor,
  ): Promise<ProviderPage> {
    const key = descriptorKey(descriptor);
    const existing = this.#inFlightFetches.get(key);
    if (existing) {
      return existing;
    }
    const request = this.provider
      .fetchPage(
        descriptor.market,
        descriptor.page,
        this.#abortController.signal,
      )
      .finally(() => this.#inFlightFetches.delete(key));
    this.#inFlightFetches.set(key, request);
    return request;
  }

  async #collectPriorities(): Promise<Map<string, number>> {
    const priorities = await this.prioritySource();
    const held = await this.repository.listHeldInstrumentIds();
    for (const instrumentId of held) {
      priorities.set(
        instrumentId,
        (priorities.get(instrumentId) ?? 0) + HELD_PRIORITY_SCORE,
      );
    }
    const now = Date.now();
    for (const [instrumentId, priority] of this.#viewPriorities) {
      if (priority.expiresAt <= now) {
        this.#viewPriorities.delete(instrumentId);
        continue;
      }
      priorities.set(
        instrumentId,
        (priorities.get(instrumentId) ?? 0) + priority.score,
      );
    }
    return priorities;
  }

  #hotIdsForPage(
    descriptor: ProviderPageDescriptor,
  ): Set<string> {
    return new Set(
      [...this.#latestPriorities.keys()].filter((instrumentId) => {
        const sourcePage = this.repository.getSourcePage(instrumentId);
        return (
          sourcePage?.market === descriptor.market &&
          sourcePage.page === descriptor.page
        );
      }),
    );
  }

  #emitPage(page: ProviderPage): void {
    if (!this.#listeners.size) return;
    const quotes: Quote[] = [];
    const emittedInstrumentIds = new Set<string>();
    for (const { quote: incoming } of page.items) {
      if (!incoming || emittedInstrumentIds.has(incoming.instrumentId)) continue;
      emittedInstrumentIds.add(incoming.instrumentId);
      // An older page can finish after a supplemental quote or a newer sweep.
      // Only publish the committed row, and skip updates the repository rejected.
      const quote = this.repository.getQuote(incoming.instrumentId);
      if (!quote || quote.updatedAt !== incoming.updatedAt || quote.receivedAt !== incoming.receivedAt ||
          quote.sourceTimestampKnown !== incoming.sourceTimestampKnown ||
          (quote.dataProvider ?? "EASTMONEY") !== (incoming.dataProvider ?? "EASTMONEY")) continue;
      quotes.push({
        dataProvider: quote.dataProvider ?? "EASTMONEY",
        instrumentId: quote.instrumentId,
        symbol: quote.symbol,
        market: quote.market,
        quoteCurrency: quote.quoteCurrency,
        currentPrice: quote.currentPrice,
        previousClose: quote.previousClose,
        openPrice: quote.openPrice,
        highPrice: quote.highPrice,
        lowPrice: quote.lowPrice,
        volume: quote.volume,
        changeAmount: quote.changeAmount,
        changePercent: quote.changePercent,
        updatedAt: quote.updatedAt,
        sourceTimestampKnown: quote.sourceTimestampKnown,
        receivedAt: quote.receivedAt,
      });
    }
    if (quotes.length === 0) {
      return;
    }
    for (const listener of this.#listeners) {
      listener(quotes);
    }
  }
}

const CN_DATE_FORMAT = new Intl.DateTimeFormat("sv-SE", {
  timeZone: "Asia/Shanghai", year: "numeric", month: "2-digit", day: "2-digit",
});

function hasPeriodCoverageGap(
  candles: ReadonlyArray<{ time: string }>,
  range: "MONTH" | "YEAR",
  latestQuoteDate?: string,
): boolean {
  function period(time: string): number {
    const date = new Date(time);
    const year = date.getUTCFullYear();
    return range === "YEAR" ? year : year * 12 + date.getUTCMonth();
  }
  const observed = new Set(candles.map(candle => period(candle.time)).filter(Number.isInteger));
  if (!observed.size) return true;
  const earliest = Math.min(...observed);
  const quotePeriod = latestQuoteDate ? period(latestQuoteDate) : earliest;
  const latest = Math.max(...observed, quotePeriod);
  const limit = range === "YEAR" ? 20 : 60;
  // Do not presume an IPO or incomplete source traded before the oldest known candle.
  for (let key = Math.max(earliest, latest - limit + 1); key <= latest; key += 1) {
    if (!observed.has(key)) return true;
  }
  return false;
}

export interface HistoryResult {
  fetched: boolean;
  error: string | null;
  fallbackError?: string;
}

function publicFallbackHistoryError(error: unknown): string {
  const message = errorMessage(error);
  if (/暂不支持/.test(message)) return "不支持此市场或周期";
  if (/冷却中/.test(message)) return "暂时冷却中";
  const status = message.match(/备用接口 HTTP ([1-5]\d{2})\b/)?.[1];
  if (status) return `HTTP ${status}`;
  if (error instanceof Error && error.name === "TimeoutError") return "请求超时";
  if (/前复权|覆盖|月份|完整|有效|历史为空|空响应/.test(message)) return "没有可验证的同口径数据";
  return "请求或数据校验失败";
}

export interface OrderBookResult {
  snapshot: OrderBookSnapshot | null;
  error: string | null;
}

function canonicalQuoteTime(value: string): number | null {
  const time = Date.parse(value);
  return Number.isFinite(time) && new Date(time).toISOString() === value ? time : null;
}

function isFreshQuote(
  quote: RealQuoteRecord | undefined,
  instrument: RealInstrumentRecord,
  nowMs: number,
  maxAgeMs: number,
): boolean {
  if (!quote || quote.sourceTimestampKnown === false || quote.instrumentId !== instrument.id || quote.symbol !== instrument.symbol ||
      quote.market !== instrument.market || quote.quoteCurrency !== instrument.quoteCurrency) return false;
  const sourceTime = canonicalQuoteTime(quote.updatedAt);
  if (sourceTime === null || sourceTime > nowMs || nowMs - sourceTime > maxAgeMs) return false;
  return validSnapshotPrices(quote.openPrice, quote.currentPrice, quote.highPrice, quote.lowPrice, quote.previousClose) &&
    validSnapshotPrices(quote.rawOpenPrice, quote.rawCurrentPrice, quote.rawHighPrice, quote.rawLowPrice, quote.rawPreviousClose) &&
    [quote.volume, quote.amount].every(value => Number.isFinite(value) && value >= 0) &&
    [quote.changeAmount, quote.changePercent].every(Number.isFinite);
}

function validSnapshotPrices(open: number, current: number, high: number, low: number, previousClose: number): boolean {
  return [open, current, high, low, previousClose].every(value => Number.isFinite(value) && value > 0) &&
    high >= Math.max(open, current) && low <= Math.min(open, current);
}

function emptyProgress(): MarketProgress {
  return {
    providerTotal: 0,
    totalPages: 0,
    completedPages: 0,
    failedPages: 0,
    instrumentRows: 0,
    lastSuccessAt: null,
  };
}

function expectedPageRows(page: ProviderPage): number {
  return Math.min(page.pageSize, Math.max(0, page.providerTotal - (page.page - 1) * page.pageSize));
}

function descriptorKey(descriptor: ProviderPageDescriptor): string {
  return `${descriptor.market}:${descriptor.page}`;
}

function pageScore(
  descriptor: ProviderPageDescriptor,
  priorities: ReadonlyMap<string, number>,
  repository: RealMarketRepository,
): number {
  let total = 0;
  for (const [instrumentId, score] of priorities) {
    const sourcePage = repository.getSourcePage(instrumentId);
    if (
      sourcePage?.market === descriptor.market &&
      sourcePage.page === descriptor.page
    ) {
      total += score;
    }
  }
  return total;
}

function sumProgress(
  progress: ReadonlyMap<StockMarket, MarketProgress>,
  key:
    | "totalPages"
    | "completedPages"
    | "failedPages"
    | "instrumentRows",
): number {
  let total = 0;
  for (const value of progress.values()) {
    total += value[key];
  }
  return total;
}

function latestIso(
  left: string | null,
  right: string | null,
): string | null {
  if (!left) {
    return right;
  }
  if (!right) {
    return left;
  }
  return left > right ? left : right;
}

function abortableDelay(
  milliseconds: number,
  signal: AbortSignal,
): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(new Error("ABORTED"));
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      reject(new Error("ABORTED"));
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, milliseconds);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

function yieldToEventLoop(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
