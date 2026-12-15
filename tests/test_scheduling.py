import asyncio
from datetime import UTC, datetime, timedelta

import httpx
import pytest
from sqlalchemy import create_engine, inspect, text

from app import scheduler as sched_mod
from app.config import settings
from app.db import init_db
from app.models import SyncRun
from app.providers import simplefin
from app.services import alerts, sync
from app.scheduler import Job, Scheduler
from tests.test_simplefin import account_set, bridge, connect  # noqa: F401  (bridge is a fixture)


def now_ts(days_ago: float = 0) -> int:
    return int((datetime.now(UTC) - timedelta(days=days_ago)).timestamp())


@pytest.fixture
def sent(monkeypatch):
    """Capture alerts sent to a fake ntfy endpoint."""
    messages: list[dict] = []

    def handler(request: httpx.Request) -> httpx.Response:
        messages.append({"title": request.headers["title"], "body": request.content.decode()})
        return httpx.Response(200)

    monkeypatch.setattr(alerts, "transport", httpx.MockTransport(handler))
    monkeypatch.setattr(settings, "alert_url", "https://ntfy.example/topic-abc")
    return messages


def force_sync(client, cid):
    return client.post(f"/api/connections/{cid}/sync", params={"force": True}).json()


def test_sync_runs_are_logged(client, bridge):
    cid = connect(client)["connection"]["id"]
    client.post(f"/api/connections/{cid}/sync")  # skipped: too soon, not logged
    force_sync(client, cid)
    runs = client.get("/api/sync/runs").json()
    assert [r["trigger"] for r in runs] == ["manual", "connect"]
    assert runs[1]["accounts_seen"] == 2 and runs[1]["snapshots_added"] == 2
    assert all(r["status"] == "ok" and not r["problem"] for r in runs)


def test_auth_failure_alerts_once_then_recovery(client, bridge, sent):
    cid = connect(client)["connection"]["id"]
    assert sent == []
    bridge.accounts_status = 403
    force_sync(client, cid)
    force_sync(client, cid)
    assert len(sent) == 1
    assert "sync problem" in sent[0]["title"] and "Re-link" in sent[0]["body"]
    bridge.accounts_status = 200
    force_sync(client, cid)
    assert len(sent) == 2 and "recovered" in sent[1]["title"]
    assert "812" not in str(sent)  # never leaks balances


def test_single_network_blip_does_not_alert(client, bridge, sent):
    cid = connect(client)["connection"]["id"]
    bridge.accounts_status = 503
    assert force_sync(client, cid)["status"] == "unavailable"
    assert sent == []
    force_sync(client, cid)
    assert len(sent) == 1


def test_bank_login_error_inside_simplefin_alerts(client, bridge, sent):
    cid = connect(client)["connection"]["id"]
    bridge.payload = account_set(errlist=[{"code": "con.auth", "msg": "Authentication failed for My Bank"}])
    assert force_sync(client, cid)["status"] == "partial"
    assert len(sent) == 1 and "Authentication failed for My Bank" in sent[0]["body"]
    # A non-auth account hiccup is shown but doesn't alert.
    bridge.payload = account_set(errlist=[{"code": "act.failed", "msg": "Try later"}])
    force_sync(client, cid)
    assert len(sent) == 2 and "recovered" in sent[1]["title"]


def test_unexpected_error_is_contained(client, bridge, sent, monkeypatch):
    cid = connect(client)["connection"]["id"]

    def boom(_secret):
        raise KeyError("surprise")

    monkeypatch.setattr(simplefin.SimpleFINProvider, "fetch", lambda self, s: boom(s))
    r = force_sync(client, cid)
    assert r["status"] == "error" and "KeyError" in r["message"]
    assert client.get("/api/connections").json()[0]["status"] == "error"
    assert len(sent) == 1
    # Data from before is intact.
    assert len(client.get("/api/accounts").json()) == 2


