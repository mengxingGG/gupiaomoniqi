import type {
  Candle,
  CandleInterval,
  ChartRange,
  ChartSeries,
  OrderBookSnapshot,
  StockMarket,
} from "@gupiaomoniqi/shared";
import { RealMarketRepository } from "./RealMarketRepository.js";
import { RealMarketRuntime, type HistoryResult } from "./RealMarketRuntime.js";
import type { ProviderCandle } from "./types.js";

export class RealMarketDetailService {
  readonly #lastHistoryAttempt = new Map<string, {
    at: number;
    result?: HistoryResult;
    pending?: Promise<HistoryResult>;
  }>();

  constructor(
    private readonly repository: RealMarketRepository,
    private readonly runtime: RealMarketRuntime,
  ) {}

  async getChart(
    instrumentId: string,
    range: ChartRange,
  ): Promise<ChartSeries | undefined> {
    const instrument =
      this.repository.getInstrumentById(instrumentId);
    const quote = this.repository.getQuote(instrumentId);
    if (!instrument) {
      return undefined;
    }

    this.runtime.touchInstrument(instrumentId, "DETAIL");
    const key = `${instrumentId}:${range}`;
    const now = Date.now();
    let attempt = this.#lastHistoryAttempt.get(key);
    const incomplete = Boolean(attempt?.result?.error || attempt?.result?.fallbackError);
    // Retry only this instrument/range on demand. Missing history must not wait
    // a full hour, and concurrent viewers must not fan out upstream requests.
    const minimumRetryMs = range === "INTRADAY" ? 60_000 : incomplete ? 2 * 60_000 : 60 * 60_000;
    if (!attempt?.pending && (!attempt || now - attempt.at >= minimumRetryMs)) {
      const next: NonNullable<typeof attempt> = { at: now };
      next.pending = this.runtime.ensureHistory(instrumentId, range)
        .then(result => (next.result = result))
        .finally(() => { next.pending = undefined; });
      this.#lastHistoryAttempt.set(key, next);
      attempt = next;
    }
    const result = attempt?.pending ? await attempt.pending : attempt?.result;
    const providerError = result?.error;
    const fallbackError = result?.fallbackError;

    const source = await this.repository.listCandles(
      instrumentId,
      intervalForRange(range),
      limitForRange(range),
    );
    const latest = range === "MONTH" || range === "YEAR"
      ? deduplicateLongPeriods(source, range)
      : source.slice(-limitForRange(range));
    const session = range === "INTRADAY"
      ? currentIntradayWindow(latest, instrument.market)
      : latest;
    const selected = range === "INTRADAY" && session.some(isProviderHistory)
      ? session.filter(isProviderHistory)
      : session;
    const hasProviderHistory = selected.some(isProviderHistory);
    const hasSnapshots = selected.some(candle => !isProviderHistory(candle));
    const usesTencent = selected.some(candle => candle.source === "REAL_TENCENT_HISTORY");
    const referencePrice = quote && (range !== "INTRADAY" || (
      quote.sourceTimestampKnown !== false && selected.length > 0 &&
        marketDate(selected.at(-1)!.time, instrument.market) === marketDate(quote.updatedAt, instrument.market)
    )) ? quote.previousClose : undefined;
    const summarizedError = providerError
      ? summarizeHistoryError(providerError) + (fallbackError ? `；备用行情：${fallbackError}` : "")
      : null;
    let notice: string | null = null;
    if (selected.length === 0) {
      notice = summarizedError
        ? `历史接口暂不可用：${summarizedError}`
        : "该市场暂未返回历史数据；系统不会生成虚假 K 线";
    } else if (!hasProviderHistory) {
      notice = "当前仅展示本地记录的报价快照，非完整历史" +
        (summarizedError ? `：${summarizedError}` : "。");
    } else if (summarizedError) {
      notice = `历史更新失败，当前展示上次保留的数据：${summarizedError}`;
    } else if (hasSnapshots) {
      notice = "部分周期仅有报价快照，与供应商历史的价格口径可能不同。";
    } else if (usesTencent) {
      if (range === "YEAR") {
        notice = "部分年份使用腾讯前复权月 K 聚合；东财已有年份优先，缺少覆盖的年份不补造。";
        if (selected.some(candle => candle.source === "REAL_TENCENT_HISTORY" && candle.isPartial)) {
          notice += "本年只统计已有的连续月线，未覆盖的月份不计入。";
        }
      } else {
        notice = range === "INTRADAY"
          ? "东方财富分时历史暂缺，当前展示腾讯分钟历史。"
          : "东方财富历史暂缺，当前展示腾讯前复权历史。";
      }
    }
    if (fallbackError && !summarizedError) {
      notice = (notice ?? "") + `${range === "YEAR" ? "年" : "月"} K 覆盖不完整；备用行情：${fallbackError}。`;
    }

    return {
      instrumentId,
      range,
      mode: "REAL",
      source: "REAL_MARKET_RECORDED",
      candles: selected.map(toPublicCandle),
      coverageStart: selected[0]?.time ?? null,
      updatedAt: selected.at(-1)?.updatedAt ?? quote?.receivedAt ?? instrument.sourceUpdatedAt,
      referencePrice,
      complete: hasProviderHistory && !hasSnapshots && !summarizedError && !fallbackError &&
        !(range === "YEAR" && usesTencent && selected.length < limitForRange(range)),
      notice: notice ?? undefined,
    };
  }

  async getOrderBook(
    instrumentId: string,
  ): Promise<OrderBookSnapshot | undefined> {
    const instrument =
      this.repository.getInstrumentById(instrumentId);
    const quote = this.repository.getQuote(instrumentId);
    if (!instrument || !quote) {
      return undefined;
    }
    this.runtime.touchInstrument(instrumentId, "DETAIL");
    const result = await this.runtime.fetchOrderBook(instrumentId);
    if (result.snapshot) {
      return result.snapshot;
    }
    return {
      instrumentId,
      quoteCurrency: quote.quoteCurrency,
      mode: "REAL",
      asks: [],
      bids: [],
      updatedAt: quote.receivedAt,
      available: false,
      notice:
        result.error
          ? `真实盘口接口暂不可用：${summarizeHistoryError(result.error)}`
          : "当前没有可验证的真实五档盘口，系统不会用随机数据伪造。",
    };
  }
}

