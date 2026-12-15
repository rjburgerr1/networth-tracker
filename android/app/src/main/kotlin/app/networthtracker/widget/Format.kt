package app.networthtracker.widget

import android.content.Context
import android.text.format.DateFormat
import java.math.BigDecimal
import java.math.RoundingMode
import java.text.NumberFormat
import java.util.Currency
import java.util.Date

object Format {
    const val HIDDEN = "••••••"

    fun money(value: BigDecimal, currency: String, forceCents: Boolean = false): String {
        val f = NumberFormat.getCurrencyInstance()
        runCatching { f.currency = Currency.getInstance(currency) }
        val digits = if (forceCents || value.abs() < BigDecimal(10_000)) 2 else 0
        f.minimumFractionDigits = digits
        f.maximumFractionDigits = digits
        f.roundingMode = RoundingMode.HALF_UP
        return f.format(value)
    }

    /** "+$150" or "−$150", using a true minus sign. */
    fun signed(value: BigDecimal, currency: String): String {
        val body = money(value.abs(), currency)
        return when (value.signum()) {
            1 -> "+$body"
            -1 -> "−$body"
            else -> body
        }
    }

    fun updatedAt(context: Context, millis: Long): String {
        if (millis == 0L) return "Not updated yet"
        val date = Date(millis)
        val sameDay = DateFormat.format("yyyyMMdd", date) == DateFormat.format("yyyyMMdd", Date())
        val time = DateFormat.getTimeFormat(context).format(date)
        return if (sameDay) "Updated $time" else "Updated ${DateFormat.getMediumDateFormat(context).format(date)}"
    }
}
