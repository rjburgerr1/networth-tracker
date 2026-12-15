package app.networthtracker.widget

import android.content.Context
import androidx.compose.runtime.Composable
import androidx.compose.ui.unit.DpSize
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.glance.ColorFilter
import androidx.glance.GlanceId
import androidx.glance.GlanceModifier
import androidx.glance.GlanceTheme
import androidx.glance.Image
import androidx.glance.ImageProvider
import androidx.glance.LocalContext
import androidx.glance.LocalSize
import androidx.glance.action.ActionParameters
import androidx.glance.action.actionStartActivity
import androidx.glance.action.clickable
import androidx.glance.appwidget.GlanceAppWidget
import androidx.glance.appwidget.GlanceAppWidgetReceiver
import androidx.glance.appwidget.SizeMode
import androidx.glance.appwidget.action.ActionCallback
import androidx.glance.appwidget.action.actionRunCallback
import androidx.glance.appwidget.cornerRadius
import androidx.glance.appwidget.provideContent
import androidx.glance.background
import androidx.glance.layout.Alignment
import androidx.glance.layout.Column
import androidx.glance.layout.Row
import androidx.glance.layout.Spacer
import androidx.glance.layout.fillMaxSize
import androidx.glance.layout.fillMaxWidth
import androidx.glance.layout.height
import androidx.glance.layout.padding
import androidx.glance.layout.size
import androidx.glance.text.FontWeight
import androidx.glance.text.Text
import androidx.glance.text.TextStyle
import android.appwidget.AppWidgetManager

class NetWorthWidget : GlanceAppWidget() {
    companion object {
        private val SMALL = DpSize(110.dp, 40.dp)
        private val WIDE = DpSize(220.dp, 40.dp)
        private val TALL = DpSize(220.dp, 110.dp)
    }

    override val sizeMode = SizeMode.Responsive(setOf(SMALL, WIDE, TALL))

    override suspend fun provideGlance(context: Context, id: GlanceId) {
        val state = Store.state(context)
        provideContent {
            GlanceTheme { Content(state) }
        }
    }

    @Composable
    private fun Content(state: WidgetState) {
        val context = LocalContext.current
        val size = LocalSize.current
        val wide = size.width >= WIDE.width
        val tall = size.height >= TALL.height
        val colors = GlanceTheme.colors
        val label = TextStyle(color = colors.onSurfaceVariant, fontSize = 12.sp)

        Column(
            modifier = GlanceModifier.fillMaxSize()
                .background(colors.widgetBackground)
                .cornerRadius(16.dp)
                .padding(horizontal = 14.dp, vertical = 10.dp)
                .clickable(actionStartActivity<MainActivity>()),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            val summary = state.summary
            when {
                !state.paired -> Text("Tap to pair with your server", style = TextStyle(color = colors.onSurface, fontSize = 14.sp))
                state.unauthorized -> Text("This phone was removed. Tap to pair again.", style = TextStyle(color = colors.onSurface, fontSize = 14.sp))
                summary == null -> Text(state.error ?: "Loading…", style = TextStyle(color = colors.onSurface, fontSize = 14.sp))
                else -> {
                    Row(modifier = GlanceModifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
                        Text("Net worth", style = label, modifier = GlanceModifier.defaultWeight())
                        Image(
                            provider = ImageProvider(R.drawable.ic_refresh),
                            contentDescription = "Refresh",
                            colorFilter = ColorFilter.tint(colors.onSurfaceVariant),
                            modifier = GlanceModifier.size(20.dp).clickable(actionRunCallback<RefreshAction>()),
                        )
                    }
                    Text(
                        if (state.hideAmounts) Format.HIDDEN else Format.money(summary.netWorth, summary.currency),
                        style = TextStyle(color = colors.onSurface, fontSize = if (wide) 26.sp else 20.sp, fontWeight = FontWeight.Bold),
                        maxLines = 1,
                    )
                    if (wide && !state.hideAmounts) {
                        Text(
                            "${Format.signed(summary.changeDay, summary.currency)} today · " +
                                "${Format.signed(summary.changeMonth, summary.currency)} 30 days",
                            style = label, maxLines = 1,
                        )
                    }
                    if (tall && !state.hideAmounts) {
                        Spacer(GlanceModifier.height(6.dp))
                        Text("Assets ${Format.money(summary.assets, summary.currency)}", style = label, maxLines = 1)
                        Text("Liabilities ${Format.money(summary.liabilities, summary.currency)}", style = label, maxLines = 1)
                    }
                    val footer = when {
                        state.error != null -> "⚠ ${state.error}"
                        summary.connectionProblems > 0 -> "⚠ A bank connection needs attention"
                        summary.staleAccounts > 0 -> "⚠ Some balances are out of date"
                        else -> Format.updatedAt(context, state.fetchedAt)
                    }
                    if (wide || tall) Text(footer, style = label, maxLines = 1)
                }
            }
        }
    }
}

class RefreshAction : ActionCallback {
    override suspend fun onAction(context: Context, glanceId: GlanceId, parameters: ActionParameters) {
        SyncWorker.refreshNow(context)
    }
}

class NetWorthWidgetReceiver : GlanceAppWidgetReceiver() {
    override val glanceAppWidget: GlanceAppWidget = NetWorthWidget()

    override fun onEnabled(context: Context) {
        super.onEnabled(context)
        SyncWorker.schedule(context)
        SyncWorker.refreshNow(context)
    }

    override fun onUpdate(context: Context, appWidgetManager: AppWidgetManager, appWidgetIds: IntArray) {
        super.onUpdate(context, appWidgetManager, appWidgetIds)
        SyncWorker.schedule(context)
    }

    override fun onDisabled(context: Context) {
        super.onDisabled(context)
        SyncWorker.cancel(context)
    }
}
