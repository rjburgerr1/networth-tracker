from datetime import UTC, datetime, timedelta
from urllib.parse import parse_qs, urlsplit

from app.auth import require_auth
from app.main import app
from tests.test_api import make


def pair(client, **body):
    r = client.post("/api/widget/tokens", json={"name": "Pixel", **body})
    assert r.status_code == 201, r.text
    return r.json()


def summary(client, token):
    return client.get("/api/widget/summary", headers={"Authorization": f"Bearer {token}"})


def test_summary_with_widget_token(client):
    make(client, "Checking", "checking", "1200.50")
    make(client, "Visa", "credit_card", "200.25")
    tok = pair(client)["token"]
    assert tok.startswith("nwt_")

    r = summary(client, tok)
    assert r.status_code == 200, r.text
    body = r.json()
    assert body["net_worth"] == 1000.25
    assert body["assets"] == 1200.5
    assert body["liabilities"] == 200.25
    assert body["currency"] == "USD"
    assert body["connection_problems"] == 0
    assert r.headers["cache-control"] == "no-store"


def test_change_since_yesterday(client):
    acct = make(client, "Savings", "savings")
    two_days_ago = (datetime.now(UTC) - timedelta(days=2)).isoformat()
    client.post(f"/api/accounts/{acct['id']}/balances", json={"balance": "500", "as_of": two_days_ago})
    client.post(f"/api/accounts/{acct['id']}/balances", json={"balance": "650"})
    body = summary(client, pair(client)["token"]).json()
    assert body["net_worth"] == 650
    assert body["change_day"] == 150
    assert body["change_month"] == 650


def test_summary_rejects_missing_wrong_and_revoked_tokens(client):
    assert client.get("/api/widget/summary").status_code == 401
    assert summary(client, "nwt_not-a-real-token").status_code == 401
    created = pair(client)
    assert summary(client, created["token"]).status_code == 200
    assert client.delete(f"/api/widget/tokens/{created['id']}").status_code == 204
    assert summary(client, created["token"]).status_code == 401


def test_widget_token_cannot_use_the_rest_of_the_api(anon_client, client):
    tok = pair(client)["token"]
    app.dependency_overrides.pop(require_auth, None)
    r = anon_client.get("/api/accounts", headers={"Authorization": f"Bearer {tok}"})
    assert r.status_code == 401


def test_token_management_needs_sign_in(anon_client):
    assert anon_client.get("/api/widget/tokens").status_code == 401
    assert anon_client.post("/api/widget/tokens", json={}, headers={"Origin": "https://testserver"}).status_code == 401


def test_token_list_never_returns_secret_and_tracks_use(client):
    created = pair(client)
    listed = client.get("/api/widget/tokens").json()
    assert listed[0]["name"] == "Pixel" and listed[0]["last_used_at"] is None
    assert "token" not in listed[0] and created["token"] not in str(listed)
    summary(client, created["token"])
    assert client.get("/api/widget/tokens").json()[0]["last_used_at"] is not None


def test_pairing_link_and_qr(client):
    created = pair(client, server_url="http://192.168.1.20:8000/")
    uri = urlsplit(created["pair_uri"])
    assert uri.scheme == "networthwidget" and uri.netloc == "pair"
    q = parse_qs(uri.query)
    assert q["url"] == ["http://192.168.1.20:8000"] and q["token"] == [created["token"]]
    assert created["qr_svg"].startswith("data:image/svg+xml;base64,")
    assert pair(client)["pair_uri"] is None


def test_pairing_rejects_bad_server_url(client):
    for bad in ["ftp://x", "192.168.1.20", "https://x/?a=1", "javascript:alert(1)"]:
        r = client.post("/api/widget/tokens", json={"server_url": bad})
        assert r.status_code == 422, bad


def test_history_with_widget_token_has_totals_only(client):
    acct = make(client, "Savings", "savings")
    client.post(f"/api/accounts/{acct['id']}/balances",
                json={"balance": "500", "as_of": (datetime.now(UTC) - timedelta(days=2)).isoformat()})
    client.post(f"/api/accounts/{acct['id']}/balances", json={"balance": "650"})
    tok = pair(client)["token"]
    r = client.get("/api/widget/history", params={"days": 4}, headers={"Authorization": f"Bearer {tok}"})
    assert r.status_code == 200, r.text
    body = r.json()
    assert body["currency"] == "USD"
    assert [p["net_worth"] for p in body["points"]] == [0, 500, 500, 650]
    assert set(body["points"][0]) == {"date", "net_worth"}  # no per-account data
    assert r.headers["cache-control"] == "no-store"


def test_history_needs_a_widget_token(client):
    assert client.get("/api/widget/history").status_code == 401
    tok = pair(client)["token"]
    assert client.get("/api/widget/history", params={"days": 1},
                      headers={"Authorization": f"Bearer {tok}"}).status_code == 422


def test_display_page_is_served_with_strict_csp(anon_client):
    r = anon_client.get("/display")
    assert r.status_code == 200
    assert "/static/display.js" in r.text
    assert "script-src 'self'" in r.headers["content-security-policy"]


def test_history_rejects_unknown_time_zone_for_widget(client):
    tok = pair(client)["token"]
    r = client.get("/api/widget/history", params={"tz": "Mars/Olympus"}, headers={"Authorization": f"Bearer {tok}"})
    assert r.status_code == 422
    ok = client.get("/api/widget/history", params={"tz": "America/New_York"}, headers={"Authorization": f"Bearer {tok}"})
    assert ok.status_code == 200
