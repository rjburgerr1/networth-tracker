import base64
import io
from pathlib import Path
from typing import Annotated

import qrcode
import qrcode.image.svg
from fastapi import APIRouter, Depends, HTTPException, Request, Response, status
from pydantic import BaseModel, Field
from sqlalchemy.orm import Session

from app import auth, crypto
from app.config import settings
from app.db import get_session
from app.models import AuthSession

router = APIRouter(prefix="/api/auth", tags=["auth"])
SessionDep = Annotated[Session, Depends(get_session)]
CurrentSession = Annotated[AuthSession, Depends(auth.require_auth)]


class LoginIn(BaseModel):
    password: str = Field(max_length=1024)
    code: str | None = Field(default=None, max_length=10)


class SetupIn(BaseModel):
    setup_code: str = Field(max_length=40)
    password: str = Field(max_length=1024)


class PasswordChangeIn(BaseModel):
    current_password: str = Field(max_length=1024)
    code: str | None = Field(default=None, max_length=10)
    new_password: str = Field(max_length=1024)


class CodeIn(BaseModel):
    code: str = Field(max_length=10)


class ReauthIn(BaseModel):
    password: str = Field(max_length=1024)
    code: str | None = Field(default=None, max_length=10)


class MeOut(BaseModel):
    signed_in: bool
    password_set: bool
    totp_enabled: bool


class SecurityOut(BaseModel):
    totp_enabled: bool
    key_source: str | None  # "env" or "file"
    key_file: str | None  # absolute path, when the key is in a file


class TotpBeginOut(BaseModel):
    secret: str
    uri: str
    qr_svg: str  # data: URL


def _set_cookie(response: Response, token: str) -> None:
    response.set_cookie(
        auth.COOKIE_NAME, token, max_age=settings.session_days * 86400,
        httponly=True, secure=settings.cookie_secure, samesite="strict", path="/",
    )


def _clear_cookie(response: Response) -> None:
    response.delete_cookie(auth.COOKIE_NAME, path="/", secure=settings.cookie_secure, httponly=True, samesite="strict")


def _raise(e: auth.LoginError):
    raise HTTPException(e.status_code, str(e)) from e


@router.get("/me", response_model=MeOut)
def me(request: Request, session: SessionDep):
    cfg = auth.get_config(session)
    session.commit()
    return MeOut(
        signed_in=auth.session_for_token(session, request.cookies.get(auth.COOKIE_NAME)) is not None,
        password_set=cfg.password_hash is not None,
        totp_enabled=cfg.totp_secret_encrypted is not None,
    )


@router.post("/setup", status_code=status.HTTP_204_NO_CONTENT)
def setup(body: SetupIn, request: Request, response: Response, session: SessionDep):
    """First run only: set the password using the one-time code from the server console."""
    try:
        token = auth.complete_setup(session, body.setup_code, body.password, request.headers.get("user-agent"))
    except auth.LoginError as e:
        _raise(e)
    _set_cookie(response, token)


@router.post("/login", status_code=status.HTTP_204_NO_CONTENT)
def login(body: LoginIn, request: Request, response: Response, session: SessionDep):
    try:
        token = auth.login(session, body.password, body.code, request.headers.get("user-agent"))
    except auth.LoginError as e:
        _raise(e)
    _set_cookie(response, token)


@router.post("/logout", status_code=status.HTTP_204_NO_CONTENT)
def logout(request: Request, response: Response, session: SessionDep):
    auth.logout(session, request.cookies.get(auth.COOKIE_NAME))
    _clear_cookie(response)


@router.post("/logout-everywhere", status_code=status.HTTP_204_NO_CONTENT)
def logout_everywhere(response: Response, session: SessionDep, _: CurrentSession):
    auth.revoke_all_sessions(session)
    _clear_cookie(response)


@router.get("/security", response_model=SecurityOut)
def security(session: SessionDep, _: CurrentSession):
    source = crypto.key_source()
    return SecurityOut(
        totp_enabled=auth.get_config(session).totp_secret_encrypted is not None,
        key_source=source,
        key_file=str(Path(settings.secret_key_file).resolve()) if source == "file" else None,
    )


@router.post("/password", status_code=status.HTTP_204_NO_CONTENT)
def change_password(body: PasswordChangeIn, session: SessionDep, current: CurrentSession):
    """Change the password. Other browsers are signed out; this one stays signed in."""
    try:
        auth.verify_identity(session, body.current_password, body.code)
        auth.set_password(session, body.new_password, keep_session_id=current.id)
    except auth.LoginError as e:
        _raise(e)
    except ValueError as e:
        raise HTTPException(status.HTTP_422_UNPROCESSABLE_ENTITY, str(e)) from e


@router.post("/totp/begin", response_model=TotpBeginOut)
def totp_begin(current: CurrentSession):
    secret = auth.begin_totp(current)
    uri = auth.totp_uri(secret)
    buf = io.BytesIO()
    qrcode.make(uri, image_factory=qrcode.image.svg.SvgPathImage, border=2).save(buf)
    return TotpBeginOut(secret=secret, uri=uri,
                        qr_svg="data:image/svg+xml;base64," + base64.b64encode(buf.getvalue()).decode())


@router.post("/totp/confirm", status_code=status.HTTP_204_NO_CONTENT)
def totp_confirm(body: CodeIn, session: SessionDep, current: CurrentSession):
    """Turn on authenticator codes. Other browsers are signed out."""
    try:
        auth.confirm_totp(session, current, body.code)
    except ValueError as e:
        raise HTTPException(status.HTTP_422_UNPROCESSABLE_ENTITY, str(e)) from e


@router.post("/totp/disable", status_code=status.HTTP_204_NO_CONTENT)
def totp_disable(body: ReauthIn, session: SessionDep, _: CurrentSession):
    try:
        auth.verify_identity(session, body.password, body.code)
    except auth.LoginError as e:
        _raise(e)
    auth.disable_totp(session)
