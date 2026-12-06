import type { Candle, ChartRange, ChartSeries } from "@gupiaomoniqi/shared";

export function testBar(time: string, index = 0, averagePrice?: number): Candle {
  const open = 20 + index * .4;
  const close = open + [0.5, -0.35, 0][index % 3]!;
  return {
    time, open, close, high: Math.max(open, close) + .15, low: Math.min(open, close) - .12,
    volume: 100_000 + 937 * index, averagePrice, source: "REAL_PROVIDER_HISTORY", isPartial: false,
  };
}

export function testSeries(range: ChartRange, candles: Candle[], referencePrice?: number): ChartSeries {
  return {
    instrumentId: "fixture-cn-600900",
    mode: "REAL",
    range,
    source: "REAL_MARKET_RECORDED",
    candles,
    referencePrice,
    coverageStart: candles[0]?.time ?? null,
    updatedAt: "2026-12-04T01:59:00Z",
  };
}

export function sampleMinutes() {
  return [
    testBar("2026-12-03T01:30:00Z", 90),
    ...Array.from({ length: 24 }, (_, i) =>
      testBar(new Date(Date.UTC(2026, 11, 4, 1, 30 + i)).toISOString(), i, i >= 2 && i <= 8 ? 20.4 + .32 * i : undefined)),
  ];
}

export function sampleYears() {
  return Array.from({ length: 4 }, (_, i) => ({
    ...testBar(String(2023 + i) + "-01-01", i),
    isPartial: i === 3,
  }));
}
