package com.networth.widget

import android.content.Context
import java.math.BigDecimal
import java.text.NumberFormat
import java.util.Locale

/** What the app keeps, in private app storage. The read key is stored encrypted. */
class Store(context: Context) {
    private val prefs = context.applicationContext.getSharedPreferences("networth", Context.MODE_PRIVATE)

    val server: String? get() = prefs.getString(KEY_SERVER, null)
    private val readKey: String? get() = prefs.getString(KEY_READ_KEY, null)?.let { SecureStore.decrypt(it) }
    val isPaired get() = server != null && prefs.contains(KEY_READ_KEY)

    fun pair(p: Pairing) {
        prefs.edit()
            .putString(KEY_SERVER, p.server)
            .putString(KEY_READ_KEY, SecureStore.encrypt(p.key))
            .remove(KEY_SUMMARY).remove(KEY_LAST_FETCH).remove(KEY_ERROR)
            .apply()
    }

    fun unpair() {
        prefs.edit().remove(KEY_SERVER).remove(KEY_READ_KEY).remove(KEY_SUMMARY)
            .remove(KEY_LAST_FETCH).remove(KEY_ERROR).apply()
    }

    val summary: Summary? get() = prefs.getString(KEY_SUMMARY, null)?.let { runCatching { Api.parse(it) }.getOrNull() }
    val lastFetch: Long get() = prefs.getLong(KEY_LAST_FETCH, 0)
    val lastError: String? get() = prefs.getString(KEY_ERROR, null)

    var hideOnWidget: Boolean
        get() = prefs.getBoolean(KEY_HIDE, false)
        set(v) = prefs.edit().putBoolean(KEY_HIDE, v).apply()

    /** Fetches the latest totals from your Worker. Throws on failure and records the error. */
    fun refresh() {
        val s = server ?: return
        val k = readKey ?: throw ApiException("Couldn't read the stored key. Pair this phone again.")
        try {
            val summary = Api.fetchSummary(s, k)
            prefs.edit()
                .putString(KEY_SUMMARY, Api.toJson(summary))
                .putLong(KEY_LAST_FETCH, System.currentTimeMillis())
                .remove(KEY_ERROR)
                .apply()
        } catch (e: Exception) {
            prefs.edit().putString(KEY_ERROR, e.message ?: "Couldn't reach your server.").apply()
            throw e
        }
    }

    companion object {
        private const val KEY_SERVER = "server"
        private const val KEY_READ_KEY = "read_key_enc"
        private const val KEY_SUMMARY = "summary"
        private const val KEY_LAST_FETCH = "last_fetch"
        private const val KEY_ERROR = "last_error"
        private const val KEY_HIDE = "hide_widget"

        fun money(cents: Long, whole: Boolean = false): String {
            val f = NumberFormat.getCurrencyInstance(Locale.US)
            if (whole) f.maximumFractionDigits = 0
            return f.format(BigDecimal.valueOf(cents, 2))
        }

        fun change(cents: Long?): String = when {
            cents == null -> "–"
            cents > 0 -> "+" + money(cents, whole = true)
            cents < 0 -> "−" + money(-cents, whole = true)
            else -> money(0, whole = true)
        }
    }
}
