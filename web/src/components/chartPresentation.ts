import type { ChartSeries, StockMarket } from "@gupiaomoniqi/shared";

const zones: Record<StockMarket, string> = {
  CN: "Asia/Shanghai",
  HK: "Asia/Hong_Kong",
  US: "America/New_York",
  UK: "Europe/London",
};

export function chartZone(market?: StockMarket) {
  return market ? zones[market] : Intl.DateTimeFormat().resolvedOptions().timeZone;
}

const formatters = new Map<string, { day: Intl.DateTimeFormat; time: Intl.DateTimeFormat }>();

function dateFormats(zone: string) {
  const cached = formatters.get(zone);
  if (cached) return cached;
  const result = {
    day: new Intl.DateTimeFormat("en-US", { timeZone: zone, year: "numeric", month: "2-digit", day: "2-digit" }),
    time: new Intl.DateTimeFormat("en-GB", { timeZone: zone, hour: "2-digit", minute: "2-digit", hourCycle: "h23" }),
  };
  formatters.set(zone, result);
  return result;
}

function instant(value?: string) {
  return value && /T.*(?:Z|[+-]\d{2}:\d{2})$/.test(value) ? Date.parse(value) : NaN;
}

export function tradingDay(value: string | undefined, zone: string): string | undefined {
  const at = instant(value);
  if (!Number.isFinite(at)) return undefined;
  const parts = dateFormats(zone).day.formatToParts(at);
  const part = (type: Intl.DateTimeFormatPartTypes) => parts.find((p) => p.type === type)?.value;
  return [part("year"), part("month"), part("day")].join("-");
}

export function chartTimeLabel(value: string, range: ChartSeries["range"], zone: string): string {
  if (range === "INTRADAY") {
    const at = instant(value);
    return Number.isFinite(at) ? dateFormats(zone).time.format(at) : "—";
  }
  const date = value.slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return "—";
  const at = new Date(date + "T00:00:00Z");
  if (!Number.isFinite(at.getTime()) || at.toISOString().slice(0, 10) !== date) return "—";
  return range === "YEAR" ? date.slice(0, 4) : range === "MONTH" ? date.slice(0, 7) : date;
}

export function chartSession(series: ChartSeries, zone: string, quoteTime?: string) {
  if (series.range !== "INTRADAY") return { series, session: undefined };
  const sorted = series.candles
    .map((candle) => ({ candle, at: instant(candle.time) }))
    .filter(({ at }) => Number.isFinite(at))
    .sort((a, b) => a.at - b.at);
  const session = tradingDay(sorted.at(-1)?.candle.time, zone);
  const candles = session
    ? sorted.filter(({ candle }) => tradingDay(candle.time, zone) === session).map(({ candle }) => candle)
    : [];
  const ref = series.referencePrice;
  return {
    series: {
      ...series,
      candles,
      coverageStart: candles[0]?.time ?? null,
      referencePrice: session && session === tradingDay(quoteTime, zone) && Number.isFinite(ref) && ref! > 0
        ? ref
        : undefined,
    },
    session,
  };
}

export function chartSlots(times: string[], range: ChartSeries["range"], left: number, right: number) {
  const count = times.length;
  if (!count) return { centers: [], occupiedEnd: left, slot: 0 };
  const size = right - left;
  const slot = range === "MONTH" || range === "YEAR" ? Math.min(size / count, 30) : size / count;
  const centers = times.map((_, index) => left + (index + .5) * slot);
  if (range === "INTRADAY" && count > 1) {
    const ts = times.map((time) => instant(time));
    const span = ts[count - 1]! - ts[0]!;
    if (ts.every((at, i) => Number.isFinite(at) && (i === 0 || at > ts[i - 1]!)) && span > 0) {
      return { centers: ts.map((at) => left + slot / 2 + (at - ts[0]!) / span * (size - slot)), occupiedEnd: right, slot };
    }
  }
  return { centers, occupiedEnd: left + slot * count, slot };
}

export function chartHitIndex(centers: number[], x: number, left: number, occupiedEnd: number): number | null {
  if (!centers.length || x < left || x > occupiedEnd || !Number.isFinite(x)) return null;
  let best = 0;
  for (let index = 1; index < centers.length; index++) {
    if (Math.abs(centers[index]! - x) < Math.abs(centers[best]! - x)) best = index;
  }
  return best;
}
