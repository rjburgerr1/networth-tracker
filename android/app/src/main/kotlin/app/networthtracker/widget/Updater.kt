package app.networthtracker.widget

import android.content.Context
import androidx.glance.appwidget.updateAll
import androidx.work.Constraints
import androidx.work.CoroutineWorker
import androidx.work.ExistingPeriodicWorkPolicy
import androidx.work.ExistingWorkPolicy
import androidx.work.NetworkType
import androidx.work.OneTimeWorkRequestBuilder
import androidx.work.PeriodicWorkRequestBuilder
import androidx.work.WorkManager
import androidx.work.WorkerParameters
import java.util.concurrent.TimeUnit

object Updater {
    /** Fetch the summary, store it, and redraw every widget. */
    suspend fun refresh(context: Context): FetchResult? {
        val server = Store.server(context)
        val token = Store.token(context)
        val result = if (server == null || token == null) null else Api.fetchSummary(server, token)
        when (result) {
            is FetchResult.Ok -> Store.saveSuccess(context, result.raw)
            FetchResult.Unauthorized -> Store.saveError(context, "This phone was removed from the dashboard", unauthorized = true)
            is FetchResult.Failed -> Store.saveError(context, result.message)
            null -> Unit
        }
        NetWorthWidget().updateAll(context)
        return result
    }
}

/** Runs every 30 minutes while a widget is on the home screen. */
class SyncWorker(context: Context, params: WorkerParameters) : CoroutineWorker(context, params) {
    override suspend fun doWork(): Result {
        Updater.refresh(applicationContext)
        return Result.success()
    }

    companion object {
        private const val PERIODIC = "networth-periodic"
        private const val NOW = "networth-now"
        private val network = Constraints.Builder().setRequiredNetworkType(NetworkType.CONNECTED).build()

        fun schedule(context: Context) {
            val request = PeriodicWorkRequestBuilder<SyncWorker>(30, TimeUnit.MINUTES)
                .setConstraints(network)
                .build()
            WorkManager.getInstance(context)
                .enqueueUniquePeriodicWork(PERIODIC, ExistingPeriodicWorkPolicy.KEEP, request)
        }

        fun refreshNow(context: Context) {
            val request = OneTimeWorkRequestBuilder<SyncWorker>().setConstraints(network).build()
            WorkManager.getInstance(context).enqueueUniqueWork(NOW, ExistingWorkPolicy.REPLACE, request)
        }

        fun cancel(context: Context) {
            WorkManager.getInstance(context).cancelUniqueWork(PERIODIC)
        }
    }
}
