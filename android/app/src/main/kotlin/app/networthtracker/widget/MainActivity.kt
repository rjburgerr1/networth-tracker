package app.networthtracker.widget

import android.content.Intent
import androidx.core.net.toUri
import android.os.Build
import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.compose.foundation.isSystemInDarkTheme
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Button
import androidx.compose.material3.Card
import androidx.compose.material3.CardDefaults
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.darkColorScheme
import androidx.compose.material3.dynamicDarkColorScheme
import androidx.compose.material3.dynamicLightColorScheme
import androidx.compose.material3.lightColorScheme
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.glance.appwidget.updateAll
import kotlinx.coroutines.launch

/** A pairing request from a scanned QR code: networthwidget://pair?url=...&token=... */
data class PairRequest(val server: String, val token: String)

class MainActivity : ComponentActivity() {
    private var pairRequest by mutableStateOf<PairRequest?>(null)

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        enableEdgeToEdge()
        pairRequest = parsePairIntent(intent)
        setContent {
            val dark = isSystemInDarkTheme()
            val scheme = when {
                Build.VERSION.SDK_INT >= 31 && dark -> dynamicDarkColorScheme(this)
                Build.VERSION.SDK_INT >= 31 -> dynamicLightColorScheme(this)
                dark -> darkColorScheme()
                else -> lightColorScheme()
            }
            MaterialTheme(colorScheme = scheme) {
                SetupScreen(pairRequest, onPairRequestHandled = { pairRequest = null })
            }
        }
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        parsePairIntent(intent)?.let { pairRequest = it }
    }

    private fun parsePairIntent(intent: Intent?): PairRequest? {
        val data = intent?.data ?: return null
        if (data.scheme != "networthwidget" || data.host != "pair") return null
        val server = data.getQueryParameter("url")?.let(Api::normalizeServer) ?: return null
        val token = data.getQueryParameter("token")?.takeIf { it.startsWith("nwt_") } ?: return null
        return PairRequest(server, token)
    }
}

