from datetime import UTC, date, datetime, timedelta
from typing import Annotated
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

from fastapi import APIRouter, Depends, HTTPException, Query
from sqlalchemy import func, select
from sqlalchemy.orm import Session

from app.auth import require_auth
from app.config import settings
from app.db import get_session
from app.models import BalanceSnapshot, Connection
from app.money import as_utc, from_cents
from app.services.freshness import is_stale
from app.schemas import AccountBalanceOut, AccountHistoryOut, AccountSeries, HistoryOut, HistoryPoint, NetWorthOut
from app.services.networth import AccountBalance, net_worth_at, net_worth_history

router = APIRouter(prefix="/api/networth", tags=["networth"], dependencies=[Depends(require_auth)])
SessionDep = Annotated[Session, Depends(get_session)]


def _ab(ab: AccountBalance) -> AccountBalanceOut:
    a = ab.account
    return AccountBalanceOut(
        account_id=a.id, name=a.name, kind=a.kind, type=a.type, currency=a.currency,
        balance=from_cents(ab.balance_cents), as_of=ab.as_of,
    )


@router.get("", response_model=NetWorthOut)
def get_net_worth(session: SessionDep, at: datetime | None = None):
    nw = net_worth_at(session, settings.base_currency, at)
    return NetWorthOut(
        at=nw.at,
        currency=nw.currency,
        net_worth=from_cents(nw.net_worth_cents),
        assets=from_cents(nw.assets_cents),
        liabilities=from_cents(nw.liabilities_cents),
        by_type={k: from_cents(v) for k, v in nw.by_type_cents.items()},
        accounts=[_ab(b) for b in nw.balances],
        unconverted=[_ab(b) for b in nw.unconverted],
        accounts_without_balance=[a.id for a in nw.no_balance],
        stale_account_ids=[b.account.id for b in nw.balances + nw.unconverted if is_stale(b.account)],
        last_synced_at=as_utc(last) if (last := session.scalar(select(func.max(Connection.last_synced_at)))) else None,
    )


DaysQ = Annotated[int, Query(ge=1, le=3650)]
AllQ = Annotated[bool, Query(description="From the first recorded balance; overrides days")]


def _zone(
    tz: Annotated[str, Query(max_length=64, description="IANA time zone whose calendar days the points follow, "
                             "e.g. America/Chicago. The dashboard sends the browser's zone.")] = "UTC",
) -> ZoneInfo:
    try:
        return ZoneInfo(tz)
    except (ZoneInfoNotFoundError, ValueError) as e:
        raise HTTPException(422, "Unknown time zone") from e


ZoneQ = Annotated[ZoneInfo, Depends(_zone)]


def _range(session: Session, days: int, all: bool, zone: ZoneInfo) -> tuple[date, date]:
    end = datetime.now(zone).date()
    start = end - timedelta(days=days - 1)
    if all:
        first = session.scalar(select(func.min(BalanceSnapshot.as_of)))
        start = max(as_utc(first).astimezone(zone).date(), end - timedelta(days=3649)) if first else end
    return start, end


@router.get("/history", response_model=HistoryOut)
def get_history(session: SessionDep, zone: ZoneQ, days: DaysQ = 90, all: AllQ = False):
    start, end = _range(session, days, all, zone)
    points = net_worth_history(session, settings.base_currency, start, end, zone)
    return HistoryOut(
        currency=settings.base_currency,
        points=[
            HistoryPoint(
                date=p.at.date(),
                net_worth=from_cents(p.net_worth_cents),
                assets=from_cents(p.assets_cents),
                liabilities=from_cents(p.liabilities_cents),
            )
            for p in points
        ],
    )


@router.get("/history/accounts", response_model=AccountHistoryOut)
def get_account_history(session: SessionDep, zone: ZoneQ, days: DaysQ = 90, all: AllQ = False):
    """Each account's balance at the end of every day in the range (null before
    its first balance). Liabilities are amounts owed, as everywhere else."""
    start, end = _range(session, days, all, zone)
    points = net_worth_history(session, settings.base_currency, start, end, zone)
    series: dict[int, AccountSeries] = {}
    for i, p in enumerate(points):
        for b in p.balances:
            a = b.account
            s = series.get(a.id)
            if s is None:
                s = series[a.id] = AccountSeries(account_id=a.id, name=a.name, institution=a.institution,
                                                 kind=a.kind, type=a.type, values=[None] * len(points))
            s.values[i] = from_cents(b.balance_cents)
    return AccountHistoryOut(
        currency=settings.base_currency,
        dates=[p.at.date() for p in points],
        accounts=sorted(series.values(), key=lambda s: (s.kind != "asset", s.name.lower())),
    )
