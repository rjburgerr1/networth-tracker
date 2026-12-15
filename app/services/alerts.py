"""Failure alerts.

POSTs a short plain-text message to NETWORTH_ALERT_URL. With ntfy.sh
(https://ntfy.sh/<topic>) and the ntfy Android app, this is a free push
notification. ntfy.sh topics are readable by anyone who knows the name, so
use a long random topic. Alerts contain connection/bank names and error
text only, never balances.
"""

import logging

import httpx

from app.config import settings

log = logging.getLogger("networth.alerts")

# Swappable in tests.
transport: httpx.BaseTransport | None = None


def send(title: str, message: str, tags: str = "warning") -> bool:
    log.warning("ALERT %s: %s", title, message)
    if not settings.alert_url:
        return False
    try:
        with httpx.Client(transport=transport, timeout=15) as client:
            resp = client.post(
                settings.alert_url,
                content=message.encode(),
                headers={"Title": title, "Tags": tags, "Content-Type": "text/plain; charset=utf-8"},
            )
        if resp.status_code >= 400:
            log.error("Alert delivery failed: HTTP %s", resp.status_code)
            return False
        return True
    except httpx.HTTPError as e:
        log.error("Alert delivery failed: %s", type(e).__name__)
        return False
