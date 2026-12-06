import type {
  ChartSeries,
  DisplayCurrency,
  QuoteCurrency,
  StockMarket,
} from "@gupiaomoniqi/shared";
import {
  type PointerEvent,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  formatNumber,
  formatPercent,
  formatQuoteMoney,
  quoteToDisplay,
  signedClass,
} from "../format";
import { chartHitIndex, chartSession, chartSlots, chartTimeLabel, chartZone, tradingDay } from "./chartPresentation";

interface MarketChartProps {
  series: ChartSeries;
  market?: StockMarket;
  quoteTime?: string;
  quoteCurrency: QuoteCurrency;
  displayCurrency: DisplayCurrency;
}

const WIDTH = 920;
const HEIGHT = 470;
const LEFT = 58;
const RIGHT = 63;
const PRICE_TOP = 18;
const PRICE_BOTTOM = 286;
const VOLUME_TOP = 306;
const VOLUME_BOTTOM = 356;
const MACD_TOP = 386;
const MACD_BOTTOM = 448;

export function MarketChart({
  series: rawSeries,
  quoteCurrency,
  displayCurrency,
  market,
  quoteTime,
}: MarketChartProps) {
  const zone = chartZone(market);
  const { series, session } = useMemo(() => chartSession(rawSeries, zone, quoteTime), [rawSeries, zone, quoteTime]);
  const dateLabel = (value: string) => chartTimeLabel(value, series.range, zone);
  const [hoverIndex, setHoverIndex] = useState<number | null>(null);
  const [showMacd, setShowMacd] = useState(false);
  const touch = useRef<{ x: number; y: number } | null>(null);
  useEffect(() => setHoverIndex(null), [series.instrumentId, series.range, session]);
  const isKline = series.range !== "INTRADAY";
  const chartHeight = isKline && showMacd ? HEIGHT : 380;
  const chart = useMemo(
    () =>
      buildChartModel(series, quoteCurrency, displayCurrency, zone),
    [displayCurrency, quoteCurrency, series, zone],
  );
  const rawActive = hoverIndex === null
    ? series.candles.at(-1)
    : series.candles[Math.min(hoverIndex, series.candles.length - 1)];
  const average = rawActive?.averagePrice;
  const active = rawActive
    ? { ...rawActive, averagePrice: average && Number.isFinite(average) && average > 0 ? average : undefined }
    : undefined;
  const activePoint =
    hoverIndex === null
      ? chart.candles[chart.candles.length - 1]
      : chart.candles[Math.min(hoverIndex, chart.candles.length - 1)];

  if (series.candles.length === 0 || !active) {
    return (
      <div className="chart-empty">
        数据库尚未积累该周期行情；系统不会生成假历史。
      </div>
    );
  }

  const referencePrice = series.referencePrice;
  const activeChangeAmount =
    referencePrice === undefined ? null : active.close - referencePrice;
  const activeChangePercent =
    referencePrice === undefined ||
    referencePrice <= 0 ||
    activeChangeAmount === null
      ? null
      : (activeChangeAmount / referencePrice) * 100;
  const activeAverageChangePercent =
    series.range === "INTRADAY" &&
    active.averagePrice !== undefined &&
    referencePrice !== undefined &&
    referencePrice > 0
      ? ((active.averagePrice - referencePrice) / referencePrice) * 100
      : null;
  const statusTone = signedClass(activeChangeAmount ?? 0);

  const activeX =
    hoverIndex === null
      ? null
      : activePoint?.x ?? null;

  function handlePointerMove(event: PointerEvent<SVGSVGElement>) {
    const svg = event.currentTarget;
    const matrix = svg.getScreenCTM();
    if (!matrix) return;
    const point = svg.createSVGPoint();
    point.x = event.clientX;
    point.y = event.clientY;
    const x = point.matrixTransform(matrix.inverse()).x;
    const index = chartHitIndex(chart.centers, x, LEFT, chart.occupiedEnd);
    if (index !== null) setHoverIndex(index);
  }

  return (
    <div className="market-chart kline-chart">
      {series.range === "INTRADAY" ? (
        <div className={`chart-status-strip ${statusTone}`}>
          <div className="chart-status-price">
            <strong>
              {formatQuoteMoney(active.close, quoteCurrency, displayCurrency)}
            </strong>
            <span>最新</span>
          </div>
          {activeChangeAmount !== null ? (
            <div className="chart-status-metric">
              <strong>
                {formatSignedQuoteMoney(
                  activeChangeAmount,
                  quoteCurrency,
                  displayCurrency,
                )}
              </strong>
              <span>涨跌额</span>
            </div>
          ) : null}
          {activeChangePercent !== null ? (
            <div className="chart-status-metric">
              <strong>{formatPercent(activeChangePercent)}</strong>
              <span>涨跌幅</span>
            </div>
          ) : null}
          {active.averagePrice !== undefined ? (
            <div className="chart-status-metric">
              <strong>
                {formatQuoteMoney(
                  active.averagePrice,
                  quoteCurrency,
                  displayCurrency,
                )}
              </strong>
              <span>均价</span>
            </div>
          ) : null}
          {activeAverageChangePercent !== null ? (
            <div className="chart-status-metric">
              <strong>{formatPercent(activeAverageChangePercent)}</strong>
              <span>均价幅</span>
            </div>
          ) : null}
        </div>
      ) : null}

      <div className="chart-readout">
        {!isKline && <span>1 分钟 K · {session ?? "交易日未知"}</span>}
        {(series.range === "MONTH" || series.range === "YEAR") && (
          <span>已有记录 {dateLabel(series.candles[0]!.time)} 至 {dateLabel(series.candles.at(-1)!.time)} · 共 {series.candles.length} 根{series.candles.length < 5 ? " · 记录较少" : ""}</span>
        )}
        {!isKline && series.coverageStart ? (
          <span>
            起点 {dateLabel(series.coverageStart)}
          </span>
        ) : null}
        <span>{dateLabel(active.time)}</span>
        <span>
          开 {formatQuoteMoney(active.open, quoteCurrency, displayCurrency)}
        </span>
        <span>
          高 {formatQuoteMoney(active.high, quoteCurrency, displayCurrency)}
        </span>
        <span>
          低 {formatQuoteMoney(active.low, quoteCurrency, displayCurrency)}
        </span>
        <span>
          收 {formatQuoteMoney(active.close, quoteCurrency, displayCurrency)}
        </span>
        {series.range === "INTRADAY" && active.averagePrice ? (
          <span>
            均 {formatQuoteMoney(active.averagePrice, quoteCurrency, displayCurrency)}
          </span>
        ) : null}
        <span>量 {formatNumber(active.volume, { compact: true })}</span>
        {partialLabel(active.time, series.range, zone, active.isPartial) && (
          <span>{partialLabel(active.time, series.range, zone, active.isPartial)}</span>
        )}
      </div>

      {series.range === "INTRADAY" ? (
        <div className="chart-intraday-readout">
          <span className="label">时间</span>
          <strong>{dateLabel(active.time)}</strong>
          <span className="label">价格</span>
          <strong className={statusTone}>
            {formatQuoteMoney(active.close, quoteCurrency, displayCurrency)}
          </strong>
          <span className="label">均价</span>
          <strong className={signedClass((active.averagePrice ?? active.close) - (referencePrice ?? active.close))}>
            {active.averagePrice !== undefined
              ? formatQuoteMoney(
                  active.averagePrice,
                  quoteCurrency,
                  displayCurrency,
                )
              : "--"}
          </strong>
          <span className="label">成交量</span>
          <strong>{formatNumber(active.volume, { compact: true })}</strong>
          <span className="label">昨收</span>
          <strong>
            {referencePrice === undefined
              ? "--"
              : formatQuoteMoney(
                  referencePrice,
                  quoteCurrency,
                  displayCurrency,
                )}
          </strong>
        </div>
      ) : null}

      {isKline && <div className="kline-legend">
        {chart.movingAverages.map((ma) => <span key={ma.period} style={{ color: ma.color }}>MA{ma.period} {ma.values[hoverIndex ?? ma.values.length - 1]?.toFixed(2) ?? "—"}</span>)}
        <button type="button" aria-pressed={showMacd} onClick={() => setShowMacd(!showMacd)}>MACD {showMacd ? "收起" : "展开"}</button>
      </div>}
      <div className="chart-stage">
        <svg
          viewBox={`0 0 ${WIDTH} ${chartHeight}`}
          role="img"
          aria-label={`${series.range} 数据库行情图`}
          tabIndex={0}
          onPointerDown={(event) => {
            if (event.pointerType === "touch") touch.current = { x: event.clientX, y: event.clientY };
            else handlePointerMove(event);
          }}
          onPointerMove={(event) => {
            if (event.pointerType === "touch") {
              if (!touch.current) return;
              const dx = Math.abs(event.clientX - touch.current.x);
              const dy = Math.abs(event.clientY - touch.current.y);
              if (dx < 6 || dx <= dy) return;
            }
            handlePointerMove(event);
          }}
          onPointerUp={(event) => {
            if (touch.current && Math.hypot(event.clientX - touch.current.x, event.clientY - touch.current.y) < 6) {
              handlePointerMove(event);
            }
            touch.current = null;
          }}
          onPointerCancel={() => { touch.current = null; }}
          onPointerLeave={(e) => { if (e.pointerType === "mouse") setHoverIndex(null); }}
          onKeyDown={(e) => {
            if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
              e.preventDefault();
              setHoverIndex((n) => Math.min(series.candles.length - 1, Math.max(0, (n ?? series.candles.length - 1) + (e.key === "ArrowLeft" ? -1 : 1))));
            }
            if (e.key === "Escape") setHoverIndex(null);
          }}
        >
          {chart.priceGrid.map((grid) => (
            <g key={grid.y}>
              <line
                className="chart-grid-line"
                x1={LEFT}
                x2={WIDTH - RIGHT}
                y1={grid.y}
                y2={grid.y}
              />
              <text
                className={`chart-axis-label ${grid.tone}`}
                x={LEFT - 8}
                y={grid.y + 4}
              >
                {grid.label}
              </text>
              {grid.changeLabel ? (
                <text
                  className={`chart-axis-label chart-axis-label-right ${grid.tone}`}
                  x={WIDTH - RIGHT + 8}
                  y={grid.y + 4}
                >
                  {grid.changeLabel}
                </text>
              ) : null}
            </g>
          ))}

          {chart.timeGrid.map((grid) => (
            <line
              className="chart-grid-line chart-grid-line-vertical"
              key={grid.x}
              x1={grid.x}
              x2={grid.x}
              y1={PRICE_TOP}
              y2={PRICE_BOTTOM}
            />
          ))}

          {series.range === "INTRADAY"
            ? chart.timeGrid.map((grid) => (
                <line
                  className="chart-grid-line chart-grid-line-vertical chart-grid-line-volume"
                  key={`${grid.x}-volume`}
                  x1={grid.x}
                  x2={grid.x}
                  y1={VOLUME_TOP}
                  y2={VOLUME_BOTTOM}
                />
              ))
            : null}

          {chart.referenceY !== null ? (
            <line
              className="chart-reference-line"
              x1={LEFT}
              x2={WIDTH - RIGHT}
              y1={chart.referenceY}
              y2={chart.referenceY}
            />
          ) : null}

          {chart.candles.map((candle, index) => (
            <g className={`candle-${candle.direction}`} key={`${candle.time}-${index}`}>
              <line
                x1={candle.x}
                x2={candle.x}
                y1={candle.highY}
                y2={candle.lowY}
              />
              {candle.direction === "flat" ? (
                <line
                  x1={candle.x - candle.width / 2}
                  x2={candle.x + candle.width / 2}
                  y1={candle.closeY}
                  y2={candle.closeY}
                />
              ) : (
                <rect
                  x={candle.x - candle.width / 2}
                  y={Math.min(candle.openY, candle.closeY)}
                  width={candle.width}
                  height={Math.max(1.2, Math.abs(candle.openY - candle.closeY))}
                />
              )}
            </g>
          ))}
          {!isKline && chart.averagePath ? (
            <path className="timeline-average-line" d={chart.averagePath} />
          ) : null}

          {isKline && chart.movingAverages.map((ma) => <path key={ma.period} d={ma.path} stroke={ma.color} className="kline-ma" />)}
          {isKline && chart.extremes.map((point) => <g key={point.kind}>
            <line className="kline-extreme-line" x1={point.x} x2={point.labelX} y1={point.y} y2={point.labelY} />
            <text className="kline-extreme" x={point.labelX} y={point.labelY - (point.kind === "high" ? 4 : -12)} textAnchor={point.anchor}>{point.value.toFixed(2)}</text>
          </g>)}
          {chart.volumeBars.map((bar, index) => (
            <rect
              className={`volume-${bar.direction}`}
              key={`${bar.time}-${index}`}
              x={bar.x - bar.width / 2}
              y={bar.y}
              width={bar.width}
              height={VOLUME_BOTTOM - bar.y}
            />
          ))}

          <text className="chart-section-label" x={LEFT} y={VOLUME_TOP - 7}>
            VOL
          </text>

          {series.range !== "INTRADAY" && showMacd ? (
            <>
              <line
                className="chart-divider"
                x1={LEFT}
                x2={WIDTH - RIGHT}
                y1={MACD_TOP - 13}
                y2={MACD_TOP - 13}
              />
              <text className="chart-section-label" x={LEFT} y={MACD_TOP - 19}>
                MACD (12, 26, 9)
              </text>
              <line
                className="macd-zero"
                x1={LEFT}
                x2={WIDTH - RIGHT}
                y1={chart.macdZeroY}
                y2={chart.macdZeroY}
              />

              {chart.macdBars.map((bar) => (
                <rect
                  className={bar.value >= 0 ? "macd-positive" : "macd-negative"}
                  key={bar.time}
                  x={bar.x - bar.width / 2}
                  y={Math.min(bar.y, chart.macdZeroY)}
                  width={bar.width}
                  height={Math.max(0.8, Math.abs(bar.y - chart.macdZeroY))}
                />
              ))}
              <path className="dif-line" d={chart.difPath} />
              <path className="dea-line" d={chart.deaPath} />
            </>
          ) : null}

          {chart.timeLabels.map((label) => (
            <text
              className="chart-time-label"
              key={label.x}
              x={label.x}
              y={chartHeight - 4}
              textAnchor={label.anchor}
            >
              {label.text}
            </text>
          ))}

          {activeX !== null ? (
            <line
              className="chart-crosshair"
              x1={activeX}
              x2={activeX}
              y1={PRICE_TOP}
              y2={isKline && showMacd ? MACD_BOTTOM : VOLUME_BOTTOM}
            />
          ) : null}
        </svg>

        {hoverIndex !== null && activePoint ? (
          <div
            className="chart-hover-card"
            style={{
              left: `${Math.min(78, Math.max(2, (activePoint.x / WIDTH) * 100 + 1.6))}%`,
              top: `${Math.min(72, Math.max(2, (activePoint.closeY / chartHeight) * 100 - 4))}%`,
            }}
          >
            <strong>{dateLabel(active.time)}</strong>
            <span>
              价 {formatQuoteMoney(active.close, quoteCurrency, displayCurrency)}
            </span>
            {series.referencePrice ? (
              <span>
                幅 {formatChangePercent(active.close, series.referencePrice)}
              </span>
            ) : null}
            {series.range === "INTRADAY" && active.averagePrice ? (
              <span>
                均 {formatQuoteMoney(active.averagePrice, quoteCurrency, displayCurrency)}
              </span>
            ) : null}
            <span>量 {formatNumber(active.volume, { compact: true })}</span>
          </div>
        ) : null}
      </div>
    </div>
  );
}

