from datetime import UTC, datetime, timedelta

import pyotp
import pytest

from app import auth
from app.config import settings
from app.crypto import generate_key
from app.models import AuthSession

PASSWORD = "correct horse battery"


@pytest.fixture
def secret_key(monkeypatch):
    monkeypatch.setattr(settings, "secret_key", generate_key())


def setup_password(anon_client, password=PASSWORD):
    with anon_client.session_factory() as s:
        auth.set_password(s, password)


def setup_totp(anon_client) -> pyotp.TOTP:
    secret = auth.new_totp_secret()
    totp = pyotp.TOTP(secret)
    with anon_client.session_factory() as s:
        auth.enable_totp(s, secret, totp.now())
    return totp


def login(anon_client, password=PASSWORD, code=None):
    return anon_client.post("/api/auth/login", json={"password": password, "code": code})


def test_api_requires_sign_in(anon_client):
    for path in ("/api/networth", "/api/accounts", "/api/connections", "/api/sync/runs"):
        assert anon_client.get(path).status_code == 401, path
    assert anon_client.post("/api/accounts", json={"name": "x", "type": "cash"}).status_code == 401
    assert anon_client.get("/api/health").status_code == 200


def test_no_password_yet(anon_client):
    assert anon_client.get("/api/auth/me").json() == {"signed_in": False, "password_set": False, "totp_enabled": False}
    r = login(anon_client, "anything at all")
    assert r.status_code == 503 and "set-password" in r.json()["detail"]


def test_password_rules(anon_client):
    with anon_client.session_factory() as s, pytest.raises(ValueError):
        auth.set_password(s, "short")


def test_login_logout_flow(anon_client):
    setup_password(anon_client)
    assert login(anon_client, "wrong password!!").status_code == 401
    r = login(anon_client)
    assert r.status_code == 204
    cookie = r.headers["set-cookie"].lower()
    assert "httponly" in cookie and "samesite=strict" in cookie and "secure" in cookie
    assert anon_client.get("/api/networth").status_code == 200
    assert anon_client.get("/api/auth/me").json()["signed_in"] is True

    assert anon_client.post("/api/auth/logout").status_code == 204
    assert anon_client.get("/api/networth").status_code == 401


def test_only_token_hash_is_stored(anon_client):
    setup_password(anon_client)
    login(anon_client)
    token = anon_client.cookies.get(auth.COOKIE_NAME)
    with anon_client.session_factory() as s:
        row = s.query(AuthSession).one()
        assert row.token_hash != token and len(row.token_hash) == 64


def test_totp_required_and_not_replayable(anon_client, secret_key):
    setup_password(anon_client)
    totp = setup_totp(anon_client)
    assert anon_client.get("/api/auth/me").json()["totp_enabled"] is True
    assert login(anon_client).status_code == 401  # password alone isn't enough
    assert login(anon_client, code="000000").status_code == 401
    # The code used during setup can't be reused... but a fresh one works.
    code = totp.at(datetime.now(UTC) + timedelta(seconds=30))
    assert login(anon_client, code=code).status_code == 204
    anon_client.post("/api/auth/logout")
    assert login(anon_client, code=code).status_code == 401  # replay refused


def test_enable_totp_rejects_wrong_code(anon_client, secret_key):
    with anon_client.session_factory() as s, pytest.raises(ValueError):
        auth.enable_totp(s, auth.new_totp_secret(), "123456")


def test_lockout_after_repeated_failures(anon_client, monkeypatch):
    monkeypatch.setattr(settings, "login_max_failures", 3)
    setup_password(anon_client)
    for _ in range(3):
        assert login(anon_client, "nope nope nope").status_code == 401
    r = login(anon_client)  # even the right password is refused while locked
    assert r.status_code == 429 and "Too many" in r.json()["detail"]


def test_password_change_signs_everyone_out(anon_client):
    setup_password(anon_client)
    login(anon_client)
    setup_password(anon_client, "a different long password")
    assert anon_client.get("/api/networth").status_code == 401


def test_expired_and_idle_sessions_rejected(anon_client, monkeypatch):
    setup_password(anon_client)
    login(anon_client)
    with anon_client.session_factory() as s:
        row = s.query(AuthSession).one()
        row.last_seen_at = datetime.now(UTC) - timedelta(days=settings.session_idle_days + 1)
        s.commit()
    assert anon_client.get("/api/networth").status_code == 401


def test_logout_everywhere(anon_client):
    setup_password(anon_client)
    login(anon_client)
    other = type(anon_client)(anon_client.app, base_url="https://testserver")
    assert other.post("/api/auth/login", json={"password": PASSWORD}).status_code == 204
    assert anon_client.post("/api/auth/logout-everywhere").status_code == 204
    assert other.get("/api/networth").status_code == 401


def test_cross_site_post_refused(anon_client):
    setup_password(anon_client)
    login(anon_client)
    r = anon_client.post("/api/accounts", json={"name": "x", "type": "cash"},
                         headers={"Origin": "https://evil.example"})
    assert r.status_code == 403
    r = anon_client.post("/api/accounts", json={"name": "x", "type": "cash"},
                         headers={"Origin": "https://testserver"})
    assert r.status_code == 201


def test_security_headers_and_dashboard(anon_client):
    r = anon_client.get("/")
    assert r.status_code == 200 and "Net Worth" in r.text
    assert "default-src 'self'" in r.headers["content-security-policy"]
    assert r.headers["x-frame-options"] == "DENY"
    assert anon_client.get("/static/app.js").status_code == 200
    assert anon_client.get("/api/auth/me").headers["cache-control"] == "no-store"
