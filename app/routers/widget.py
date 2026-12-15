"""Phone widget API.

The widget authenticates with its own read-only token (Authorization: Bearer
nwt_...), created and revoked from the dashboard's Settings page. The same
tokens drive wall displays (/display). A token can read /api/widget/summary
and /api/widget/history (daily totals only) and nothing else, so a lost phone
or screen exposes only the headline numbers, and revoking it cuts that off.
"""

import base64
import hashlib
import io
import secrets
from datetime import UTC, datetime, timedelta
from datetime import date as date_
from typing import Annotated
from urllib.parse import urlencode, urlsplit

import qrcode
import qrcode.image.svg
from fastapi import APIRouter, Depends, HTTPException, Query, Request, status
from pydantic import BaseModel, Field, field_validator
from sqlalchemy import func, select
from sqlalchemy.orm import Session

from app.auth import require_auth
from app.config import settings
from app.db import get_session
from app.models import Connection, ConnectionStatus, WidgetToken
from app.money import as_utc, from_cents
from app.schemas import Money
from app.services.freshness import is_stale
from app.routers.networth import ZoneQ
from app.services.networth import net_worth_at, net_worth_history

router = APIRouter(prefix="/api/widget", tags=["widget"])
SessionDep = Annotated[Session, Depends(get_session)]
TOKEN_PREFIX = "nwt_"


def _hash(token: str) -> str:
    return hashlib.sha256(token.encode()).hexdigest()


def require_widget_token(request: Request, session: SessionDep) -> WidgetToken:
    header = request.headers.get("authorization", "")
    scheme, _, token = header.partition(" ")
    if scheme.lower() != "bearer" or not token.startswith(TOKEN_PREFIX):
        raise HTTPException(status.HTTP_401_UNAUTHORIZED, "Widget token required",
                            headers={"WWW-Authenticate": "Bearer"})
    row = session.scalars(select(WidgetToken).where(WidgetToken.token_hash == _hash(token.strip()))).first()
    if row is None:
        raise HTTPException(status.HTTP_401_UNAUTHORIZED, "Unknown or revoked widget token",
                            headers={"WWW-Authenticate": "Bearer"})
    now = datetime.now(UTC)
    if row.last_used_at is None or now - as_utc(row.last_used_at) > timedelta(minutes=5):
        row.last_used_at = now
        session.commit()
    return row


class SummaryOut(BaseModel):
    currency: str
    net_worth: Money
    assets: Money
    liabilities: Money
    change_day: Money
    change_month: Money
    last_synced_at: datetime | None
    stale_accounts: int
    connection_problems: int
    generated_at: datetime


@router.get("/summary", response_model=SummaryOut)
def summary(session: SessionDep, _: Annotated[WidgetToken, Depends(require_widget_token)]):
    now = datetime.now(UTC)
    nw = net_worth_at(session, settings.base_currency, now)
    day = net_worth_at(session, settings.base_currency, now - timedelta(days=1))
    month = net_worth_at(session, settings.base_currency, now - timedelta(days=30))
    last = session.scalar(select(func.max(Connection.last_synced_at)))
    problems = session.scalar(
        select(func.count(Connection.id)).where(
            Connection.status.in_([ConnectionStatus.needs_reauth, ConnectionStatus.error])
        )
    )
    return SummaryOut(
        currency=nw.currency,
        net_worth=from_cents(nw.net_worth_cents),
        assets=from_cents(nw.assets_cents),
        liabilities=from_cents(nw.liabilities_cents),
        change_day=from_cents(nw.net_worth_cents - day.net_worth_cents),
        change_month=from_cents(nw.net_worth_cents - month.net_worth_cents),
        last_synced_at=as_utc(last) if last else None,
        stale_accounts=sum(1 for b in nw.balances + nw.unconverted if is_stale(b.account, now)),
        connection_problems=problems or 0,
        generated_at=now,
    )


class TotalPoint(BaseModel):
    date: date_
    net_worth: Money


class TotalHistoryOut(BaseModel):
    currency: str
    points: list[TotalPoint]


@router.get("/history", response_model=TotalHistoryOut)
def total_history(
    session: SessionDep,
    _: Annotated[WidgetToken, Depends(require_widget_token)],
    zone: ZoneQ,
    days: Annotated[int, Query(ge=2, le=365)] = 90,
):
    """Daily net worth totals for a wall display's chart, by calendar day in tz.
    No per-account data."""
    end = datetime.now(zone).date()
    points = net_worth_history(session, settings.base_currency, end - timedelta(days=days - 1), end, zone)
    return TotalHistoryOut(
        currency=settings.base_currency,
        points=[TotalPoint(date=p.at.date(), net_worth=from_cents(p.net_worth_cents)) for p in points],
    )


# ---- token management (dashboard, signed in) ---------------------------------

PAIR_SCHEME = "networthwidget"


class TokenCreate(BaseModel):
    name: str = Field(default="Phone", min_length=1, max_length=80)
    server_url: str | None = Field(default=None, max_length=300,
                                   description="The address the phone uses to reach this server")

    @field_validator("server_url")
    @classmethod
    def _check_url(cls, v: str | None) -> str | None:
        if not v:
            return None
        v = v.strip().rstrip("/")
        parts = urlsplit(v)
        if parts.scheme not in ("http", "https") or not parts.hostname or parts.query or parts.fragment:
            raise ValueError("Enter an address like https://networth.example.com or http://192.168.1.20:8000")
        return v


class TokenOut(BaseModel):
    id: int
    name: str
    created_at: datetime
    last_used_at: datetime | None


class TokenCreated(TokenOut):
    token: str = Field(description="Shown once. Only its hash is stored.")
    pair_uri: str | None = None
    qr_svg: str | None = None  # data: URL of a QR code for pair_uri


def _qr(data: str) -> str:
    buf = io.BytesIO()
    qrcode.make(data, image_factory=qrcode.image.svg.SvgPathImage, border=2).save(buf)
    return "data:image/svg+xml;base64," + base64.b64encode(buf.getvalue()).decode()


def _out(t: WidgetToken) -> dict:
    return {"id": t.id, "name": t.name, "created_at": as_utc(t.created_at),
            "last_used_at": as_utc(t.last_used_at) if t.last_used_at else None}


@router.get("/tokens", response_model=list[TokenOut], dependencies=[Depends(require_auth)])
def list_tokens(session: SessionDep):
    return [_out(t) for t in session.scalars(select(WidgetToken).order_by(WidgetToken.id))]


@router.post("/tokens", response_model=TokenCreated, status_code=status.HTTP_201_CREATED,
             dependencies=[Depends(require_auth)])
def create_token(body: TokenCreate, session: SessionDep):
    token = TOKEN_PREFIX + secrets.token_urlsafe(32)
    row = WidgetToken(name=body.name, token_hash=_hash(token))
    session.add(row)
    session.commit()
    pair_uri = qr_svg = None
    if body.server_url:
        pair_uri = f"{PAIR_SCHEME}://pair?" + urlencode({"url": body.server_url, "token": token})
        qr_svg = _qr(pair_uri)
    return TokenCreated(**_out(row), token=token, pair_uri=pair_uri, qr_svg=qr_svg)


@router.delete("/tokens/{token_id}", status_code=status.HTTP_204_NO_CONTENT, dependencies=[Depends(require_auth)])
def revoke_token(token_id: int, session: SessionDep):
    row = session.get(WidgetToken, token_id)
    if row is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "Token not found")
    session.delete(row)
    session.commit()
