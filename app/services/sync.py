"""Pull balances from providers into accounts and snapshots.

Sign convention: providers report money owed as negative. Our liability
accounts store the amount owed as positive, so liability balances are
negated on the way in (a card with -812.25 is stored as 812.25 owed;
a card with a +20 credit is stored as -20 owed).

Every non-skipped attempt is logged as a SyncRun. When a connection goes
from healthy to needing attention (or back), an alert is sent.
"""

import json
import logging
import threading
from dataclasses import dataclass, field
from datetime import UTC, datetime, timedelta

from sqlalchemy import delete, select
from sqlalchemy.orm import Session

from app import crypto
from app.config import settings
from app.models import Account, AccountKind, BalanceSnapshot, Connection, ConnectionStatus, SyncRun
from app.money import as_utc, to_cents
from app.providers import get_provider
from app.providers.base import ProviderAuthError, ProviderError, ProviderUnavailable
from app.services import alerts, classify

log = logging.getLogger("networth.sync")

# One sync at a time across the scheduler and API, so two runs can't write
# duplicate snapshots or burn the provider's daily request quota.
_lock = threading.Lock()


@dataclass
class SyncResult:
    connection_id: int
    status: str  # "ok", "partial", "skipped", "busy", "auth_error", "unavailable", "error"
    accounts_created: int = 0
    accounts_seen: int = 0
    snapshots_added: int = 0
    errors: list[dict] = field(default_factory=list)
    message: str | None = None


def stored_cents(kind: AccountKind, provider_balance) -> int:
    cents = to_cents(provider_balance)
    return -cents if kind == AccountKind.liability else cents


def _latest(session: Session, account_id: int) -> BalanceSnapshot | None:
    return session.scalars(
        select(BalanceSnapshot)
        .where(BalanceSnapshot.account_id == account_id)
        .order_by(BalanceSnapshot.as_of.desc(), BalanceSnapshot.id.desc())
        .limit(1)
    ).first()


def _error_dict(e: ProviderError) -> dict:
    return {"code": e.code, "message": e.message, "account_external_id": e.external_account_id}


def _fetch_and_store(session: Session, conn: Connection, result: SyncResult, now: datetime) -> None:
    provider = get_provider(conn.provider)
    try:
        fetched = provider.fetch(crypto.decrypt(conn.encrypted_secret or ""))
    except ProviderAuthError as e:
        conn.status, conn.last_error = ConnectionStatus.needs_reauth, str(e)
        result.status, result.message = "auth_error", str(e)
        return
    except ProviderUnavailable as e:
        conn.status, conn.last_error = ConnectionStatus.error, str(e)
        result.status, result.message = "unavailable", str(e)
        return

    existing = {
        a.external_id: a for a in session.scalars(select(Account).where(Account.connection_id == conn.id))
    }
    for pa in fetched.accounts:
        result.accounts_seen += 1
        account = existing.get(pa.external_id)
        if account is None:
            account_type, kind = classify.guess(pa.name, pa.balance)
            account = Account(
                connection_id=conn.id,
                external_id=pa.external_id,
                name=pa.name,
                institution=pa.institution,
                type=account_type,
                kind=kind,
                currency=pa.currency,
                is_manual=False,
            )
            session.add(account)
            session.flush()
            existing[pa.external_id] = account
            result.accounts_created += 1
        # Name/type/kind are left alone on existing accounts so your edits stick.
        account.last_seen_at = now
        account.provider_balance_date = pa.balance_date

        cents = stored_cents(account.kind, pa.balance)
        latest = _latest(session, account.id)
        if latest and latest.balance_cents == cents:
            continue  # unchanged; history carries the last value forward
        # Banks sometimes date balances ahead (time zones, next business day);
        # a future date would hide the balance from "now", so cap it.
        as_of = min(pa.balance_date, now)
        session.add(BalanceSnapshot(account_id=account.id, balance_cents=cents, as_of=as_of, source=conn.provider))
        result.snapshots_added += 1

    result.errors = [_error_dict(e) for e in fetched.errors]
    conn.last_synced_at = now
    conn.status = ConnectionStatus.active
    conn.last_error = json.dumps(result.errors) if result.errors else None
    if result.errors:
        result.status = "partial"