def test_concurrent_sync_returns_busy(client, bridge):
    cid = connect(client)["connection"]["id"]
    assert sync._lock.acquire(blocking=False)
    try:
        assert force_sync(client, cid)["status"] == "busy"
        assert client.post("/api/connections/sync", params={"force": True}).json()[0]["status"] == "busy"
    finally:
        sync._lock.release()


def test_stale_accounts_flagged(client, bridge):
    bridge.payload = account_set(date=now_ts(days_ago=10))
    connect(client)
    nw = client.get("/api/networth").json()
    assert len(nw["stale_account_ids"]) == 2
    assert nw["last_synced_at"] is not None
    assert all(a["is_stale"] for a in client.get("/api/accounts").json())

    # Bank refreshes; same balance, so no new snapshot, but no longer stale.
    bridge.payload = account_set(date=now_ts())
    r = client.post("/api/connections/sync", params={"force": True}).json()[0]
    assert r["snapshots_added"] == 0
    assert client.get("/api/networth").json()["stale_account_ids"] == []


def test_manual_accounts_never_stale(client):
    client.post("/api/accounts", json={"name": "House", "type": "property", "initial_balance": "400000",
                                   })
    assert client.get("/api/networth").json()["stale_account_ids"] == []


def test_scheduled_job_syncs_and_skips_recent(client, bridge, monkeypatch):
    monkeypatch.setattr(sched_mod, "SessionLocal", client.session_factory)
    cid = connect(client)["connection"]["id"]
    sched_mod.scheduled_sync()  # just synced on connect -> skipped, not logged
    assert len(client.get("/api/sync/runs").json()) == 1
    monkeypatch.setattr(settings, "sync_min_interval_minutes", 0)
    sched_mod.scheduled_sync()
    runs = client.get("/api/sync/runs", params={"connection_id": cid}).json()
    assert runs[0]["trigger"] == "scheduled"


def test_prune_sync_log(client, bridge):
    connect(client)
    with client.session_factory() as s:
        s.add(SyncRun(connection_id=None, trigger="scheduled", status="ok",
                      started_at=datetime.now(UTC) - timedelta(days=400)))
        s.commit()
        assert sync.prune_sync_log(s) == 1
    assert len(client.get("/api/sync/runs").json()) == 1


def test_scheduler_loop_survives_failures():
    calls = []

    def flaky():
        calls.append(1)
        if len(calls) == 1:
            raise RuntimeError("first run fails")

    async def main():
        s = Scheduler(jobs=[Job("t", timedelta(seconds=0.02), flaky, first_delay=timedelta(0))])
        s.start()
        await asyncio.sleep(0.15)
        assert s.running
        await s.stop()
        return s.jobs[0]

    job = asyncio.run(main())
    assert len(calls) >= 3
    assert job.last_ok is True and job.last_run is not None


def test_status_and_test_alert(client, sent):
    st = client.get("/api/sync/status").json()
    assert st["alerts_configured"] is True
    assert st["jobs"][0]["name"] == "bank_sync" and st["jobs"][0]["interval_hours"] == settings.sync_interval_hours
    assert client.post("/api/sync/test-alert").json() == {"configured": True, "delivered": True}
    assert sent[0]["body"].startswith("Test alert")


def test_migration_adds_new_columns(tmp_path):
    engine = create_engine(f"sqlite:///{tmp_path / 'old.db'}")
    with engine.begin() as c:  # an accounts table as Phase 1 created it
        c.execute(text("CREATE TABLE accounts (id INTEGER PRIMARY KEY, connection_id INTEGER, external_id VARCHAR(200),"
                       " name VARCHAR(120), institution VARCHAR(120), kind VARCHAR(9), type VARCHAR(14),"
                       " currency VARCHAR(10), is_manual BOOLEAN, is_archived BOOLEAN, created_at DATETIME)"))
    init_db(engine)
    cols = {c["name"] for c in inspect(engine).get_columns("accounts")}
    assert {"last_seen_at", "provider_balance_date"} <= cols
    assert inspect(engine).has_table("sync_runs")
    init_db(engine)  # idempotent
