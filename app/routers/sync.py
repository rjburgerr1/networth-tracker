from datetime import datetime
from typing import Annotated

from fastapi import APIRouter, Depends, Query
from pydantic import BaseModel
from sqlalchemy import select
from sqlalchemy.orm import Session

from app.auth import require_auth
from app.config import settings
from app.db import get_session
from app.models import SyncRun
from app.money import as_utc
from app.scheduler import scheduler
from app.services import alerts

router = APIRouter(prefix="/api/sync", tags=["sync"], dependencies=[Depends(require_auth)])
SessionDep = Annotated[Session, Depends(get_session)]


class JobOut(BaseModel):
    name: str
    interval_hours: float
    running: bool
    last_run: datetime | None
    last_ok: bool | None
    last_error: str | None
    next_run: datetime | None


class StatusOut(BaseModel):
    scheduler_enabled: bool
    scheduler_running: bool
    alerts_configured: bool
    jobs: list[JobOut]


class SyncRunOut(BaseModel):
    id: int
    connection_id: int | None
    trigger: str
    started_at: datetime
    finished_at: datetime | None
    status: str
    accounts_seen: int
    snapshots_added: int
    message: str | None
    problem: bool


@router.get("/status", response_model=StatusOut)
def status():
    return StatusOut(
        scheduler_enabled=settings.scheduler_enabled,
        scheduler_running=scheduler.running,
        alerts_configured=bool(settings.alert_url),
        jobs=[
            JobOut(
                name=j.name, interval_hours=j.interval.total_seconds() / 3600, running=j.running,
                last_run=j.last_run, last_ok=j.last_ok, last_error=j.last_error, next_run=j.next_run,
            )
            for j in scheduler.jobs
        ],
    )


@router.get("/runs", response_model=list[SyncRunOut])
def runs(
    session: SessionDep,
    connection_id: int | None = None,
    problems_only: bool = False,
    limit: Annotated[int, Query(ge=1, le=1000)] = 50,
):
    q = select(SyncRun).order_by(SyncRun.id.desc()).limit(limit)
    if connection_id is not None:
        q = q.where(SyncRun.connection_id == connection_id)
    if problems_only:
        q = q.where(SyncRun.problem.is_(True))
    out = []
    for r in session.scalars(q):
        item = SyncRunOut.model_validate(r, from_attributes=True)
        item.started_at = as_utc(r.started_at)
        item.finished_at = as_utc(r.finished_at) if r.finished_at else None
        out.append(item)
    return out


@router.post("/test-alert")
def test_alert():
    """Send a test notification to NETWORTH_ALERT_URL."""
    delivered = alerts.send("Net worth tracker", "Test alert: notifications are working.", tags="bell")
    return {"configured": bool(settings.alert_url), "delivered": delivered}