const MARKET_DATES: Record<StockMarket, Intl.DateTimeFormat> = {
  CN: marketDateFormatter("Asia/Shanghai"),
  HK: marketDateFormatter("Asia/Hong_Kong"),
  US: marketDateFormatter("America/New_York"),
  UK: marketDateFormatter("Europe/London"),
};

function marketDateFormatter(timeZone: string): Intl.DateTimeFormat {
  return new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" });
}

function currentIntradayWindow(candles: ProviderCandle[], market: StockMarket): ProviderCandle[] {
  const last = candles.at(-1);
  if (!last) return [];
  const date = marketDate(last.time, market);
  return candles.filter(candle => marketDate(candle.time, market) === date);
}

function marketDate(time: string, market: StockMarket): string {
  const date = new Date(time);
  return Number.isFinite(date.getTime()) ? MARKET_DATES[market].format(date) : "";
}

function isProviderHistory(candle: ProviderCandle): boolean {
  return candle.source === "REAL_PROVIDER_HISTORY" || candle.source === "REAL_TENCENT_HISTORY";
}

function deduplicateLongPeriods(candles: ProviderCandle[], range: "MONTH" | "YEAR"): ProviderCandle[] {
  const byPeriod = new Map<string, ProviderCandle>();
  const length = range === "MONTH" ? 7 : 4;
  const priority = (candle: ProviderCandle) => candle.source === "REAL_PROVIDER_HISTORY" ? 2
    : candle.source === "REAL_TENCENT_HISTORY" ? 1 : 0;
  for (const candle of candles) {
    const key = candle.time.slice(0, length);
    const previous = byPeriod.get(key);
    if (!previous || priority(candle) > priority(previous) ||
        priority(candle) === priority(previous) && candle.updatedAt >= previous.updatedAt) {
      byPeriod.set(key, candle);
    }
  }
  return [...byPeriod.values()];
}

function toPublicCandle(candle: ProviderCandle): Candle {
  const {
    instrumentId: _instrumentId,
    interval: _interval,
    updatedAt: _updatedAt,
    ...publicCandle
  } = candle;
  return publicCandle;
}

function intervalForRange(range: ChartRange): CandleInterval {
  return range === "INTRADAY"
    ? "MINUTE"
    : range === "DAY"
      ? "DAY"
      : range === "MONTH"
        ? "MONTH"
        : "YEAR";
}

function limitForRange(range: ChartRange): number {
  return range === "INTRADAY"
    ? 390
    : range === "DAY"
      ? 120
      : range === "MONTH"
        ? 60
        : 20;
}

function summarizeHistoryError(error: string): string {
  const normalized = error.replace(/\r/g, "").trim();
  const remoteDisconnected = normalized.match(
    /Remote end closed connection without response/i,
  )?.[0];
  if (remoteDisconnected) {
    return `兼容请求失败：${remoteDisconnected}`;
  }
  const lines = normalized
    .split("\n")
    .map((line) => line.trim())
    .filter(
      (line) =>
        line.length > 0 &&
        !line.startsWith("Traceback") &&
        !line.startsWith("File ") &&
        !line.startsWith("Error in sys.excepthook") &&
        !line.includes("apport_python_hook.py") &&
        !line.startsWith("Original exception was"),
    );
  return (lines[0] ?? "历史数据暂时不可用").slice(0, 180);
}
