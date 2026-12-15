from datetime import UTC, datetime, timedelta


def make(client, name, type_, balance=None, **extra):
    body = {"name": name, "type": type_, **extra}
    if balance is not None:
        body["initial_balance"] = balance
    r = client.post("/api/accounts", json=body)
    assert r.status_code == 201, r.text
    return r.json()


def test_empty_net_worth(client):
    r = client.get("/api/networth").json()
    assert r["net_worth"] == 0
    assert r["accounts"] == []


def test_liability_kind_defaults_from_type(client):
    assert make(client, "Visa", "credit_card")["kind"] == "liability"
    assert make(client, "Checking", "checking")["kind"] == "asset"
    assert make(client, "HELOC", "other", kind="liability")["kind"] == "liability"


def test_net_worth_assets_minus_liabilities(client):
    make(client, "Checking", "checking", "2500.50")
    make(client, "Savings", "savings", "10000")
    make(client, "Visa", "credit_card", "812.25")
    make(client, "Car loan", "loan", "9000")
    r = client.get("/api/networth").json()
    assert r["assets"] == 12500.50
    assert r["liabilities"] == 9812.25
    assert r["net_worth"] == 2688.25
    assert r["by_type"]["credit_card"] == -812.25
    assert len(r["accounts"]) == 4


def test_latest_balance_wins_and_cents_are_exact(client):
    acct = make(client, "Checking", "checking", "0.10")
    client.post(f"/api/accounts/{acct['id']}/balances", json={"balance": "0.20"})
    r = client.get("/api/networth").json()
    assert r["net_worth"] == 0.20
    assert client.get(f"/api/accounts/{acct['id']}").json()["balance"] == 0.20


def test_backdated_balance_does_not_override_newer(client):
    acct = make(client, "Checking", "checking", "500")
    old = (datetime.now(UTC) - timedelta(days=10)).isoformat()
    client.post(f"/api/accounts/{acct['id']}/balances", json={"balance": "100", "as_of": old})
    assert client.get("/api/networth").json()["net_worth"] == 500
    assert len(client.get(f"/api/accounts/{acct['id']}/balances").json()) == 2


def test_net_worth_at_past_time(client):
    acct = make(client, "Checking", "checking")
    now = datetime.now(UTC)
    client.post(f"/api/accounts/{acct['id']}/balances", json={"balance": "100", "as_of": (now - timedelta(days=5)).isoformat()})
    client.post(f"/api/accounts/{acct['id']}/balances", json={"balance": "300", "as_of": (now - timedelta(days=1)).isoformat()})
    at = (now - timedelta(days=3)).isoformat()
    assert client.get("/api/networth", params={"at": at}).json()["net_worth"] == 100
    early = client.get("/api/networth", params={"at": (now - timedelta(days=9)).isoformat()}).json()
    assert early["net_worth"] == 0
    assert early["accounts_without_balance"] == [acct["id"]]


def test_archived_accounts_excluded(client):
    make(client, "Checking", "checking", "100")
    old = make(client, "Old savings", "savings", "999")
    client.patch(f"/api/accounts/{old['id']}", json={"is_archived": True})
    assert client.get("/api/networth").json()["net_worth"] == 100
    assert len(client.get("/api/accounts").json()) == 1
    assert len(client.get("/api/accounts", params={"include_archived": True}).json()) == 2


def test_other_currency_reported_not_summed(client):
    make(client, "Checking", "checking", "100")
    make(client, "Euro account", "checking", "50", currency="eur")
    r = client.get("/api/networth").json()
    assert r["net_worth"] == 100
    assert [u["currency"] for u in r["unconverted"]] == ["EUR"]


def test_history_daily_points(client):
    acct = make(client, "Checking", "checking")
    now = datetime.now(UTC)
    client.post(f"/api/accounts/{acct['id']}/balances", json={"balance": "100", "as_of": (now - timedelta(days=3)).isoformat()})
    client.post(f"/api/accounts/{acct['id']}/balances", json={"balance": "250", "as_of": now.isoformat()})
    points = client.get("/api/networth/history", params={"days": 5}).json()["points"]
    assert len(points) == 5
    assert [p["net_worth"] for p in points] == [0, 100, 100, 100, 250]
    assert points[-1]["date"] == now.date().isoformat()


def test_delete_account_and_balance(client):
    acct = make(client, "Checking", "checking", "100")
    snap = client.post(f"/api/accounts/{acct['id']}/balances", json={"balance": "200"}).json()
    assert client.delete(f"/api/accounts/{acct['id']}/balances/{snap['id']}").status_code == 204
    assert client.get("/api/networth").json()["net_worth"] == 100
    assert client.delete(f"/api/accounts/{acct['id']}").status_code == 204
    assert client.get(f"/api/accounts/{acct['id']}").status_code == 404


def test_validation(client):
    assert client.post("/api/accounts", json={"name": "", "type": "checking"}).status_code == 422
    assert client.post("/api/accounts", json={"name": "X", "type": "bogus"}).status_code == 422
    assert client.post("/api/accounts/999/balances", json={"balance": "1"}).status_code == 404


def test_account_history_series(client):
    acct = make(client, "Savings", "savings")
    card = make(client, "Visa", "credit_card")
    now = datetime.now(UTC)
    client.post(f"/api/accounts/{acct['id']}/balances", json={"balance": "100", "as_of": (now - timedelta(days=3)).isoformat()})
    client.post(f"/api/accounts/{acct['id']}/balances", json={"balance": "150", "as_of": (now - timedelta(days=1)).isoformat()})
    client.post(f"/api/accounts/{card['id']}/balances", json={"balance": "40", "as_of": (now - timedelta(days=2)).isoformat()})
    r = client.get("/api/networth/history/accounts", params={"days": 5})
    assert r.status_code == 200, r.text
    body = r.json()
    assert len(body["dates"]) == 5
    series = {s["name"]: s for s in body["accounts"]}
    assert [s["kind"] for s in body["accounts"]] == ["asset", "liability"]
    assert series["Savings"]["values"] == [None, 100, 100, 150, 150]
    assert series["Visa"]["values"] == [None, None, 40, 40, 40]


def test_history_days_follow_requested_time_zone(client):
    from zoneinfo import ZoneInfo

    acct = make(client, "Checking", "checking")
    la = ZoneInfo("America/Los_Angeles")
    today_la = datetime.now(la).date()
    # 8 PM Los Angeles time yesterday is already the next day in UTC.
    evening = datetime.combine(today_la - timedelta(days=1), datetime.min.time(), tzinfo=la) + timedelta(hours=20)
    client.post(f"/api/accounts/{acct['id']}/balances", json={"balance": "100", "as_of": evening.isoformat()})

    local = client.get("/api/networth/history", params={"days": 3, "tz": "America/Los_Angeles"}).json()["points"]
    assert [p["date"] for p in local] == [(today_la - timedelta(days=d)).isoformat() for d in (2, 1, 0)]
    assert [p["net_worth"] for p in local] == [0, 100, 100]

    utc = client.get("/api/networth/history", params={"days": 3}).json()["points"]
    by_date = {p["date"]: p["net_worth"] for p in utc}
    assert by_date.get((today_la - timedelta(days=1)).isoformat(), 0) == 0  # counted on the next UTC day


def test_history_rejects_unknown_time_zone(client):
    for tz in ("Mars/Olympus", "../etc/passwd", ""):
        assert client.get("/api/networth/history", params={"tz": tz}).status_code == 422
        assert client.get("/api/networth/history/accounts", params={"tz": tz}).status_code == 422
