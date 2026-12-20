"use strict";

const $ = (id) => document.getElementById(id);

async function call(method, path, body) {
  const res = await fetch(path, {
    method,
    headers: body ? { "Content-Type": "application/json" } : {},
    body: body ? JSON.stringify(body) : undefined,
    credentials: "same-origin",
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || data.message || `Request failed (${res.status}).`);
  return data;
}

function show(message, ok) {
  $("status").textContent = message;
  $("status").style.color = ok ? "var(--pos)" : "";
}

async function refresh() {
  let s;
  try { s = await call("GET", "/api/plaid"); } catch (e) {
    $("state").textContent = e.message;
    return;
  }
  $("state").textContent = !s.configured ? "Set PLAID_CLIENT_ID and PLAID_SECRET on the Worker first."
    : s.connected ? `Connected: ${s.institution}. Its accounts are in the Accounts tab.` : "Not connected.";
  $("sandbox-help").hidden = s.env !== "sandbox";
  $("production-help").hidden = s.env !== "production";
  $("link").hidden = !s.configured || s.connected;
  $("quick").hidden = $("link").hidden || s.env !== "sandbox";
  $("sync").hidden = $("disconnect").hidden = !s.connected;
}

async function run(button, work) {
  button.disabled = true;
  show("");
  try {
    const r = await work();
    show(r.message || "Done.", r.ok !== false);
  } catch (e) {
    show(e.message);
  } finally {
    button.disabled = false;
    refresh();
  }
}

async function connectWithLink() {
  const { link_token } = await call("POST", "/api/plaid/link-token");
  const result = await new Promise((resolve, reject) => {
    window.Plaid.create({
      token: link_token,
      onSuccess: (public_token, metadata) => resolve({ public_token, institution: metadata.institution?.name }),
      onExit: (err) => reject(new Error(err ? err.display_message || err.error_message : "Closed without connecting.")),
    }).open();
  });
  const r = await call("POST", "/api/plaid/exchange", result);
  // Opened from the Integrations tab: go back there.
  if (r.ok && fromAdmin) location.replace("/#integrations");
  return r;
}

const fromAdmin = new URLSearchParams(location.search).get("connect") === "1";
$("link").addEventListener("click", () => run($("link"), connectWithLink));
$("quick").addEventListener("click", () => run($("quick"), () => call("POST", "/api/plaid/sandbox")));
$("sync").addEventListener("click", () => run($("sync"), () => call("POST", "/api/plaid/sync")));
$("disconnect").addEventListener("click", () => {
  if (confirm("Disconnect Plaid and remove its accounts and their history?")) {
    run($("disconnect"), () => call("DELETE", "/api/plaid"));
  }
});

refresh();
if (fromAdmin) run($("link"), connectWithLink);
