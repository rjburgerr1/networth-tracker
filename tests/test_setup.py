import base64

import pyotp
import pytest

from app import auth, crypto
from app.config import settings
from app.crypto import generate_key

PASSWORD = "first password here"


def setup_code(anon_client) -> str:
    with anon_client.session_factory() as s:
        code = auth.ensure_setup_code(s)
        s.commit()
    return code


def do_setup(anon_client, code, password=PASSWORD):
    return anon_client.post("/api/auth/setup", json={"setup_code": code, "password": password})


def test_first_run_setup_signs_in(anon_client):
    code = setup_code(anon_client)
    assert len(code) == 14 and code.count("-") == 2
    r = do_setup(anon_client, code.lower().replace("-", ""))  # forgiving about case and dashes
    assert r.status_code == 204
    assert anon_client.get("/api/auth/me").json()["signed_in"] is True
    assert anon_client.get("/api/networth").status_code == 200
    # Password now works for normal sign-in.
    anon_client.post("/api/auth/logout")
    assert anon_client.post("/api/auth/login", json={"password": PASSWORD}).status_code == 204


def test_setup_needs_the_right_code_and_locks_out(anon_client, monkeypatch):
    monkeypatch.setattr(settings, "login_max_failures", 3)
    code = setup_code(anon_client)
    for _ in range(3):
        assert do_setup(anon_client, "AAAA-BBBB-CCCC").status_code == 401
    assert do_setup(anon_client, code).status_code == 429  # locked, even with the right code
    assert anon_client.get("/api/auth/me").json()["password_set"] is False


def test_setup_only_once(anon_client):
    code = setup_code(anon_client)
    assert do_setup(anon_client, code).status_code == 204
    with anon_client.session_factory() as s:
        assert auth.ensure_setup_code(s) is None
    r = do_setup(anon_client, code, "an attacker password")
    assert r.status_code == 409


def test_setup_validates_password(anon_client):
    code = setup_code(anon_client)
    r = do_setup(anon_client, code, "short")
    assert r.status_code == 422
    assert do_setup(anon_client, code).status_code == 204  # code still valid after a bad password


def test_no_setup_code_once_password_set_by_cli(anon_client):
    setup_code(anon_client)
    with anon_client.session_factory() as s:
        auth.set_password(s, "set from the cli")
    assert do_setup(anon_client, "whatever").status_code == 409


@pytest.fixture
def signed_in(anon_client, monkeypatch):
    monkeypatch.setattr(settings, "secret_key", generate_key())
    assert do_setup(anon_client, setup_code(anon_client)).status_code == 204
    return anon_client


def second_browser(client, password=PASSWORD, code=None):
    other = type(client)(client.app, base_url="https://testserver")
    assert other.post("/api/auth/login", json={"password": password, "code": code}).status_code == 204
    return other


def test_change_password_keeps_this_session(signed_in):
    other = second_browser(signed_in)
    bad = signed_in.post("/api/auth/password", json={"current_password": "wrong!", "new_password": "x" * 12})
    assert bad.status_code == 403
    r = signed_in.post("/api/auth/password", json={"current_password": PASSWORD, "new_password": "the new password"})
    assert r.status_code == 204
    assert signed_in.get("/api/networth").status_code == 200  # still signed in here
    assert other.get("/api/networth").status_code == 401  # signed out elsewhere
    signed_in.post("/api/auth/logout")
    assert signed_in.post("/api/auth/login", json={"password": "the new password"}).status_code == 204


def test_web_totp_enrollment_and_disable(signed_in):
    other = second_browser(signed_in)
    begin = signed_in.post("/api/auth/totp/begin").json()
    assert begin["uri"].startswith("otpauth://totp/") and begin["qr_svg"].startswith("data:image/svg+xml;base64,")
    assert b"<svg" in base64.b64decode(begin["qr_svg"].split(",", 1)[1])
    totp = pyotp.TOTP(begin["secret"])

    assert signed_in.post("/api/auth/totp/confirm", json={"code": "000000"}).status_code == 422
    assert signed_in.post("/api/auth/totp/confirm", json={"code": totp.now()}).status_code == 204
    assert signed_in.get("/api/auth/security").json()["totp_enabled"] is True
    assert signed_in.get("/api/networth").status_code == 200
    assert other.get("/api/networth").status_code == 401

    # Password alone no longer signs in.
    assert type(signed_in)(signed_in.app, base_url="https://testserver").post(
        "/api/auth/login", json={"password": PASSWORD}).status_code == 401

    # Turning it off needs password + a fresh code.
    assert signed_in.post("/api/auth/totp/disable", json={"password": PASSWORD}).status_code == 403
    import time
    next_code = totp.at(time.time() + 30)
    assert signed_in.post("/api/auth/totp/disable", json={"password": PASSWORD, "code": next_code}).status_code == 204
    assert signed_in.get("/api/auth/security").json()["totp_enabled"] is False


def test_totp_confirm_without_begin(signed_in):
    assert signed_in.post("/api/auth/totp/confirm", json={"code": "123456"}).status_code == 422


def test_security_endpoints_need_sign_in(anon_client):
    for path in ("/api/auth/totp/begin", "/api/auth/password", "/api/auth/totp/disable"):
        assert anon_client.post(path, json={}).status_code in (401, 422)
    assert anon_client.post("/api/auth/totp/begin").status_code == 401
    assert anon_client.get("/api/auth/security").status_code == 401


def test_key_file_created_once(tmp_path, monkeypatch):
    path = tmp_path / "keys" / "secret.key"
    monkeypatch.setattr(settings, "secret_key_file", str(path))
    assert crypto.key_source() is None
    token = crypto.encrypt("hello")
    assert path.is_file() and crypto.key_source() == "file"
    key = path.read_text().strip()
    assert crypto.decrypt(token) == "hello"
    crypto.ensure_key()
    assert path.read_text().strip() == key  # not regenerated
    monkeypatch.setattr(settings, "secret_key", generate_key())
    assert crypto.key_source() == "env"  # env var wins


def test_no_key_source_at_all_raises():
    with pytest.raises(crypto.SecretKeyMissing):
        crypto.encrypt("x")
