"""Net worth calculation.

Net worth at time T = sum over non-archived accounts of the latest snapshot
at or before T (assets added, liabilities subtracted). Accounts in a currency
other than the base currency are reported separately until FX conversion is
added (Phase 3 price service).
"""

from bisect import bisect_right
from dataclasses import dataclass, field
from datetime import UTC, date, datetime, time, timedelta, tzinfo

from sqlalchemy import select
from sqlalchemy.orm import Session

from app.models import Account, AccountKind, BalanceSnapshot
from app.money import as_utc


@dataclass
class AccountBalance:
    account: Account
    balance_cents: int
    as_of: datetime


@dataclass
class NetWorth:
    at: datetime
    currency: str
    assets_cents: int = 0
    liabilities_cents: int = 0
    by_type_cents: dict[str, int] = field(default_factory=dict)
    balances: list[AccountBalance] = field(default_factory=list)
    unconverted: list[AccountBalance] = field(default_factory=list)  # other currencies, not in totals
    no_balance: list[Account] = field(default_factory=list)  # accounts with no snapshot yet

    @property
    def net_worth_cents(self) -> int:
        return self.assets_cents - self.liabilities_cents


def _load(session: Session) -> tuple[list[Account], dict[int, list[BalanceSnapshot]]]:
    accounts = list(session.scalars(select(Account).where(Account.is_archived.is_(False)).order_by(Account.id)))
    snaps: dict[int, list[BalanceSnapshot]] = {a.id: [] for a in accounts}
    if accounts:
        rows = session.scalars(
            select(BalanceSnapshot)
            .where(BalanceSnapshot.account_id.in_(snaps.keys()))
            .order_by(BalanceSnapshot.account_id, BalanceSnapshot.as_of, BalanceSnapshot.id)
        )
        for s in rows:
            snaps[s.account_id].append(s)
    return accounts, snaps


def _compute(
    accounts: list[Account],
    snaps: dict[int, list[BalanceSnapshot]],
    times: dict[int, list[datetime]],
    at: datetime,
    base_currency: str,
) -> NetWorth:
    result = NetWorth(at=at, currency=base_currency)
    for account in accounts:
        idx = bisect_right(times[account.id], at)
        if idx == 0:
            result.no_balance.append(account)
            continue
        snap = snaps[account.id][idx - 1]
        ab = AccountBalance(account, snap.balance_cents, times[account.id][idx - 1])
        if account.currency != base_currency:
            result.unconverted.append(ab)
            continue
        result.balances.append(ab)
        signed = ab.balance_cents if account.kind == AccountKind.asset else -ab.balance_cents
        if account.kind == AccountKind.asset:
            result.assets_cents += ab.balance_cents
        else:
            result.liabilities_cents += ab.balance_cents
        key = account.type.value
        result.by_type_cents[key] = result.by_type_cents.get(key, 0) + signed
    return result


def _times(snaps: dict[int, list[BalanceSnapshot]]) -> dict[int, list[datetime]]:
    return {aid: [as_utc(s.as_of) for s in rows] for aid, rows in snaps.items()}


def net_worth_at(session: Session, base_currency: str, at: datetime | None = None) -> NetWorth:
    at = as_utc(at) if at else datetime.now(UTC)
    accounts, snaps = _load(session)
    return _compute(accounts, snaps, _times(snaps), at, base_currency)


def net_worth_history(
    session: Session, base_currency: str, start: date, end: date, tz: tzinfo = UTC
) -> list[NetWorth]:
    """One point per calendar day in tz, valued at the end of that day there."""
    accounts, snaps = _load(session)
    times = _times(snaps)
    points = []
    day = start
    while day <= end:
        # Midnight in tz, then back 1us. Done in UTC so DST-length days come out right.
        next_midnight = datetime.combine(day + timedelta(days=1), time.min, tzinfo=tz).astimezone(UTC)
        end_of_day = (next_midnight - timedelta(microseconds=1)).astimezone(tz)
        points.append(_compute(accounts, snaps, times, end_of_day, base_currency))
        day += timedelta(days=1)
    return points
