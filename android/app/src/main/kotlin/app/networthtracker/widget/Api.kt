package app.networthtracker.widget

import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import java.io.IOException
import java.net.HttpURLConnection
import java.net.URL

sealed interface FetchResult {
    data class Ok(val summary: Summary, val raw: String) : FetchResult
    data object Unauthorized : FetchResult
    data class Failed(val message: String) : FetchResult
}

object Api {
    /** "https://host/" -> "https://host"; null if it isn't an http(s) address. */
    fun normalizeServer(input: String): String? {
        val s = input.trim().trimEnd('/')
        val ok = (s.startsWith("https://") || s.startsWith("http://")) &&
            runCatching { URL(s).host.isNotEmpty() }.getOrDefault(false)
        return if (ok) s else null
    }

    suspend fun fetchSummary(server: String, token: String): FetchResult = withContext(Dispatchers.IO) {
        val conn = try {
            URL("$server/api/widget/summary").openConnection() as HttpURLConnection
        } catch (e: IOException) {
            return@withContext FetchResult.Failed("That server address isn't valid")
        }
        try {
            conn.connectTimeout = 15_000
            conn.readTimeout = 20_000
            conn.instanceFollowRedirects = false
            conn.setRequestProperty("Authorization", "Bearer $token")
            conn.setRequestProperty("Accept", "application/json")
            when (val code = conn.responseCode) {
                200 -> {
                    val raw = conn.inputStream.bufferedReader().use { it.readText() }
                    runCatching { FetchResult.Ok(Summary.parse(raw), raw) }
                        .getOrElse { FetchResult.Failed("The server's reply wasn't understood") }
                }
                401 -> FetchResult.Unauthorized
                404 -> FetchResult.Failed("Server found, but it doesn't have the widget API. Update the server.")
                in 300..399 -> FetchResult.Failed("The server redirected (HTTP $code). Check the address, e.g. https vs http.")
                else -> FetchResult.Failed("The server returned HTTP $code")
            }
        } catch (e: IOException) {
            FetchResult.Failed("Can't reach the server")
        } finally {
            conn.disconnect()
        }
    }
}
