import logging
from contextlib import asynccontextmanager
from pathlib import Path

from fastapi import FastAPI
from fastapi.responses import FileResponse
from fastapi.staticfiles import StaticFiles

from app import auth as auth_service
from app import crypto
from app.config import settings
from app.db import SessionLocal, init_db
from app.routers import accounts, auth, connections, imports, networth, sync, widget
from app.scheduler import scheduler
from app.security import SecurityMiddleware

logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s: %(message)s")

STATIC = Path(__file__).parent / "static"


log = logging.getLogger("networth")


def announce_setup() -> None:
    """On a fresh install, print the one-time setup code where only the server's owner can see it."""
    with SessionLocal() as session:
        code = auth_service.ensure_setup_code(session)
        session.commit()
    if code:
        bar = "=" * 64
        log.warning("\n%s\n  First-run setup: open this app in your browser and enter\n\n"
                    "      Setup code:  %s\n\n"
                    "  The code changes each time the server restarts.\n%s", bar, code, bar)


@asynccontextmanager
async def lifespan(_app: FastAPI):
    init_db()
    try:
        crypto.ensure_key()
    except crypto.SecretKeyMissing as e:
        log.warning("%s", e)
    announce_setup()
    if settings.scheduler_enabled:
        scheduler.start()
    yield
    await scheduler.stop()


# Interactive API docs stay available at /api/docs (they show no data until you're signed in).
app = FastAPI(
    title="Net Worth Tracker", version="0.2.0", lifespan=lifespan,
    docs_url="/api/docs", redoc_url=None, openapi_url="/api/openapi.json",
)
app.add_middleware(SecurityMiddleware)
for r in (auth, accounts, networth, connections, sync, widget, imports):
    app.include_router(r.router)


@app.get("/api/health", tags=["meta"])
def health():
    return {"status": "ok", "scheduler_running": scheduler.running}


app.mount("/static", StaticFiles(directory=STATIC), name="static")


@app.get("/", include_in_schema=False)
def index():
    return FileResponse(STATIC / "index.html", headers={"Cache-Control": "no-cache"})


@app.get("/display", include_in_schema=False)
def display():
    """Full-screen wall display. Reads totals with a widget key carried in the URL fragment."""
    return FileResponse(STATIC / "display.html", headers={"Cache-Control": "no-cache"})
