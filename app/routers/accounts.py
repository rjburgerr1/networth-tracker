from typing import Annotated

from fastapi import APIRouter, Depends, HTTPException, Query, status
from sqlalchemy import select
from sqlalchemy.orm import Session

from app.auth import require_auth
from app.db import get_session
from app.models import DEFAULT_KIND, Account, AccountKind, BalanceSnapshot
from app.money import as_utc, from_cents, to_cents
from app.services.freshness import is_stale
from app.schemas import AccountCreate, AccountOut, AccountUpdate, BalanceCreate, BalanceOut

router = APIRouter(prefix="/api/accounts", tags=["accounts"], dependencies=[Depends(require_auth)])
SessionDep = Annotated[Session, Depends(get_session)]


def _get(session: Session, account_id: int) -> Account:
    account = session.get(Account, account_id)
    if account is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "Account not found")
    return account


def _latest(session: Session, account_id: int) -> BalanceSnapshot | None:
    return session.scalars(
        select(BalanceSnapshot)
        .where(BalanceSnapshot.account_id == account_id)
        .order_by(BalanceSnapshot.as_of.desc(), BalanceSnapshot.id.desc())
        .limit(1)
    ).first()


def _out(session: Session, account: Account) -> AccountOut:
    out = AccountOut.model_validate(account)
    out.last_seen_at = as_utc(account.last_seen_at) if account.last_seen_at else None
    out.is_stale = is_stale(account)
    if snap := _latest(session, account.id):
        out.balance = from_cents(snap.balance_cents)
        out.balance_as_of = as_utc(snap.as_of)
    return out


def _snapshot_out(s: BalanceSnapshot) -> BalanceOut:
    return BalanceOut(
        id=s.id, account_id=s.account_id, balance=from_cents(s.balance_cents), as_of=as_utc(s.as_of), source=s.source
    )


@router.get("", response_model=list[AccountOut])
def list_accounts(session: SessionDep, include_archived: bool = False):
    query = select(Account).order_by(Account.id)
    if not include_archived:
        query = query.where(Account.is_archived.is_(False))
    return [_out(session, a) for a in session.scalars(query)]


@router.post("", response_model=AccountOut, status_code=status.HTTP_201_CREATED)
def create_account(body: AccountCreate, session: SessionDep):
    account = Account(
        name=body.name,
        type=body.type,
        kind=body.kind or DEFAULT_KIND.get(body.type, AccountKind.asset),
        institution=body.institution,
        currency=body.currency,
        is_manual=True,
    )
    session.add(account)
    session.flush()
    if body.initial_balance is not None:
        session.add(BalanceSnapshot(account_id=account.id, balance_cents=to_cents(body.initial_balance)))
    session.commit()
    return _out(session, account)


@router.get("/{account_id}", response_model=AccountOut)
def get_account(account_id: int, session: SessionDep):
    return _out(session, _get(session, account_id))


@router.patch("/{account_id}", response_model=AccountOut)
def update_account(account_id: int, body: AccountUpdate, session: SessionDep):
    account = _get(session, account_id)
    changes = body.model_dump(exclude_unset=True)
    if "type" in changes and "kind" not in changes:
        changes["kind"] = DEFAULT_KIND.get(changes["type"], AccountKind.asset)
    if not account.is_manual and changes.get("kind") not in (None, account.kind):
        # Synced balances were sign-converted for the old kind (owed = positive on
        # liabilities); flip stored history so it stays correct under the new kind.
        for snap in account.snapshots:
            if snap.source != "manual":
                snap.balance_cents = -snap.balance_cents
    for key, value in changes.items():
        setattr(account, key, value)
    session.commit()
    return _out(session, account)


@router.delete("/{account_id}", status_code=status.HTTP_204_NO_CONTENT)
def delete_account(account_id: int, session: SessionDep):
    """Permanently deletes the account and its history. Prefer archiving (PATCH is_archived=true)."""
    session.delete(_get(session, account_id))
    session.commit()


@router.post("/{account_id}/balances", response_model=BalanceOut, status_code=status.HTTP_201_CREATED)
def add_balance(account_id: int, body: BalanceCreate, session: SessionDep):
    _get(session, account_id)
    snap = BalanceSnapshot(account_id=account_id, balance_cents=to_cents(body.balance), source="manual")
    if body.as_of:
        snap.as_of = body.as_of
    session.add(snap)
    session.commit()
    return _snapshot_out(snap)


@router.get("/{account_id}/balances", response_model=list[BalanceOut])
def list_balances(account_id: int, session: SessionDep, limit: Annotated[int, Query(ge=1, le=5000)] = 365):
    _get(session, account_id)
    rows = session.scalars(
        select(BalanceSnapshot)
        .where(BalanceSnapshot.account_id == account_id)
        .order_by(BalanceSnapshot.as_of.desc(), BalanceSnapshot.id.desc())
        .limit(limit)
    )
    return [_snapshot_out(s) for s in rows]


@router.delete("/{account_id}/balances/{snapshot_id}", status_code=status.HTTP_204_NO_CONTENT)
def delete_balance(account_id: int, snapshot_id: int, session: SessionDep):
    snap = session.get(BalanceSnapshot, snapshot_id)
    if snap is None or snap.account_id != account_id:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "Balance not found")
    session.delete(snap)
    session.commit()
