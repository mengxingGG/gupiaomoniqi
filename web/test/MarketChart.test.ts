import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { MarketChart } from "../src/components/MarketChart";
import { chartHitIndex, chartSession, chartSlots, chartTimeLabel, chartZone } from "../src/components/chartPresentation";
import { sampleMinutes, sampleYears, testBar, testSeries } from "./chartFixtures";

describe("Web chart parity", () => {
  it("uses market timezone and does not shift historical bucket labels", () => {
    const zone = chartZone("US");
    expect(chartTimeLabel("2026-11-03T14:30:00Z", "INTRADAY", zone)).toBe("09:30");
    expect(chartTimeLabel("2026-01-01T00:00:00Z", "DAY", zone)).toBe("2026-01-01");
    expect(chartTimeLabel("2026-01-01T00:00:00Z", "MONTH", zone)).toBe("2026-01");
    expect(chartTimeLabel("2026-01-01T00:00:00Z", "YEAR", zone)).toBe("2026");
    expect(chartTimeLabel("2026-02-30", "YEAR", zone)).toBe("—");
  });

  it("selects the latest exchange date and suppresses mismatched references", () => {
    const data = testSeries("INTRADAY", sampleMinutes(), 20);
    const zone = chartZone("CN");
    const session = chartSession(data, zone, "2026-12-04T01:53:00Z");
    expect(session.session).toBe("2026-12-04");
    expect(session.series.candles).toHaveLength(24);
    expect(session.series.coverageStart).toBe("2026-12-04T01:30:00.000Z");
    expect(session.series.referencePrice).toBe(20);
    expect(chartSession(data, zone, "2026-12-03T01:53:00Z").series.referencePrice).toBeUndefined();
    expect(chartSession(data, zone).series.referencePrice).toBeUndefined();
    expect(chartSession(testSeries("INTRADAY", [testBar("bad")]), zone).series.candles).toEqual([]);
  });

  it("keeps candle centers, volume candles and hit targets in a shared occupied range", () => {
    for (const range of ["MONTH", "YEAR"] as const) {
      const { centers, occupiedEnd } = chartSlots(sampleYears().map((c) => c.time), range, 58, 902);
      expect(centers).toEqual([73, 103, 133, 163]);
      expect(chartHitIndex(centers, centers[3]!, 58, occupiedEnd)).toBe(3);
      expect(chartHitIndex(centers, 177, 58, occupiedEnd)).toBe(3);
      expect(chartHitIndex(centers, 179, 58, occupiedEnd)).toBeNull();
      expect(chartHitIndex(centers, 901, 58, occupiedEnd)).toBeNull();
    }
    const day = chartSlots(Array.from({ length: 40 }, () => ""), "DAY", 58, 902);
    expect(chartHitIndex(day.centers, 901, 58, day.occupiedEnd)).toBe(39);
    const minute = chartSlots(["2026-12-04T01:30:00Z", "2026-12-04T01:31:00Z", "2026-12-04T01:35:00Z"], "INTRADAY", 0, 300);
    expect(minute.centers).toEqual([50, 90, 250]);
    expect(chartHitIndex(minute.centers, 94, 0, minute.occupiedEnd)).toBe(1);
  });

  it("renders actual OHLC and volume in the Web entry for intraday, including neutral doji", () => {
    const html = renderToStaticMarkup(createElement(MarketChart, {
      series: testSeries("INTRADAY", sampleMinutes(), 20),
      quoteCurrency: "CNY", displayCurrency: "CNY", market: "CN", quoteTime: "2026-12-04T01:57:00Z",
    }));
    expect(html).toContain("1 分钟 K");
    expect(html).toContain("09:53");
    expect(html).toContain("candle-up");
    expect(html).toContain("candle-down");
    expect(html).toContain("candle-flat");
    expect(html).toContain("volume-flat");
    expect(html).toContain("timeline-average-line");
    expect(html).not.toContain("timeline-line");
    expect(html).not.toContain("NaN");
    const missingAvg = renderToStaticMarkup(createElement(MarketChart, {
      series: testSeries("INTRADAY", [testBar("2026-12-04T01:30:00Z")]),
      quoteCurrency: "CNY", displayCurrency: "CNY", market: "CN",
    }));
    expect(missingAvg).not.toContain("timeline-average-line");
  });
});
