package com.mengxinggg.gupiaomoniqi.ui.components

import com.mengxinggg.gupiaomoniqi.ui.CandleUi
import com.mengxinggg.gupiaomoniqi.ui.UiChartRange
import java.time.Instant
import java.time.LocalDate
import java.time.OffsetDateTime
import java.time.YearMonth
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import kotlin.math.abs

internal fun chartZone(market: String?, fallback: ZoneId = ZoneId.systemDefault()): ZoneId =
    when (market) {
        "CN" -> ZoneId.of("Asia/Shanghai")
        "HK" -> ZoneId.of("Asia/Hong_Kong")
        "US" -> ZoneId.of("America/New_York")
        "UK" -> ZoneId.of("Europe/London")
        else -> fallback
    }

private fun chartInstant(value: String): Instant? =
    runCatching { OffsetDateTime.parse(value).toInstant() }.getOrNull()

internal fun chartTradingDate(value: String, zone: ZoneId): LocalDate? =
    chartInstant(value)?.atZone(zone)?.toLocalDate()

internal data class IntradayChartSession(val date: LocalDate?, val candles: List<CandleUi>)

internal fun chartLatestSession(candles: List<CandleUi>, zone: ZoneId): IntradayChartSession {
    val timed = candles.mapNotNull { candle -> chartInstant(candle.time)?.let { it to candle } }
        .sortedBy { it.first }
    val date = timed.lastOrNull()?.first?.atZone(zone)?.toLocalDate()
        ?: return IntradayChartSession(null, candles)
    return IntradayChartSession(date, timed.asSequence()
        .filter { (time, _) -> time.atZone(zone).toLocalDate() == date }
        .map { it.second }
        .toList())
}

internal fun chartTimeLabel(value: String, range: UiChartRange, zone: ZoneId): String {
    if (range == UiChartRange.INTRADAY) {
        return chartInstant(value)?.atZone(zone)?.format(DateTimeFormatter.ofPattern("HH:mm")) ?: "—"
    }
    // Historical K candles carry calendar bucket dates, not live quote times.
    // Do not shift their date-only labels backwards for markets west of UTC.
    val date = chartBucketDate(value) ?: return "—"
    return when (range) {
        UiChartRange.INTRADAY -> error("Handled above")
        UiChartRange.DAY -> date.toString()
        UiChartRange.MONTH -> date.toString().take(7)
        UiChartRange.YEAR -> date.year.toString()
    }
}

private fun chartBucketDate(value: String): LocalDate? =
    runCatching { LocalDate.parse(value.take(10)) }.getOrNull()

internal fun chartIncompleteLabel(candle: CandleUi, range: UiChartRange, now: LocalDate): String? {
    val date = chartBucketDate(candle.time)
    return when {
        range == UiChartRange.MONTH && date != null && YearMonth.from(date) == YearMonth.from(now) ->
            "本月未结束"
        range == UiChartRange.YEAR && date != null && date.year == now.year ->
            "本年未结束"
        candle.isPartial -> "未收完"
        else -> null
    }
}

internal enum class ChartCandleBody { UP, DOWN, DOJI }

internal fun chartCandleBody(candle: CandleUi): ChartCandleBody = when {
    candle.close > candle.open -> ChartCandleBody.UP
    candle.close < candle.open -> ChartCandleBody.DOWN
    else -> ChartCandleBody.DOJI
}

internal fun chartFractions(times: List<String>, range: UiChartRange, widthDp: Float? = null): List<Float> {
    val count = times.size
    if (count == 0) return emptyList()
    val step = chartSlotFraction(count, range, widthDp)
    // Short monthly/annual history occupies ordinary slots from the left.
    // The unused space is not part of the observed timeline.
    val uniform = List(count) { (it + .5f) * step }
    if (range != UiChartRange.INTRADAY || count < 2) return uniform
    val millis = times.map { chartInstant(it)?.toEpochMilli() ?: return uniform }
    val span = millis.last() - millis.first()
    if (span <= 0 || millis.zipWithNext().any { (left, right) -> right < left }) return uniform
    val inset = .5f / count
    return millis.map { inset + ((it - millis.first()).toDouble() / span).toFloat() * (1f - 2 * inset) }
}

private const val LONG_PERIOD_SLOT_DP = 12f

private fun chartSlotFraction(count: Int, range: UiChartRange, widthDp: Float?): Float {
    val unit = 1f / count
    return if ((range == UiChartRange.MONTH || range == UiChartRange.YEAR) && widthDp != null && widthDp > 0f) {
        minOf(unit, LONG_PERIOD_SLOT_DP / widthDp)
    } else unit
}

internal fun chartHitIndex(positions: List<Float>, range: UiChartRange, widthDp: Float, fraction: Float): Int? {
    if (positions.isEmpty()) return null
    val occupied = chartSlotFraction(positions.size, range, widthDp) * positions.size
    if (occupied < .999f && (fraction < 0f || fraction > occupied)) return null
    return nearestChartPoint(positions, fraction)
}

internal fun chartCandleFractionWidth(positions: List<Float>, index: Int): Float {
    if (positions.size < 2) return 0.64f
    val previousGap = positions.getOrNull(index - 1)?.let { positions[index] - it } ?: Float.MAX_VALUE
    val nextGap = positions.getOrNull(index + 1)?.let { it - positions[index] } ?: Float.MAX_VALUE
    return minOf(previousGap, nextGap, 1f / positions.size) * .64f
}

internal fun nearestChartPoint(fractions: List<Float>, fraction: Float): Int =
    fractions.indices.minByOrNull { abs(fractions[it] - fraction) } ?: -1

internal fun chartIntradayAverages(
    candles: List<CandleUi>,
    computed: List<ChartStudyPoint>,
    allowEstimated: Boolean,
): List<Double?> = candles.mapIndexed { index, candle ->
    candle.averagePrice?.takeIf { it.isFinite() && it > 0.0 }
        ?: computed[index].intradayAverage.takeIf { allowEstimated }
}

internal fun chartSessionReference(
    previousClose: Double?,
    quoteUpdatedAt: String,
    date: LocalDate?,
    zone: ZoneId,
): Double? = previousClose?.takeIf { date != null && date == chartTradingDate(quoteUpdatedAt, zone) }

internal fun chartReturnPercent(price: Double, previousClose: Double?): Double? =
    previousClose?.takeIf { it.isFinite() && it > 0.0 && price.isFinite() }?.let { ((price - it) / it) * 100 }

internal fun chartPriceBounds(low: Double, high: Double): Pair<Double, Double> {
    val pad = maxOf((high - low) * .08, abs(high) * .003, .01)
    return (if (low >= 0.0) (low - pad).coerceAtLeast(0.0) else low - pad) to (high + pad)
}
