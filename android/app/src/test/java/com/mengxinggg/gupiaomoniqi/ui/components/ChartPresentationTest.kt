package com.mengxinggg.gupiaomoniqi.ui.components

import com.mengxinggg.gupiaomoniqi.ui.CandleUi
import com.mengxinggg.gupiaomoniqi.ui.UiChartRange.*
import java.time.LocalDate
import java.time.ZoneId
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class ChartPresentationTest {
    @Test fun intradayUsesExchangeClockIncludingUnitedStatesDaylightSaving() {
        assertEquals("16:11", chartTimeLabel("2026-12-04T08:11:00.000Z", INTRADAY, chartZone("CN")))
        assertEquals("09:30", chartTimeLabel("2026-07-06T13:30:00Z", INTRADAY, chartZone("US")))
        assertEquals("09:30", chartTimeLabel("2026-12-04T14:30:00Z", INTRADAY, chartZone("US")))
        assertEquals("—", chartTimeLabel("malformed", INTRADAY, chartZone("CN")))
        assertEquals(ZoneId.of("UTC"), chartZone(null, ZoneId.of("UTC")))
    }

    @Test fun historicalBucketsKeepDateAndShowOnlyTheirPeriod() {
        val zone = chartZone("US")
        assertEquals("2026-12-01", chartTimeLabel("2026-12-01T00:00:00Z", DAY, zone))
        assertEquals("2026-12", chartTimeLabel("2026-12-01", MONTH, zone))
        assertEquals("2026", chartTimeLabel("2026-11-13", YEAR, zone))
        assertEquals("—", chartTimeLabel("2026-02-31", DAY, zone))
    }

    @Test fun displayedSessionUsesLatestExchangeDateAndChronologicalPoints() {
        fun bar(time: String) = CandleUi(time, 10.0, 10.0, 10.0, 10.0, 10.0)
        val late = bar("2026-12-05T00:00:00Z")
        val open = bar("2026-12-04T14:30:00Z")
        val old = bar("2026-12-03T20:59:00Z")
        val zone = chartZone("US")
        val session = chartLatestSession(listOf(late, old, open), zone)
        assertEquals(LocalDate.parse("2026-12-04"), session.date)
        assertEquals(listOf(open, late), session.candles)
        val malformed = bar("malformed")
        assertEquals(IntradayChartSession(null, listOf(malformed)), chartLatestSession(listOf(malformed), zone))
    }

    @Test fun intradaySpacingShowsGapsAndTouchSelectsNearestVisiblePoint() {
        val times = listOf("2026-12-04T01:30:00Z", "2026-12-04T01:31:00Z", "2026-12-04T05:00:00Z")
        val positions = chartFractions(times, INTRADAY)
        assertTrue(positions[1] - positions[0] < .01f)
        assertTrue(positions[2] - positions[1] > .5f)
        assertEquals(2, nearestChartPoint(positions, .9f))
        assertEquals(1, nearestChartPoint(positions, .2f))
        assertEquals(listOf(.25f, .75f), chartFractions(listOf("bad", "bad"), INTRADAY))
        assertEquals(listOf(.25f, .75f), chartFractions(times.take(2), MONTH))
        assertEquals(listOf(.5f), chartFractions(times.take(1), INTRADAY))
    }

    @Test fun realIntradayUsesPublishedAverageWithoutInventingSnapshotAverage() {
        val first = CandleUi("2026-12-04T01:30:00Z", 10.0, 10.0, 10.0, 10.0, 1.0)
        val second = first.copy(time = "2026-12-04T01:31:00Z", averagePrice = 10.01)
        val bars = listOf(first, second)
        val studies = calculateStudies(bars)
        assertEquals(listOf(null, 10.01), chartIntradayAverages(bars, studies, allowEstimated = false))
        assertEquals(listOf(10.0, 10.01), chartIntradayAverages(bars, studies, allowEstimated = true))
    }

    @Test fun fourSparsePeriodsStartAtTheLeftWithFixedPitchAndLeaveBlankSpace() {
        val times = listOf("2023-01-01", "2024-01-01", "2025-01-01", "2026-12-01")
        for (range in listOf(MONTH, YEAR)) {
            val positions = chartFractions(times, range, widthDp = 350f)
            assertEquals(4, positions.size)
            assertEquals(6.0, (positions.first() * 350f).toDouble(), .001)
            assertEquals(42.0, (positions.last() * 350f).toDouble(), .001)
            assertEquals(12.0, ((positions[1] - positions[0]) * 350f).toDouble(), .001)
            assertEquals(3, chartHitIndex(positions, range, 350f, positions.last()))
            assertNull(chartHitIndex(positions, range, 350f, .8f))
            val single = chartFractions(times.take(1), range, widthDp = 350f)
            assertEquals(6.0, (single.single() * 350f).toDouble(), .001)
            assertNull(chartHitIndex(single, range, 350f, .1f))
        }
        assertEquals(listOf(.125f, .375f, .625f, .875f), chartFractions(times, DAY, widthDp = 350f))
    }

    @Test fun minuteDojiRemainsNeutralAndAdjacentBodiesDoNotOverlap() {
        val c = CandleUi("2026-12-04T01:30:00Z", 10.0, 10.0, 10.0, 10.0, 0.0)
        assertEquals(ChartCandleBody.DOJI, chartCandleBody(c))
        assertEquals(ChartCandleBody.DOJI, chartCandleBody(c.copy(high = 10.2, low = 9.7)))
        assertEquals(ChartCandleBody.UP, chartCandleBody(c.copy(close = 10.1, high = 10.1)))
        assertEquals(ChartCandleBody.DOWN, chartCandleBody(c.copy(close = 9.9, low = 9.9)))
        val x = listOf(.10f, .12f, .90f)
        val availableGap = x[1] - x[0]
        assertTrue((chartCandleFractionWidth(x, 0) + chartCandleFractionWidth(x, 1)) / 2 < availableGap)
    }

    @Test fun incompletePeriodLabelsDoNotImplyMissingHistoryIsComplete() {
        val now = LocalDate.parse("2026-12-04")
        val c = CandleUi("2026-12-01", 10.0, 11.0, 9.0, 10.0, 0.0)
        assertEquals("本月未结束", chartIncompleteLabel(c, MONTH, now))
        assertEquals("本年未结束", chartIncompleteLabel(c.copy(time = "2026-11-13"), YEAR, now))
        assertNull(chartIncompleteLabel(c.copy(time = "2025-12-31"), YEAR, now))
        assertEquals("未收完", chartIncompleteLabel(c.copy(isPartial = true), DAY, now))
    }

    @Test fun referenceAndBoundsHandleMissingPreviousCloseAndPositivePrices() {
        val zone = chartZone("US")
        val session = LocalDate.parse("2026-12-04")
        // Midnight in UTC still belongs to Dec 4 in the US market timezone.
        assertEquals(31.0, chartSessionReference(31.0, "2026-12-05T00:10:00Z", session, zone)!!, 0.0)
        assertNull(chartSessionReference(31.0, "2026-12-07T20:00:00Z", session, zone))
        assertNull(chartSessionReference(31.0, "2026-12-04T20:00:00Z", null, zone))
        assertNull(chartReturnPercent(31.15, null))
        assertNull(chartReturnPercent(31.15, 0.0))
        assertEquals(.48387, chartReturnPercent(31.15, 31.0)!!, .0001)
        assertEquals(0.0, chartPriceBounds(30.35, 4164.16).first, 0.0)
        val (bottom, top) = chartPriceBounds(31.15, 31.15)
        assertTrue(bottom < 31.15 && top > 31.15)
    }
}
