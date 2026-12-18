package com.networth.widget

import android.app.PendingIntent
import android.appwidget.AppWidgetManager
import android.appwidget.AppWidgetProvider
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.text.format.DateUtils
import android.widget.RemoteViews

class NetWorthWidget : AppWidgetProvider() {

    override fun onUpdate(context: Context, manager: AppWidgetManager, ids: IntArray) {
        render(context, manager, ids)
    }

    override fun onReceive(context: Context, intent: Intent) {
        super.onReceive(context, intent)
        if (intent.action == ACTION_REFRESH) RefreshWorker.refreshNow(context)
    }

    companion object {
        private const val ACTION_REFRESH = "com.networth.widget.REFRESH"
        private const val WHITE = 0xFFFFFFFF.toInt()
        private const val RED = 0xFFF87171.toInt()
        private const val AMBER = 0xFFFBBF24.toInt()
        private const val GREY = 0xFF9AA3AF.toInt()

        fun updateAll(context: Context) {
            val manager = AppWidgetManager.getInstance(context)
            val ids = manager.getAppWidgetIds(ComponentName(context, NetWorthWidget::class.java))
            if (ids.isNotEmpty()) render(context, manager, ids)
        }

        private fun render(context: Context, manager: AppWidgetManager, ids: IntArray) {
            val store = Store(context)
            val s = store.summary
            val hide = store.hideOnWidget
            val views = RemoteViews(context.packageName, R.layout.widget_networth)

            val totalText = when {
                s == null -> "–"
                hide -> "••••••"
                else -> Store.money(s.totalCents, whole = true)
            }
            views.setTextViewText(R.id.widget_total, totalText)
            views.setTextColor(R.id.widget_total, if (s != null && s.totalCents < 0 && !hide) RED else WHITE)
            views.setTextViewText(R.id.widget_changes,
                if (s == null || hide) "" else "Today ${Store.change(s.todayCents)} · 30d ${Store.change(s.monthCents)}")

            val (sub, color) = when {
                !store.isPaired -> "Tap to set up" to GREY
                store.lastError != null -> "⚠ Couldn't update. Tap to see why." to AMBER
                s != null && s.warnings.isNotEmpty() -> "⚠ " + s.warnings.first() to AMBER
                s?.lastSyncOk != null -> "Synced " + DateUtils.getRelativeTimeSpanString(
                    s.lastSyncOk * 1000, System.currentTimeMillis(), DateUtils.MINUTE_IN_MILLIS) to GREY
                else -> "" to GREY
            }
            views.setTextViewText(R.id.widget_updated, sub)
            views.setTextColor(R.id.widget_updated, color)

            val open = PendingIntent.getActivity(
                context, 0, Intent(context, MainActivity::class.java),
                PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE)
            views.setOnClickPendingIntent(R.id.widget_root, open)

            val refresh = PendingIntent.getBroadcast(
                context, 1,
                Intent(context, NetWorthWidget::class.java).setAction(ACTION_REFRESH),
                PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE)
            views.setOnClickPendingIntent(R.id.widget_refresh, refresh)

            manager.updateAppWidget(ids, views)
        }
    }
}