def _is_problem(result: SyncResult, prev: SyncRun | None) -> bool:
    if result.status in ("auth_error", "error"):
        return True
    if result.status == "unavailable":
        # One network blip isn't worth a notification; two in a row is.
        return prev is not None and prev.status == "unavailable"
    if result.status == "partial":
        # A bank login inside SimpleFIN needs fixing.
        return any(e["code"].startswith(("con.auth", "gen.auth")) for e in result.errors)
    return False


def _record_and_alert(session: Session, conn: Connection, result: SyncResult, trigger: str, started: datetime) -> None:
    prev = session.scalars(
        select(SyncRun).where(SyncRun.connection_id == conn.id).order_by(SyncRun.id.desc()).limit(1)
    ).first()
    problem = _is_problem(result, prev)
    detail = result.message or ("; ".join(e["message"] for e in result.errors) if result.errors else None)
    session.add(
        SyncRun(
            connection_id=conn.id,
            trigger=trigger,
            started_at=started,
            finished_at=datetime.now(UTC),
            status=result.status,
            accounts_seen=result.accounts_seen,
            snapshots_added=result.snapshots_added,
            message=detail,
            problem=problem,
        )
    )
    session.commit()

    was_problem = bool(prev and prev.problem)
    if problem and not was_problem:
        alerts.send(f"Net worth sync problem: {conn.name}", detail or result.status)
    elif was_problem and not problem and result.status in ("ok", "partial"):
        alerts.send(f"Net worth sync recovered: {conn.name}", "Syncing normally again.", tags="white_check_mark")


def _sync_one(session: Session, conn: Connection, force: bool, trigger: str) -> SyncResult:
    result = SyncResult(connection_id=conn.id, status="ok")
    now = datetime.now(UTC)

    if conn.status == ConnectionStatus.disabled:
        result.status, result.message = "skipped", "Connection is disabled"
        return result
    if (
        not force
        and conn.last_synced_at
        and now - as_utc(conn.last_synced_at) < timedelta(minutes=settings.sync_min_interval_minutes)
    ):
        result.status = "skipped"
        result.message = f"Synced less than {settings.sync_min_interval_minutes} min ago (use force to override)"
        return result

    try:
        _fetch_and_store(session, conn, result, now)
        session.commit()
    except Exception as e:  # unexpected (bug, bad key, DB error): log it, keep the scheduler alive
        session.rollback()
        log.exception("Sync of connection %s failed", conn.id)
        result = SyncResult(connection_id=conn.id, status="error", message=f"Unexpected error: {type(e).__name__}: {e}"[:300])
        conn.status, conn.last_error = ConnectionStatus.error, result.message
        session.commit()

    _record_and_alert(session, conn, result, trigger, now)
    log.info("Sync %s (%s): %s, %d new balances", conn.name, trigger, result.status, result.snapshots_added)
    return result


def sync_connection(session: Session, conn: Connection, force: bool = False, trigger: str = "manual") -> SyncResult:
    if not _lock.acquire(blocking=False):
        return SyncResult(connection_id=conn.id, status="busy", message="Another sync is running; try again shortly")
    try:
        return _sync_one(session, conn, force, trigger)
    finally:
        _lock.release()


def sync_all(session: Session, force: bool = False, trigger: str = "manual") -> list[SyncResult]:
    if not _lock.acquire(blocking=False):
        return [SyncResult(connection_id=0, status="busy", message="Another sync is running; try again shortly")]
    try:
        conns = list(session.scalars(select(Connection).where(Connection.status != ConnectionStatus.disabled)))
        return [_sync_one(session, c, force, trigger) for c in conns]
    finally:
        _lock.release()


def prune_sync_log(session: Session) -> int:
    cutoff = datetime.now(UTC) - timedelta(days=settings.sync_log_retention_days)
    deleted = session.execute(delete(SyncRun).where(SyncRun.started_at < cutoff)).rowcount
    session.commit()
    return deleted or 0
