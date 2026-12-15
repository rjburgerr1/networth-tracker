import json
from dataclasses import asdict
from datetime import datetime
from typing import Annotated

from fastapi import APIRouter, Depends, HTTPException, status
from pydantic import BaseModel, Field
from sqlalchemy import select
from sqlalchemy.orm import Session

from app import crypto
from app.auth import require_auth
from app.db import get_session
from app.models import Account, Connection, ConnectionStatus
from app.money import as_utc
from app.providers import simplefin
from app.providers.base import ProviderAuthError, ProviderUnavailable
from app.services.sync import sync_all, sync_connection

router = APIRouter(prefix="/api/connections", tags=["connections"], dependencies=[Depends(require_auth)])
SessionDep = Annotated[Session, Depends(get_session)]


class SimpleFINConnect(BaseModel):
    setup_token: str = Field(min_length=10, description="Token copied from SimpleFIN Bridge")
    name: str = Field(default="SimpleFIN", max_length=120)


class ConnectionOut(BaseModel):
    id: int
    provider: str
    name: str
    status: ConnectionStatus
    last_synced_at: datetime | None
    errors: list[dict] | None
    account_ids: list[int]


class SyncOut(BaseModel):
    connection_id: int
    status: str
    accounts_created: int
    accounts_seen: int
    snapshots_added: int
    errors: list[dict]
    message: str | None


class ConnectOut(BaseModel):
    connection: ConnectionOut
    sync: SyncOut


def _errors(conn: Connection) -> list[dict] | None:
    if not conn.last_error:
        return None
    try:
        return json.loads(conn.last_error)
    except ValueError:
        return [{"code": "gen", "message": conn.last_error}]


def _out(session: Session, conn: Connection) -> ConnectionOut:
    ids = list(session.scalars(select(Account.id).where(Account.connection_id == conn.id).order_by(Account.id)))
    return ConnectionOut(
        id=conn.id,
        provider=conn.provider,
        name=conn.name,
        status=conn.status,
        last_synced_at=as_utc(conn.last_synced_at) if conn.last_synced_at else None,
        errors=_errors(conn),
        account_ids=ids,
    )


def _get(session: Session, connection_id: int) -> Connection:
    conn = session.get(Connection, connection_id)
    if conn is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "Connection not found")
    return conn


@router.get("", response_model=list[ConnectionOut])
def list_connections(session: SessionDep):
    return [_out(session, c) for c in session.scalars(select(Connection).order_by(Connection.id))]


@router.post("/simplefin", response_model=ConnectOut, status_code=status.HTTP_201_CREATED)
def connect_simplefin(body: SimpleFINConnect, session: SessionDep):
    """Claim a SimpleFIN setup token (one-time use) and run the first sync."""
    try:
        crypto.encrypt("check")  # fail before spending the one-time token if no key is configured
    except crypto.SecretKeyMissing as e:
        raise HTTPException(status.HTTP_500_INTERNAL_SERVER_ERROR, str(e)) from e
    try:
        access_url = simplefin.claim_access_url(body.setup_token)
    except ValueError as e:
        raise HTTPException(status.HTTP_422_UNPROCESSABLE_ENTITY, str(e)) from e
    except ProviderAuthError as e:
        raise HTTPException(status.HTTP_403_FORBIDDEN, str(e)) from e
    except ProviderUnavailable as e:
        raise HTTPException(status.HTTP_502_BAD_GATEWAY, str(e)) from e

    conn = Connection(provider="simplefin", name=body.name, encrypted_secret=crypto.encrypt(access_url))
    session.add(conn)
    session.commit()
    result = sync_connection(session, conn, force=True, trigger="connect")
    return ConnectOut(connection=_out(session, conn), sync=SyncOut(**asdict(result)))


@router.post("/sync", response_model=list[SyncOut])
def sync_everything(session: SessionDep, force: bool = False):
    return [SyncOut(**asdict(r)) for r in sync_all(session, force=force)]


@router.post("/{connection_id}/sync", response_model=SyncOut)
def sync_one(connection_id: int, session: SessionDep, force: bool = False):
    return SyncOut(**asdict(sync_connection(session, _get(session, connection_id), force=force)))


@router.delete("/{connection_id}", status_code=status.HTTP_204_NO_CONTENT)
def delete_connection(connection_id: int, session: SessionDep):
    """Forget the credential. Its accounts are archived (history kept), not deleted.
    Also revoke the app in SimpleFIN Bridge so the old Access URL stops working."""
    conn = _get(session, connection_id)
    for account in session.scalars(select(Account).where(Account.connection_id == conn.id)):
        account.is_archived = True
    session.delete(conn)
    session.commit()
