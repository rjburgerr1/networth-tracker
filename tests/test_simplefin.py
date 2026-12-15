import base64
import json
from datetime import UTC, datetime

import httpx
import pytest

from app.config import settings
from app.crypto import generate_key
from app.providers import simplefin
from app.services.classify import guess

ACCESS_URL = "https://user1:secretpw@bridge.example.org/simplefin"
CLAIM_URL = "https://bridge.example.org/simplefin/claim/abc123"
TOKEN = base64.b64encode(CLAIM_URL.encode()).decode()
T1 = 1765700000  # balance-date epochs
T2 = 1765786400


def account_set(checking="1500.25", card="-812.25", date=T1, errlist=None):
    return {
        "errlist": errlist or [],
        "connections": [{"conn_id": "CON-1", "name": "My Bank - Me", "org_name": "My Bank", "org_id": "O1",
                         "sfin_url": "https://x"}],
        "accounts": [
            {"id": "A1", "name": "Everyday Checking", "conn_id": "CON-1", "currency": "USD",
             "balance": checking, "balance-date": date},
            {"id": "A2", "name": "Sapphire Preferred", "conn_id": "CON-1", "currency": "USD",
             "balance": card, "balance-date": date},
        ],
    }


class FakeBridge:
    def __init__(self):
        self.payload = account_set()
        self.accounts_status = 200
        self.claim_status = 200
        self.requests: list[httpx.Request] = []

    def handler(self, request: httpx.Request) -> httpx.Response:
        self.requests.append(request)
        if request.method == "POST" and str(request.url) == CLAIM_URL:
            return httpx.Response(self.claim_status, text=ACCESS_URL if self.claim_status == 200 else "")
        if request.method == "GET" and request.url.path == "/simplefin/accounts":
            assert request.headers["authorization"] == "Basic " + base64.b64encode(b"user1:secretpw").decode()
            assert "user1" not in str(request.url)  # credentials not left in the URL
            return httpx.Response(self.accounts_status, json=self.payload)
        return httpx.Response(404)


@pytest.fixture
def bridge(monkeypatch):
    fake = FakeBridge()
    monkeypatch.setattr(simplefin, "transport", httpx.MockTransport(fake.handler))
    monkeypatch.setattr(settings, "secret_key", generate_key())
    return fake


def connect(client):
    r = client.post("/api/connections/simplefin", json={"setup_token": TOKEN, "name": "Bridge"})
    assert r.status_code == 201, r.text
    return r.json()


def test_connect_creates_accounts_with_correct_signs(client, bridge):
    body = connect(client)
    assert body["sync"]["accounts_created"] == 2
    assert body["sync"]["snapshots_added"] == 2
    assert body["connection"]["status"] == "active"

    accounts = {a["name"]: a for a in client.get("/api/accounts").json()}
    card = accounts["Sapphire Preferred"]
    assert (card["type"], card["kind"], card["balance"]) == ("credit_card", "liability", 812.25)
    chk = accounts["Everyday Checking"]
    assert (chk["type"], chk["kind"], chk["balance"], chk["institution"]) == ("checking", "asset", 1500.25, "My Bank")
    assert chk["balance_as_of"].startswith(datetime.fromtimestamp(T1, UTC).date().isoformat())

    assert client.get("/api/networth").json()["net_worth"] == 688.00


def test_access_url_is_encrypted_and_never_returned(client, bridge):
    body = connect(client)
    assert "secretpw" not in json.dumps(body)
    assert "secretpw" not in client.get("/api/connections").text
    from app.models import Connection
    from app.db import get_session
    from app.main import app
    session = next(app.dependency_overrides[get_session]())
    stored = session.get(Connection, body["connection"]["id"]).encrypted_secret
    assert "secretpw" not in stored and stored


def test_resync_dedupes_and_respects_min_interval(client, bridge):
    cid = connect(client)["connection"]["id"]
    assert client.post(f"/api/connections/{cid}/sync").json()["status"] == "skipped"
    r = client.post(f"/api/connections/{cid}/sync", params={"force": True}).json()
    assert (r["status"], r["snapshots_added"], r["accounts_created"]) == ("ok", 0, 0)

    bridge.payload = account_set(checking="2000", card="-100", date=T2)
    r = client.post("/api/connections/sync", params={"force": True}).json()
    assert r[0]["snapshots_added"] == 2
    assert client.get("/api/networth").json()["net_worth"] == 1900


