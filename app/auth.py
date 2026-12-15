"""Single-user authentication: password (argon2id) + optional TOTP, server-side sessions.

First-run setup: while no password exists, the server prints a one-time
setup code to its console on startup. Setting the password in the browser
requires that code, so only someone who can see the server's console (its
owner) can claim a fresh install. The code lives only in memory and changes
on every restart. The CLI (`app.cli set-password`) works too.

Sessions: a random 256-bit token in an HttpOnly, SameSite=Strict cookie;
only its SHA-256 is stored. Lifetime NETWORTH_SESSION_DAYS, signed out after
NETWORTH_SESSION_IDLE_DAYS without use.
"""

import hashlib
import secrets
import threading
import time
from collections import deque
from datetime import UTC, datetime, timedelta
from typing import Annotated

import pyotp
from argon2 import PasswordHasher
from argon2.exceptions import InvalidHashError, VerifyMismatchError
from fastapi import Depends, HTTPException, Request, status
from sqlalchemy import delete, select
from sqlalchemy.orm import Session

from app import crypto
from app.config import settings
from app.db import get_session
from app.models import AuthConfig, AuthSession
from app.money import as_utc

COOKIE_NAME = "nw_session"
MIN_PASSWORD_LENGTH = 12
_hasher = PasswordHasher()
# Used when no password is set, so a login attempt costs the same either way.
_DUMMY_HASH = _hasher.hash("not-a-real-password")


# ---- configuration (CLI) ---------------------------------------------------

def get_config(session: Session) -> AuthConfig:
    cfg = session.get(AuthConfig, 1)
    if cfg is None:
        cfg = AuthConfig(id=1)
        session.add(cfg)
        session.flush()
    return cfg


def set_password(session: Session, password: str, keep_session_id: int | None = None) -> None:
    if len(password) < MIN_PASSWORD_LENGTH:
        raise ValueError(f"Password must be at least {MIN_PASSWORD_LENGTH} characters")
    cfg = get_config(session)
    cfg.password_hash = _hasher.hash(password)
    cfg.updated_at = datetime.now(UTC)
    revoke_all_sessions(session, keep_session_id)  # changing the password signs everyone else out
    session.commit()


def new_totp_secret() -> str:
    return pyotp.random_base32()


def totp_uri(secret: str) -> str:
    return pyotp.TOTP(secret).provisioning_uri(name="owner", issuer_name="Net Worth Tracker")