@Composable
private fun SetupScreen(pairRequest: PairRequest?, onPairRequestHandled: () -> Unit) {
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    var tick by remember { mutableIntStateOf(0) }
    val state = remember(tick) { Store.state(context) }
    var server by remember { mutableStateOf(Store.server(context) ?: "") }
    var token by remember { mutableStateOf("") }
    var busy by remember { mutableStateOf(false) }
    var message by remember { mutableStateOf<String?>(null) }

    fun connect(rawServer: String, rawToken: String) {
        val s = Api.normalizeServer(rawServer)
        val t = rawToken.trim()
        if (s == null) { message = "Enter an address starting with https:// or http://"; return }
        if (!t.startsWith("nwt_")) { message = "The key starts with nwt_. Copy it from the dashboard's Settings page."; return }
        busy = true
        message = "Connecting…"
        scope.launch {
            when (val r = Api.fetchSummary(s, t)) {
                is FetchResult.Ok -> {
                    Store.pair(context, s, t)
                    Store.saveSuccess(context, r.raw)
                    SyncWorker.schedule(context)
                    NetWorthWidget().updateAll(context)
                    server = s
                    token = ""
                    message = "Paired. Add the widget: long-press your home screen, tap Widgets, then Net Worth."
                }
                FetchResult.Unauthorized -> message = "The server didn't accept that key. Create a new pairing code in Settings."
                is FetchResult.Failed -> message = r.message
            }
            busy = false
            tick++
        }
    }

    Scaffold { padding ->
        Column(
            modifier = Modifier.fillMaxSize().padding(padding).verticalScroll(rememberScrollState()).padding(20.dp),
            verticalArrangement = Arrangement.spacedBy(16.dp),
        ) {
            Text("Net Worth widget", style = MaterialTheme.typography.headlineSmall)

            if (pairRequest != null) {
                Card(colors = CardDefaults.cardColors(containerColor = MaterialTheme.colorScheme.secondaryContainer)) {
                    Column(Modifier.padding(16.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                        Text("Pair with ${pairRequest.server.toUri().host}?", fontWeight = FontWeight.SemiBold)
                        Text(
                            "Only continue if you just scanned this code on your own dashboard. " +
                                "The widget will show totals from ${pairRequest.server}.",
                            style = MaterialTheme.typography.bodyMedium,
                        )
                        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                            Button(enabled = !busy, onClick = {
                                connect(pairRequest.server, pairRequest.token)
                                onPairRequestHandled()
                            }) { Text("Pair") }
                            TextButton(onClick = onPairRequestHandled) { Text("Cancel") }
                        }
                    }
                }
            }

            val summary = state.summary
            if (state.paired && summary != null) {
                Card {
                    Column(Modifier.padding(16.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
                        Text("Net worth", style = MaterialTheme.typography.labelLarge)
                        Text(Format.money(summary.netWorth, summary.currency), fontSize = 32.sp, fontWeight = FontWeight.Bold)
                        Text(
                            "${Format.signed(summary.changeDay, summary.currency)} today · " +
                                "${Format.signed(summary.changeMonth, summary.currency)} in 30 days",
                            style = MaterialTheme.typography.bodyMedium,
                        )
                        Text(
                            state.error?.let { "Last try failed: $it" } ?: Format.updatedAt(context, state.fetchedAt),
                            style = MaterialTheme.typography.bodySmall,
                        )
                        if (summary.connectionProblems > 0) Text("A bank connection needs attention on the dashboard.", style = MaterialTheme.typography.bodySmall)
                        if (summary.staleAccounts > 0) Text("${summary.staleAccounts} account(s) haven't updated recently.", style = MaterialTheme.typography.bodySmall)
                    }
                }
                Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    Button(enabled = !busy, onClick = {
                        busy = true
                        scope.launch { Updater.refresh(context); busy = false; tick++ }
                    }) { Text("Refresh now") }
                    OutlinedButton(onClick = {
                        state.server?.let { context.startActivity(Intent(Intent.ACTION_VIEW, it.toUri())) }
                    }) { Text("Open dashboard") }
                }
                Row(verticalAlignment = Alignment.CenterVertically) {
                    Column(Modifier.weight(1f)) {
                        Text("Hide amounts on the widget")
                        Text("For when others can see your home screen.", style = MaterialTheme.typography.bodySmall)
                    }
                    Switch(checked = state.hideAmounts, onCheckedChange = {
                        Store.setHideAmounts(context, it)
                        scope.launch { NetWorthWidget().updateAll(context) }
                        tick++
                    })
                }
            } else if (state.unauthorized) {
                Text("This phone was removed from the dashboard. Pair it again below.")
            }

            Text(if (state.paired) "Change server" else "Pair with your server", style = MaterialTheme.typography.titleMedium)
            Text(
                "On your dashboard, open Settings → Phone widget → Pair a phone, then scan the QR code with your camera. " +
                    "Or enter the details here.",
                style = MaterialTheme.typography.bodyMedium,
            )
            OutlinedTextField(
                value = server, onValueChange = { server = it }, singleLine = true,
                label = { Text("Server address") }, placeholder = { Text("https://networth.example.com") },
                keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Uri),
                modifier = Modifier.fillMaxWidth(),
            )
            OutlinedTextField(
                value = token, onValueChange = { token = it }, singleLine = true,
                label = { Text("Widget key (nwt_…)") },
                visualTransformation = PasswordVisualTransformation(),
                keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Password),
                modifier = Modifier.fillMaxWidth(),
            )
            Row(verticalAlignment = Alignment.CenterVertically) {
                Button(enabled = !busy, onClick = { connect(server, token) }) { Text("Save and test") }
                Spacer(Modifier.width(8.dp))
                if (state.paired) {
                    TextButton(onClick = {
                        Store.unpair(context)
                        SyncWorker.cancel(context)
                        scope.launch { NetWorthWidget().updateAll(context) }
                        message = "Unpaired. Also remove this phone under Settings → Phone widget on the dashboard."
                        tick++
                    }) { Text("Unpair") }
                }
            }
            message?.let { Text(it, style = MaterialTheme.typography.bodyMedium) }
        }
    }
}
