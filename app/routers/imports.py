"""File imports. The uploaded text is parsed in memory and never stored."""

from datetime import date
from decimal import Decimal
from typing import Annotated, Literal

from fastapi import APIRouter, Depends, HTTPException, status
from pydantic import BaseModel, Field
from sqlalchemy.orm import Session

from app.auth import require_auth
from app.db import get_session
from app.schemas import Money
from app.services import studentaid

router = APIRouter(prefix="/api/import", tags=["import"], dependencies=[Depends(require_auth)])
SessionDep = Annotated[Session, Depends(get_session)]


class AidImport(BaseModel):
    text: str = Field(max_length=studentaid.MAX_BYTES)
    mode: Literal["total", "per_loan"] = "total"
    apply: bool = False


class AidItemOut(BaseModel):
    name: str
    servicer: str
    status: str
    principal: Money
    interest: Money
    balance: Money
    as_of: date | None
    action: Literal["create", "update", "unchanged", "skip"]
    account_id: int | None


class AidImportOut(BaseModel):
    applied: bool
    mode: str
    loans_in_file: int
    total: Money
    as_of: date | None
    items: list[AidItemOut]
    archived: list[str] = Field(description="Accounts archived so loans aren't counted twice")


@router.post("/studentaid", response_model=AidImportOut)
def import_studentaid(body: AidImport, session: SessionDep):
    try:
        aid = studentaid.parse(body.text)
    except studentaid.NotAidFile as e:
        raise HTTPException(status.HTTP_422_UNPROCESSABLE_CONTENT, str(e)) from None
    fn = studentaid.apply if body.apply else studentaid.plan
    items, other = fn(session, aid, body.mode)
    return AidImportOut(
        applied=body.apply, mode=body.mode, loans_in_file=len(aid.loans), total=aid.total, as_of=aid.as_of,
        items=[AidItemOut(name=i.name, servicer=i.servicer, status=i.status, principal=i.principal,
                          interest=i.interest, balance=i.principal + i.interest, as_of=i.as_of,
                          action=i.action, account_id=i.account_id) for i in items],
        archived=[a.name for a in other],
    )
