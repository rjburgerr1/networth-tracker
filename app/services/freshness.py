from datetime import UTC, datetime, timedelta

from app.config import settings
from app.models import Account
from app.money import as_utc


def is_stale(account: Account, now: datetime | None = None) -> bool:
    """A synced account is stale if the provider hasn't returned it, or hasn't
    reported a new balance date, within NETWORTH_STALE_AFTER_DAYS. Manual
    accounts (house, car) are never stale; you update them when you want."""
    if account.is_manual:
        return False
    now = now or datetime.now(UTC)
    cutoff = now - timedelta(days=settings.stale_after_days)
    if account.last_seen_at is None or account.provider_balance_date is None:
        return True
    return as_utc(account.last_seen_at) < cutoff or as_utc(account.provider_balance_date) < cutoff
