"""In-process background scheduler.

Runs inside the API server so there's one thing to deploy. Each job runs in
a worker thread (the sync code is blocking) on a fixed interval with a little
jitter. Phase 3 adds a crypto-price job here.

Only run ONE server process with the scheduler enabled.
"""

import asyncio
import logging
import random
from collections.abc import Callable
from dataclasses import dataclass, field
from datetime import UTC, datetime, timedelta

from app.config import settings
from app.db import SessionLocal

log = logging.getLogger("networth.scheduler")


@dataclass
class Job:
    name: str
    interval: timedelta
    func: Callable[[], object]
    first_delay: timedelta = timedelta(seconds=15)
    jitter: float = 0.05  # +/- fraction of interval
    last_run: datetime | None = None
    last_ok: bool | None = None
    last_error: str | None = None
    next_run: datetime | None = None
    running: bool = False


@dataclass
class Scheduler:
    jobs: list[Job] = field(default_factory=list)
    _tasks: list[asyncio.Task] = field(default_factory=list)

    def start(self) -> None:
        for job in self.jobs:
            self._tasks.append(asyncio.create_task(self._loop(job), name=f"job:{job.name}"))
        log.info("Scheduler started: %s", ", ".join(f"{j.name} every {j.interval}" for j in self.jobs))

    async def stop(self) -> None:
        for t in self._tasks:
            t.cancel()
        await asyncio.gather(*self._tasks, return_exceptions=True)
        self._tasks.clear()

    @property
    def running(self) -> bool:
        return any(not t.done() for t in self._tasks)

    async def run_job(self, job: Job) -> None:
        job.running = True
        try:
            await asyncio.to_thread(job.func)
            job.last_ok, job.last_error = True, None
        except Exception as e:  # never let one failure kill the loop
            log.exception("Job %s failed", job.name)
            job.last_ok, job.last_error = False, f"{type(e).__name__}: {e}"[:300]
        finally:
            job.running = False
            job.last_run = datetime.now(UTC)

    async def _loop(self, job: Job) -> None:
        delay = job.first_delay.total_seconds()
        while True:
            job.next_run = datetime.now(UTC) + timedelta(seconds=delay)
            await asyncio.sleep(delay)
            await self.run_job(job)
            base = job.interval.total_seconds()
            delay = base * (1 + random.uniform(-job.jitter, job.jitter))


def scheduled_sync() -> None:
    from app.services.sync import prune_sync_log, sync_all

    with SessionLocal() as session:
        # force=False: if you synced manually just before, this run skips that connection.
        sync_all(session, force=False, trigger="scheduled")
        prune_sync_log(session)


def build_scheduler() -> Scheduler:
    return Scheduler(
        jobs=[
            # On startup the first run catches up after downtime; recent syncs are skipped by the min-interval guard.
            Job("bank_sync", timedelta(hours=settings.sync_interval_hours), scheduled_sync),
        ]
    )


scheduler = build_scheduler()