def test_future_dated_balance_counts_now(client, bridge):
    bridge.payload = account_set(date=int(datetime.now(UTC).timestamp()) + 86400)
    connect(client)
    assert client.get("/api/networth").json()["net_worth"] == 688.00
    r = client.post("/api/connections/sync", params={"force": True}).json()
    assert r[0]["snapshots_added"] == 0


def test_user_edits_survive_sync_and_kind_change_flips_history(client, bridge):
    connect(client)
    chk = next(a for a in client.get("/api/accounts").json() if a["type"] == "checking")
    # Pretend the guess was wrong: mark checking as a liability.
    client.patch(f"/api/accounts/{chk['id']}", json={"name": "My checking", "kind": "liability"})
    assert client.get(f"/api/accounts/{chk['id']}").json()["balance"] == -1500.25  # owes negative = has money
    bridge.payload = account_set(checking="1600", date=T2)
    client.post("/api/connections/sync", params={"force": True})
    a = client.get(f"/api/accounts/{chk['id']}").json()
    assert (a["name"], a["kind"], a["balance"]) == ("My checking", "liability", -1600)
    # Same net worth either way: the sign flip keeps the math right.
    assert client.get("/api/networth").json()["net_worth"] == 1600 - 812.25


def test_provider_errors_surface_as_partial(client, bridge):
    bridge.payload = account_set(errlist=[{"code": "con.auth", "msg": "Authentication failed for My Bank\x07",
                                           "conn_id": "CON-1"}])
    body = connect(client)
    assert body["sync"]["status"] == "partial"
    assert body["connection"]["errors"][0] == {
        "code": "con.auth", "message": "Authentication failed for My Bank", "account_external_id": None}


def test_revoked_access_marks_needs_reauth(client, bridge):
    cid = connect(client)["connection"]["id"]
    bridge.accounts_status = 403
    r = client.post(f"/api/connections/{cid}/sync", params={"force": True}).json()
    assert r["status"] == "auth_error"
    assert client.get("/api/connections").json()[0]["status"] == "needs_reauth"


def test_used_claim_token_rejected(client, bridge):
    bridge.claim_status = 403
    r = client.post("/api/connections/simplefin", json={"setup_token": TOKEN})
    assert r.status_code == 403
    assert "already used" in r.json()["detail"]


def test_bad_tokens(client, bridge):
    assert client.post("/api/connections/simplefin", json={"setup_token": "not base64!!!"}).status_code == 422
    http_token = base64.b64encode(b"http://insecure.example/claim/x").decode()
    assert client.post("/api/connections/simplefin", json={"setup_token": http_token}).status_code == 422
    assert bridge.requests == []


def test_missing_secret_key_fails_before_claiming(client, bridge, monkeypatch):
    monkeypatch.setattr(settings, "secret_key", None)
    r = client.post("/api/connections/simplefin", json={"setup_token": TOKEN})
    assert r.status_code == 500 and "NETWORTH_SECRET_KEY" in r.json()["detail"]
    assert bridge.requests == []  # one-time token not spent


def test_delete_connection_archives_accounts(client, bridge):
    cid = connect(client)["connection"]["id"]
    assert client.delete(f"/api/connections/{cid}").status_code == 204
    assert client.get("/api/accounts").json() == []
    assert len(client.get("/api/accounts", params={"include_archived": True}).json()) == 2


def test_v1_response_shape():
    result = simplefin.parse_account_set({
        "errors": ["Something went wrong"],
        "accounts": [{"org": {"name": "Old Bank"}, "id": "9", "name": "Savings", "currency": "usd",
                      "balance": "10.00", "balance-date": T1}],
    })
    assert result.accounts[0].institution == "Old Bank"
    assert result.accounts[0].external_id == "9"
    assert result.accounts[0].currency == "USD"
    assert result.errors[0].message == "Something went wrong"


@pytest.mark.parametrize("name,balance,expected", [
    ("Chase Freedom Unlimited", "-50", ("credit_card", "liability")),
    ("Rewards Checking", "100", ("checking", "asset")),
    ("Share Draft", "100", ("checking", "asset")),
    ("High Yield Savings", "100", ("savings", "asset")),
    ("Roth IRA", "100", ("retirement", "asset")),
    ("Auto Loan", "-9000", ("loan", "liability")),
    ("30yr Mortgage", "-250000", ("mortgage", "liability")),
    ("Mystery", "-5", ("other", "liability")),
    ("Mystery", "5", ("other", "asset")),
])
def test_classification(name, balance, expected):
    from decimal import Decimal
    t, k = guess(name, Decimal(balance))
    assert (t.value, k.value) == expected
