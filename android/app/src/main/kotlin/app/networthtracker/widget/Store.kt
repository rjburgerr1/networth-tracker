package app.networthtracker.widget

import android.content.Context
import androidx.core.content.edit
import org.json.JSONObject
import java.math.BigDecimal

/** The numbers the server's /api/widget/summary returns. */
data class Summary(
    val currency: String,
    val netWorth: BigDecimal,
    val assets: BigDecimal,
    val liabilities: BigDecimal,
    val changeDay: BigDecimal,
    val changeMonth: BigDecimal,
    val staleAccounts: Int,
    val connectionProblems: Int,
) {
    val needsAttention get() = staleAccounts > 0 || connectionProblems > 0

    companion object {
        fun parse(json: String): Summary {
            val o = JSONObject(json)
            fun num(key: String) = BigDecimal(o.get(key).toString())
            return Summary(
                currency = o.getString("currency"),
                netWorth = num("net_worth"),
                assets = num("assets"),
                liabilities = num("liabilities"),
                changeDay = num("change_day"),
                changeMonth = num("change_month"),
                staleAccounts = o.optInt("stale_accounts"),
                connectionProblems = o.optInt("connection_problems"),
            )
        }
    }
}

/** Everything the widget and app show, read in one go. */
data class WidgetState(
    val server: String?,
    val paired: Boolean,
    val unauthorized: Boolean,
    val hideAmounts: Boolean,
    val summary: Summary?,
    val fetchedAt: Long,
    val error: String?,
)

/**
 * App-private storage (excluded from backups). The key it holds is read-only:
 * it can fetch the totals and nothing else, and can be removed from the dashboard.
 */
object Store {
    private const val FILE = "networth"
    private fun prefs(context: Context) = context.getSharedPreferences(FILE, Context.MODE_PRIVATE)

    fun server(context: Context): String? = prefs(context).getString("server", null)
    fun token(context: Context): String? = prefs(context).getString("token", null)

    fun pair(context: Context, server: String, token: String) = prefs(context).edit {
        clear()
        putString("server", server)
        putString("token", token)
    }

    fun unpair(context: Context) = prefs(context).edit { clear() }

    fun setHideAmounts(context: Context, hide: Boolean) = prefs(context).edit { putBoolean("hide", hide) }

    fun saveSuccess(context: Context, raw: String) = prefs(context).edit {
        putString("summary", raw)
        putLong("fetched_at", System.currentTimeMillis())
        remove("error")
        putBoolean("unauthorized", false)
    }

    fun saveError(context: Context, message: String, unauthorized: Boolean = false) = prefs(context).edit {
        putString("error", message)
        putBoolean("unauthorized", unauthorized)
        if (unauthorized) remove("summary")
    }

    fun state(context: Context): WidgetState {
        val p = prefs(context)
        val summary = p.getString("summary", null)?.let { runCatching { Summary.parse(it) }.getOrNull() }
        return WidgetState(
            server = p.getString("server", null),
            paired = p.getString("token", null) != null,
            unauthorized = p.getBoolean("unauthorized", false),
            hideAmounts = p.getBoolean("hide", false),
            summary = summary,
            fetchedAt = p.getLong("fetched_at", 0L),
            error = p.getString("error", null),
        )
    }
}