function buildChartModel(
  series: ChartSeries,
  quoteCurrency: QuoteCurrency,
  displayCurrency: DisplayCurrency,
  zone: string,
) {
  const { centers, occupiedEnd, slot } = chartSlots(series.candles.map((candle) => candle.time), series.range, LEFT, WIDTH - RIGHT);
  const displayCandles = series.candles.map((candle) => ({
    ...candle,
    open: quoteToDisplay(candle.open, quoteCurrency, displayCurrency),
    high: quoteToDisplay(candle.high, quoteCurrency, displayCurrency),
    low: quoteToDisplay(candle.low, quoteCurrency, displayCurrency),
    close: quoteToDisplay(candle.close, quoteCurrency, displayCurrency),
    averagePrice:
      candle.averagePrice === undefined || !Number.isFinite(candle.averagePrice) || candle.averagePrice <= 0
        ? undefined
        : quoteToDisplay(
            candle.averagePrice,
            quoteCurrency,
            displayCurrency,
          ),
  }));
  const movingAverages = [5, 10, 20].map((period, index) => ({ period, color: ["#4c535c", "#e8a02f", "#ad56b6"][index]!, values: displayCandles.map((_, i) => i < period - 1 ? null : displayCandles.slice(i - period + 1, i + 1).reduce((sum, c) => sum + c.close, 0) / period) }));
  const averagePrices = displayCandles
    .map((item) => item.averagePrice)
    .filter((value): value is number => value !== undefined);
  const referencePrice =
    series.range !== "INTRADAY" || series.referencePrice === undefined
      ? undefined
      : quoteToDisplay(series.referencePrice, quoteCurrency, displayCurrency);
  const minimum = Math.min(
    ...displayCandles.map((item) => item.low),
    ...averagePrices,
    referencePrice ?? Number.POSITIVE_INFINITY,
  );
  const maximum = Math.max(
    ...displayCandles.map((item) => item.high),
    ...averagePrices,
    referencePrice ?? Number.NEGATIVE_INFINITY,
  );
  const pricePadding = Math.max((maximum - minimum) * 0.08, maximum * 0.002);
  const intradayOffset =
    series.range === "INTRADAY" && referencePrice !== undefined
      ? Math.max(
          pricePadding,
          Math.abs(maximum - referencePrice),
          Math.abs(referencePrice - minimum),
          ...averagePrices.map((value) => Math.abs(value - referencePrice)),
        )
      : null;
  const priceMin =
    intradayOffset !== null && referencePrice !== undefined
      ? Math.max(0, referencePrice - intradayOffset * 1.08)
      : Math.max(0, minimum - pricePadding);
  const priceMax =
    intradayOffset !== null && referencePrice !== undefined
      ? referencePrice + intradayOffset * 1.08
      : maximum + pricePadding;
  const priceY = (price: number) =>
    PRICE_BOTTOM -
    ((price - priceMin) / Math.max(Number.EPSILON, priceMax - priceMin)) *
      (PRICE_BOTTOM - PRICE_TOP);
  const candles = displayCandles.map((candle, index) => {
    const x = centers[index]!;
    const previousGap = index > 0 ? x - centers[index - 1]! : slot;
    const nextGap = index + 1 < centers.length ? centers[index + 1]! - x : slot;
    return {
      ...candle,
      x,
      openY: priceY(candle.open),
      highY: priceY(candle.high),
      lowY: priceY(candle.low),
      closeY: priceY(candle.close),
      averageY: candle.averagePrice === undefined ? null : priceY(candle.averagePrice),
      direction: candle.close > candle.open ? "up" : candle.close < candle.open ? "down" : "flat",
      width: Math.max(.4, Math.min(14, previousGap * .64, nextGap * .64, slot * .64)),
    };
  });
  let knownAverage = false;
  const averagePath = candles.map((candle) => {
    if (candle.averageY === null) {
      knownAverage = false;
      return "";
    }
    const segment = `${knownAverage ? "L" : "M"} ${candle.x} ${candle.averageY}`;
    knownAverage = true;
    return segment;
  }).join(" ");
  const volumeMax = Math.max(
    1,
    ...displayCandles.map((candle) => candle.volume),
  );
  const volumeBars = candles.map((candle) => ({
    time: candle.time,
    x: candle.x,
    width: candle.width,
    y:
      VOLUME_BOTTOM -
      (candle.volume / volumeMax) * (VOLUME_BOTTOM - VOLUME_TOP),
    direction: candle.direction,
  }));
  const macd = calculateMacd(displayCandles.map((item) => item.close));
  const macdExtent = Math.max(
    Number.EPSILON,
    ...macd.flatMap((item) => [
      Math.abs(item.dif),
      Math.abs(item.dea),
      Math.abs(item.histogram),
    ]),
  );
  const macdZeroY = (MACD_TOP + MACD_BOTTOM) / 2;
  const macdY = (value: number) =>
    macdZeroY -
    (value / macdExtent) * ((MACD_BOTTOM - MACD_TOP) / 2);
  const macdBars = macd.map((item, index) => ({
    ...item,
    time: displayCandles[index]!.time,
    x: centers[index]!,
    width: candles[index]!.width,
    y: macdY(item.histogram),
    value: item.histogram,
  }));
  const difPath = macd
    .map(
      (item, index) =>
        `${index === 0 ? "M" : "L"} ${centers[index]!.toFixed(2)} ${macdY(item.dif).toFixed(2)}`,
    )
    .join(" ");
  const deaPath = macd
    .map(
      (item, index) =>
        `${index === 0 ? "M" : "L"} ${centers[index]!.toFixed(2)} ${macdY(item.dea).toFixed(2)}`,
    )
    .join(" ");
  const priceGridCount = series.range === "INTRADAY" ? 7 : 5;
  const priceGrid = Array.from({ length: priceGridCount }, (_, index) => {
    const ratio = index / Math.max(1, priceGridCount - 1);
    const value = priceMax - ratio * (priceMax - priceMin);
    const changeRatio =
      referencePrice && referencePrice > 0
        ? ((value - referencePrice) / referencePrice) * 100
        : null;
    return {
      y: PRICE_TOP + ratio * (PRICE_BOTTOM - PRICE_TOP),
      label: compactPrice(value),
      changeLabel:
        series.range === "INTRADAY" && changeRatio !== null
          ? `${changeRatio >= 0 ? "+" : ""}${changeRatio.toFixed(2)}%`
          : null,
      tone:
        changeRatio === null
          ? "neutral"
          : Math.abs(changeRatio) < 0.005
            ? "neutral"
            : changeRatio > 0
              ? "up"
              : "down",
    };
  });
  const labelIndexes = [...new Set([
    0,
    Math.floor((displayCandles.length - 1) / 2),
    displayCandles.length - 1,
  ])];
  const timeGrid = Array.from(
    { length: series.range === "INTRADAY" ? 6 : 4 },
    (_, index) => ({
      x:
        LEFT +
        (index /
          Math.max(1, (series.range === "INTRADAY" ? 6 : 4) - 1)) *
          (WIDTH - LEFT - RIGHT),
    }),
  );
  const timeLabels: { x: number; text: string; anchor: "middle" }[] = [];
  // Preserve the newest label when a 1–4 candle history has too little space.
  for (const index of new Set([labelIndexes.at(-1)!, labelIndexes[0]!, labelIndexes[1]!])) {
    if (!displayCandles[index]) continue;
    const text = chartTimeLabel(displayCandles[index]!.time, series.range, zone);
    const half = text.length * 5.5;
    const x = Math.max(LEFT + half, Math.min(WIDTH - RIGHT - half, centers[index]!));
    if (timeLabels.some((label) => Math.abs(label.x - x) < half + label.text.length * 5.5 + 8)) continue;
    timeLabels.push({ x, text, anchor: "middle" });
  }

  const extremes = displayCandles.length === 0 ? [] : (["high", "low"] as const).map((kind) => {
    const i = displayCandles.reduce((best, c, index) => (kind === "high" ? c.high > displayCandles[best]!.high : c.low < displayCandles[best]!.low) ? index : best, 0);
    const point = candles[i]!;
    const toLeft = i > displayCandles.length / 2;
    return { kind, x: point.x, y: priceY(point[kind]), value: point[kind], labelX: point.x + (toLeft ? -24 : 24), labelY: priceY(point[kind]) + (kind === "high" ? -10 : 10), anchor: toLeft ? "end" as const : "start" as const };
  });
  return {
    movingAverages: movingAverages.map((ma) => ({ ...ma, path: ma.values.flatMap((v, i) => v === null ? [] : [`${i === ma.period - 1 ? "M" : "L"} ${centers[i]} ${priceY(v)}`]).join(" ") })),
    extremes,
    candles,
    centers,
    occupiedEnd,
    averagePath,
    volumeBars,
    macdBars,
    macdZeroY,
    difPath,
    deaPath,
    priceGrid,
    timeGrid,
    timeLabels,
    referenceY:
      referencePrice === undefined ? null : priceY(referencePrice),
  };
}

