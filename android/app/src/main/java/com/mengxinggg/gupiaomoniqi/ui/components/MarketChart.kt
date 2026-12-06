package com.mengxinggg.gupiaomoniqi.ui.components

import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.dp
import com.mengxinggg.gupiaomoniqi.ui.CandleUi
import com.mengxinggg.gupiaomoniqi.ui.UiChartRange
import com.mengxinggg.gupiaomoniqi.ui.UiDisplayCurrency

@Composable
fun MarketChart(
    candles: List<CandleUi>,
    range: UiChartRange,
    quoteCurrency: String,
    displayCurrency: UiDisplayCurrency,
    modifier: Modifier = Modifier,
    market: String? = null,
    previousClose: Double? = null,
    quoteUpdatedAt: String = "",
) {
    if (candles.isEmpty()) {
        Box(
            modifier.fillMaxWidth().height(250.dp).padding(24.dp),
            contentAlignment = Alignment.Center,
        ) {
            Column(horizontalAlignment = Alignment.CenterHorizontally) {
                Text("暂无可用图表记录", style = MaterialTheme.typography.titleMedium)
                Text("暂无可绘制的数据，不补造走势。", style = MaterialTheme.typography.bodySmall)
            }
        }
        return
    }

    val zone = chartZone(market)
    val session = remember(candles, range, zone) {
        if (range == UiChartRange.INTRADAY) chartLatestSession(candles, zone) else null
    }
    val latestDate = session?.date
    val shown = session?.candles ?: candles
    // A quote's previous close must not be applied to a different historical session.
    val reference = chartSessionReference(previousClose, quoteUpdatedAt, latestDate, zone)
    MarketPriceChart(
        shown, range, quoteCurrency, displayCurrency, zone, latestDate, reference,
        allowEstimatedAverage = market == null, modifier = modifier,
    )
}
