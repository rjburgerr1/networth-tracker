package com.networth.widget

import android.net.Uri
import org.json.JSONObject
import java.io.IOException
import java.net.URI
import java.net.URL
import javax.net.ssl.HttpsURLConnection

data class Summary(
    val totalCents: Long,
    val todayCents: Long?,
    val monthCents: Long?,
    val lastSyncOk: Long?,
    val warnings: List<String>,
    /** Two #rrggbb colors from the local weather, or null when no location is set. */
    val weatherColors: List<String>? = null,
    val weatherLabel: String? = null,
)

data class Pairing(val server: String, val key: String)

class ApiException(message: String) : IOException(message)

/** Reads totals from your own Cloudflare Worker with a read-only key. */
object Api {
    private val keyPattern = Regex("k=(nwk_[A-Za-z0-9_-]{20,})")

    /**
     * Accepts the line the admin page shows, like https://networth.you.workers.dev#k=nwk_…,
     * or its tappable link, networthwidget://pair?url=<that line, URL-encoded>.
     */
    fun parsePairing(text: String): Pairing {
        var t = text.trim()
        if (t.startsWith("networthwidget://pair?")) t = Uri.parse(t).getQueryParameter("url").orEmpty()
        val key = keyPattern.find(t)?.groupValues?.get(1)
            ?: throw ApiException("That doesn't contain a read key. Copy the Android line from the admin page.")
        val uri = try { URI(t.substringBefore('#')) } catch (e: Exception) { null }
        if (uri?.scheme != "https" || uri.host.isNullOrEmpty()) {
            throw ApiException("The address must start with https://")
        }
        val port = if (uri.port != -1) ":${uri.port}" else ""
        return Pairing("https://${uri.host}$port", key)
    }

    fun fetchSummary(server: String, key: String): Summary {
        val conn = URL("$server/api/summary").openConnection() as HttpsURLConnection
        try {
            conn.setRequestProperty("Authorization", "Bearer $key")
            conn.setRequestProperty("Accept", "application/json")
            conn.useCaches = false
            conn.connectTimeout = 15_000
            conn.readTimeout = 30_000
            when (conn.responseCode) {
                200 -> {}
                401 -> throw ApiException("This phone's key was removed or is wrong. Pair it again.")
                else -> throw ApiException("Your server returned ${conn.responseCode}.")
            }
            return parse(conn.inputStream.bufferedReader().readText())
        } finally {
            conn.disconnect()
        }
    }

    fun parse(body: String): Summary {
        val o = JSONObject(body)
        fun optLong(name: String): Long? = if (o.isNull(name) || !o.has(name)) null else o.getLong(name)
        val w = o.optJSONArray("warnings")
        val wx = o.optJSONObject("weather")
        val colors = wx?.optJSONArray("colors")?.let { arr -> (0 until arr.length()).map { arr.getString(it) } }
            ?.filter { it.matches(Regex("#[0-9a-fA-F]{6}")) }?.takeIf { it.size == 2 }
        val label = wx?.let {
            if (it.has("label")) it.optString("label") else "${it.optInt("temp_f")}°F ${it.optString("condition")}".trim()
        }
        return Summary(
            totalCents = o.getLong("total_cents"),
            todayCents = optLong("change_today_cents"),
            monthCents = optLong("change_30d_cents"),
            lastSyncOk = optLong("last_sync_ok"),
            warnings = if (w == null) emptyList() else (0 until w.length()).map { w.getString(it) },
            weatherColors = colors,
            weatherLabel = label,
        )
    }

    fun toJson(s: Summary): String = JSONObject()
        .put("total_cents", s.totalCents)
        .put("change_today_cents", s.todayCents ?: JSONObject.NULL)
        .put("change_30d_cents", s.monthCents ?: JSONObject.NULL)
        .put("last_sync_ok", s.lastSyncOk ?: JSONObject.NULL)
        .put("warnings", org.json.JSONArray(s.warnings))
        .put("weather", if (s.weatherColors == null) JSONObject.NULL else JSONObject()
            .put("colors", org.json.JSONArray(s.weatherColors))
            .put("label", s.weatherLabel))
        .toString()
}
