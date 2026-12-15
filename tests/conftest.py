import pytest
from fastapi.testclient import TestClient
from sqlalchemy import create_engine, event
from sqlalchemy.orm import sessionmaker
from sqlalchemy.pool import StaticPool

from app.auth import require_auth, throttle
from app.db import get_session, init_db
from app.main import app


@pytest.fixture(autouse=True)
def isolated_settings(monkeypatch):
    """Never touch the real key file or carry auth state between tests."""
    from app import auth
    from app.config import settings

    monkeypatch.setattr(settings, "secret_key", None)
    monkeypatch.setattr(settings, "secret_key_file", None)
    monkeypatch.setattr(auth, "_setup_code", None)
    auth._pending_totp.clear()


@pytest.fixture
def session_factory():
    engine = create_engine("sqlite://", connect_args={"check_same_thread": False}, poolclass=StaticPool)

    @event.listens_for(engine, "connect")
    def _fk(dbapi_conn, _record):
        dbapi_conn.execute("PRAGMA foreign_keys=ON")

    init_db(engine)
    TestSession = sessionmaker(bind=engine, expire_on_commit=False)

    def override():
        with TestSession() as s:
            yield s

    app.dependency_overrides[get_session] = override
    throttle.reset()
    yield TestSession
    app.dependency_overrides.clear()
    throttle.reset()


def _client(session_factory) -> TestClient:
    # Not entering TestClient as a context manager skips lifespan (real DB file, scheduler).
    c = TestClient(app, base_url="https://testserver")
    c.session_factory = session_factory
    return c


@pytest.fixture
def client(session_factory):
    """Already signed in (auth bypassed). For testing the API itself."""
    app.dependency_overrides[require_auth] = lambda: None
    return _client(session_factory)


@pytest.fixture
def anon_client(session_factory):
    """Real authentication. For testing login."""
    return _client(session_factory)
