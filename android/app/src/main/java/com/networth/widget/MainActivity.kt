package com.networth.widget

import android.content.Intent
import android.graphics.Color
import android.net.Uri
import android.os.Bundle
import android.text.format.DateUtils
import android.view.View
import android.view.WindowManager
import android.widget.Button
import android.widget.CheckBox
import android.widget.EditText
import android.widget.TextView
import android.widget.Toast
import androidx.appcompat.app.AlertDialog
import androidx.appcompat.app.AppCompatActivity
import androidx.lifecycle.lifecycleScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

class MainActivity : AppCompatActivity() {
    private lateinit var store: Store
    private var totalColor = Color.BLACK

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        // Keep balances out of screenshots and the recent-apps preview.
        window.setFlags(WindowManager.LayoutParams.FLAG_SECURE, WindowManager.LayoutParams.FLAG_SECURE)
        setContentView(R.layout.activity_main)
        store = Store(this)
        totalColor = findViewById<TextView>(R.id.total).currentTextColor

        findViewById<Button>(R.id.refresh).setOnClickListener { refresh() }
        findViewById<Button>(R.id.pair).setOnClickListener { pair() }
        findViewById<Button>(R.id.unpair).setOnClickListener { confirmUnpair() }
        findViewById<Button>(R.id.open_admin).setOnClickListener {
            store.server?.let { startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(it))) }
        }
        findViewById<CheckBox>(R.id.hide_widget).apply {
            isChecked = store.hideOnWidget
            setOnCheckedChangeListener { _, on -> store.hideOnWidget = on; changed() }
        }
        // Not again after a rotation.
        if (savedInstanceState == null) handlePairingLink(intent)
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        handlePairingLink(intent)
    }

    override fun onResume() {
        super.onResume()
        render()
        if (store.isPaired && System.currentTimeMillis() - store.lastFetch > 60_000) refresh()
    }

    private fun changed() {
        render()
        NetWorthWidget.updateAll(this)
    }

    private fun render() {
        val s = store.summary
        findViewById<TextView>(R.id.total).apply {
            text = s?.let { Store.money(it.totalCents) } ?: "–"
            setTextColor(if (s != null && s.totalCents < 0) Color.parseColor("#B91C1C") else totalColor)
            val colors = s?.weatherColors
            paint.shader = if (colors == null) null else {
                val w = paint.measureText(text.toString()).coerceAtLeast(1f)
                android.graphics.LinearGradient(0f, 0f, w, 0f,
                    Color.parseColor(colors[0]), Color.parseColor(colors[1]), android.graphics.Shader.TileMode.CLAMP)
            }
            // Pale weather colors need a dark background to read well.
            setBackgroundColor(if (colors == null) Color.TRANSPARENT else Color.parseColor("#181B21"))
            invalidate()
        }
        findViewById<TextView>(R.id.changes).text =
            s?.let { "Today ${Store.change(it.todayCents)}   ·   30 days ${Store.change(it.monthCents)}" } ?: ""
        findViewById<TextView>(R.id.updated).text = listOfNotNull(
            s?.weatherLabel,
            s?.lastSyncOk?.let { "Balances synced " + DateUtils.getRelativeTimeSpanString(it * 1000) },
        ).joinToString("  ·  ")
        findViewById<TextView>(R.id.warnings).apply {
            val w = s?.warnings.orEmpty()
            text = w.joinToString("\n") { "⚠ $it" }
            visibility = if (w.isEmpty()) View.GONE else View.VISIBLE
        }
        findViewById<TextView>(R.id.error).apply {
            text = store.lastError.orEmpty()
            visibility = if (store.lastError.isNullOrEmpty()) View.GONE else View.VISIBLE
        }
        findViewById<TextView>(R.id.pair_state).text =
            store.server?.let { "Paired with $it" } ?: "Not paired. In your admin page, create a key under \"Wall displays and phones\" and tap the Android link on this device or paste the Android line here."
        findViewById<Button>(R.id.unpair).isEnabled = store.isPaired
        findViewById<Button>(R.id.refresh).isEnabled = store.isPaired
        findViewById<Button>(R.id.open_admin).isEnabled = store.isPaired
    }

    private fun pair() {
        val input = findViewById<EditText>(R.id.pairing)
        val pairing = try {
            Api.parsePairing(input.text.toString())
        } catch (e: Exception) {
            toast(e.message ?: "That isn't a pairing line.")
            return
        }
        store.pair(pairing)
        input.text.clear()
        refresh()
    }

    /** Any web page can open a pairing link, so ask before using the server it names. */
    private fun handlePairingLink(intent: Intent) {
        if (intent.action != Intent.ACTION_VIEW) return
        if (intent.flags and Intent.FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY != 0) return
        val link = intent.dataString ?: return
        val pairing = try {
            Api.parsePairing(link)
        } catch (e: Exception) {
            toast("That pairing link isn't valid. Create a new key in the admin page.")
            return
        }
        val replaces = store.server?.let { "\n\nThis replaces the current pairing with $it." }.orEmpty()
        AlertDialog.Builder(this)
            .setTitle("Pair this device?")
            .setMessage("Only continue if this is your own server:\n${pairing.server}$replaces")
            .setPositiveButton("Pair") { _, _ -> store.pair(pairing); refresh() }
            .setNegativeButton("Cancel", null)
            .show()
    }

    private fun refresh() {
        findViewById<Button>(R.id.refresh).isEnabled = false
        lifecycleScope.launch {
            try {
                withContext(Dispatchers.IO) { store.refresh() }
            } catch (e: Exception) {
                // Saved in store.lastError and shown by render().
            } finally {
                changed()
            }
        }
    }

    private fun confirmUnpair() {
        AlertDialog.Builder(this)
            .setTitle("Unpair this phone?")
            .setMessage("The key and cached totals are deleted from this phone. Also remove its key in the admin page.")
            .setPositiveButton("Unpair") { _, _ -> store.unpair(); changed() }
            .setNegativeButton("Cancel", null)
            .show()
    }

    private fun toast(msg: String) = Toast.makeText(this, msg, Toast.LENGTH_LONG).show()
}