def enable_totp(session: Session, secret: str, code: str, keep_session_id: int | None = None) -> None:
    """Turn on TOTP only after a code from the user's app proves the secret was saved."""
    totp = pyotp.TOTP(secret)
    if not totp.verify(code.strip(), valid_window=1):
        raise ValueError("That code didn't match. Check your authenticator app's clock and try again.")
    cfg = get_config(session)
    cfg.totp_secret_encrypted = crypto.encrypt(secret)
    # The enrollment code counts as used, so it can't also be used to sign in.
    cfg.totp_last_step = int(time.time() // totp.interval)
    revoke_all_sessions(session, keep_session_id)
    session.commit()


def disable_totp(session: Session) -> None:
    cfg = get_config(session)
    cfg.totp_secret_encrypted = None
    cfg.totp_last_step = None
    session.commit()


def revoke_all_sessions(session: Session, keep_session_id: int | None = None) -> int:
    stmt = delete(AuthSession)
    if keep_session_id is not None:
        stmt = stmt.where(AuthSession.id != keep_session_id)
    n = session.execute(stmt).rowcount or 0
    session.commit()
    return n


# ---- first-run setup ---------------------------------------------------------

_setup_code: str | None = None


def ensure_setup_code(session: Session) -> str | None:
    """A one-time code for claiming a fresh install, or None once a password exists."""
    global _setup_code
    if get_config(session).password_hash is not None:
        _setup_code = None
        return None
    if _setup_code is None:
        alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"  # no 0/O/1/I
        raw = "".join(secrets.choice(alphabet) for _ in range(12))  # ~60 bits
        _setup_code = f"{raw[:4]}-{raw[4:8]}-{raw[8:]}"
    return _setup_code


def complete_setup(session: Session, code: str, password: str, user_agent: str | None) -> str:
    """Set the first password using the console setup code. Returns a session token."""
    global _setup_code
    if (wait := throttle.check()) > 0:
        raise LoginError(f"Too many failed attempts. Try again in {int(wait // 60) + 1} min.", 429)
    if get_config(session).password_hash is not None:
        raise LoginError("This app is already set up. Sign in instead.", 409)
    expected = ensure_setup_code(session) or ""
    given = code.strip().upper().replace(" ", "")
    if not secrets.compare_digest(given.replace("-", ""), expected.replace("-", "")):
        throttle.fail()
        raise LoginError("That setup code is wrong. It's shown in the server's console (or `docker logs`).")
    try:
        set_password(session, password)
    except ValueError as e:
        raise LoginError(str(e), 422) from e
    _setup_code = None
    throttle.reset()
    return create_session(session, user_agent)


# ---- authenticator enrollment from the web -----------------------------------

_pending_totp: dict[int, tuple[str, float]] = {}  # auth session id -> (secret, created)
PENDING_TOTP_SECONDS = 600


def begin_totp(auth_session: AuthSession) -> str:
    """Start enrollment: a fresh secret, held server-side until confirmed."""
    secret = new_totp_secret()
    _pending_totp[auth_session.id] = (secret, time.monotonic())
    return secret


def confirm_totp(session: Session, auth_session: AuthSession, code: str) -> None:
    pending = _pending_totp.get(auth_session.id)
    if pending is None or time.monotonic() - pending[1] > PENDING_TOTP_SECONDS:
        _pending_totp.pop(auth_session.id, None)
        raise ValueError("Setup timed out. Start again.")
    enable_totp(session, pending[0], code, keep_session_id=auth_session.id)
    _pending_totp.pop(auth_session.id, None)


def verify_identity(session: Session, password: str, code: str | None) -> None:
    """Re-check password (and code, if enabled) before a sensitive change."""
    if (wait := throttle.check()) > 0:
        raise LoginError(f"Too many failed attempts. Try again in {int(wait // 60) + 1} min.", 429)
    cfg = get_config(session)
    if not _verify_password(cfg, password) or not _verify_totp(cfg, code):
        throttle.fail()
        session.commit()
        raise LoginError("Wrong password or code", 403)
    session.commit()


# ---- login -------------------------------------------------------------------

class _Throttle:
    """In-memory lockout after repeated failures (single process, single user)."""

    def __init__(self):
        self._failures: deque[float] = deque()
        self._locked_until = 0.0
        self._lock = threading.Lock()

    def check(self) -> float:
        """Seconds remaining in a lockout, or 0."""
        with self._lock:
            return max(0.0, self._locked_until - time.monotonic())

    def fail(self) -> None:
        window = settings.login_lockout_minutes * 60
        now = time.monotonic()
        with self._lock:
            self._failures.append(now)
            while self._failures and now - self._failures[0] > window:
                self._failures.popleft()
            if len(self._failures) >= settings.login_max_failures:
                self._locked_until = now + window
                self._failures.clear()

    def reset(self) -> None:
        with self._lock:
            self._failures.clear()
            self._locked_until = 0.0


throttle = _Throttle()


class LoginError(Exception):
    def __init__(self, message: str, status_code: int = status.HTTP_401_UNAUTHORIZED):
        super().__init__(message)
        self.status_code = status_code


def _verify_password(cfg: AuthConfig, password: str) -> bool:
    try:
        return _hasher.verify(cfg.password_hash or _DUMMY_HASH, password) and cfg.password_hash is not None
    except (VerifyMismatchError, InvalidHashError):
        return False


def _verify_totp(cfg: AuthConfig, code: str | None) -> bool:
    if not cfg.totp_secret_encrypted:
        return True
    if not code:
        return False
    totp = pyotp.TOTP(crypto.decrypt(cfg.totp_secret_encrypted))
    now = time.time()
    for offset in (-1, 0, 1):  # allow ±30s clock drift
        step = int(now // totp.interval) + offset
        if secrets.compare_digest(totp.at(step * totp.interval), code.strip()):
            if cfg.totp_last_step is not None and step <= cfg.totp_last_step:
                return False  # already used: replay
            cfg.totp_last_step = step
            return True
    return False


def login(session: Session, password: str, code: str | None, user_agent: str | None) -> str:
    """Returns a new session token, or raises LoginError."""
    if (wait := throttle.check()) > 0:
        raise LoginError(f"Too many failed attempts. Try again in {int(wait // 60) + 1} min.", 429)
    cfg = get_config(session)
    password_ok = _verify_password(cfg, password)
    if cfg.password_hash is None:
        raise LoginError("No password set yet. Run: uv run python -m app.cli set-password", 503)
    if not password_ok or not _verify_totp(cfg, code):
        throttle.fail()
        session.commit()
        raise LoginError("Wrong password or code")
    throttle.reset()
    return create_session(session, user_agent)


def create_session(session: Session, user_agent: str | None) -> str:
    token = secrets.token_urlsafe(32)
    now = datetime.now(UTC)
    session.add(
        AuthSession(
            token_hash=_hash_token(token),
            created_at=now,
            last_seen_at=now,
            expires_at=now + timedelta(days=settings.session_days),
            user_agent=(user_agent or "")[:300],
        )
    )
    # Housekeeping: drop expired sessions.
    session.execute(delete(AuthSession).where(AuthSession.expires_at < now))
    session.commit()
    return token


def logout(session: Session, token: str | None) -> None:
    if token:
        session.execute(delete(AuthSession).where(AuthSession.token_hash == _hash_token(token)))
        session.commit()


def _hash_token(token: str) -> str:
    return hashlib.sha256(token.encode()).hexdigest()


def session_for_token(session: Session, token: str | None) -> AuthSession | None:
    if not token:
        return None
    row = session.scalars(select(AuthSession).where(AuthSession.token_hash == _hash_token(token))).first()
    if row is None:
        return None
    now = datetime.now(UTC)
    if as_utc(row.expires_at) < now or as_utc(row.last_seen_at) < now - timedelta(days=settings.session_idle_days):
        session.delete(row)
        session.commit()
        return None
    if now - as_utc(row.last_seen_at) > timedelta(minutes=1):
        row.last_seen_at = now
        session.commit()
    return row


def require_auth(request: Request, session: Annotated[Session, Depends(get_session)]) -> AuthSession:
    row = session_for_token(session, request.cookies.get(COOKIE_NAME))
    if row is None:
        raise HTTPException(status.HTTP_401_UNAUTHORIZED, "Not signed in")
    return row