function calculateMacd(closes: number[]) {
  const ema12 = exponentialMovingAverage(closes, 12);
  const ema26 = exponentialMovingAverage(closes, 26);
  const dif = closes.map((_, index) => ema12[index]! - ema26[index]!);
  const dea = exponentialMovingAverage(dif, 9);

  return dif.map((value, index) => ({
    dif: value,
    dea: dea[index]!,
    histogram: (value - dea[index]!) * 2,
  }));
}

function exponentialMovingAverage(values: number[], period: number) {
  const multiplier = 2 / (period + 1);
  const result: number[] = [];

  for (let index = 0; index < values.length; index += 1) {
    result.push(
      index === 0
        ? values[index]!
        : values[index]! * multiplier +
            result[index - 1]! * (1 - multiplier),
    );
  }

  return result;
}

function compactPrice(value: number): string {
  if (Math.abs(value) >= 10_000) {
    return formatNumber(value, { compact: true });
  }
  if (Math.abs(value) < 1) {
    return value.toFixed(4);
  }
  return value.toFixed(2);
}

function partialLabel(time: string, range: ChartSeries["range"], zone: string, isPartial?: boolean) {
  const today = tradingDay(new Date().toISOString(), zone);
  if (range === "MONTH" && today && today.slice(0, 7) === time.slice(0, 7)) return "本月未结束";
  if (range === "YEAR" && today && today.slice(0, 4) === time.slice(0, 4)) return "本年未结束";
  return isPartial ? "未收完" : undefined;
}

function formatChangePercent(current: number, reference: number): string {
  if (!Number.isFinite(reference) || reference <= 0) {
    return "--";
  }
  const value = ((current - reference) / reference) * 100;
  return `${value >= 0 ? "+" : ""}${value.toFixed(2)}%`;
}

function formatSignedQuoteMoney(
  amount: number,
  quoteCurrency: QuoteCurrency,
  displayCurrency: DisplayCurrency,
): string {
  if (amount === 0) {
    return formatQuoteMoney(0, quoteCurrency, displayCurrency);
  }
  const absolute = formatQuoteMoney(
    Math.abs(amount),
    quoteCurrency,
    displayCurrency,
  );
  return `${amount > 0 ? "+" : "-"}${absolute}`;
}
