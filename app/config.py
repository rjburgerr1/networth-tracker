from pydantic_settings import BaseSettings, SettingsConfigDict


class Settings(BaseSettings):
    """App settings, read from environment variables prefixed NETWORTH_ or a .env file."""

    model_config = SettingsConfigDict(env_prefix="NETWORTH_", env_file=".env", extra="ignore")

    database_url: str = "sqlite:///./data/networth.db"
    base_currency: str = "USD"
    # Fernet key for encrypting provider credentials. If unset, a key is created
    # in secret_key_file on first start. Set secret_key_file empty to require the env var.
    secret_key: str | None = None
    secret_key_file: str | None = "./data/secret.key"
    # SimpleFIN Bridge limits requests per day and refreshes data about daily,
    # so syncs closer together than this are skipped unless forced.
    sync_min_interval_minutes: int = 60
    http_timeout_seconds: float = 60.0

    # Background scheduler. Run a single server process (one uvicorn worker),
    # or disable this on all but one, or syncs will run more than once.
    scheduler_enabled: bool = True
    # 6h = 4 syncs/day, well inside SimpleFIN Bridge's daily request limit.
    sync_interval_hours: float = 6.0
    # A balance older than this is flagged stale (bank link likely broken).
    stale_after_days: int = 3
    # Keep the sync log this long.
    sync_log_retention_days: int = 90
    # Optional: where to send failure alerts. Any URL that accepts a plain-text POST.
    # ntfy.sh works well with Android: https://ntfy.sh/<long-random-topic-name>
    alert_url: str | None = None

    # Login sessions. Secure cookies work on https and on http://localhost.
    # Set false only if you reach the app over plain http on another host.
    cookie_secure: bool = True
    session_days: int = 30  # absolute lifetime
    session_idle_days: int = 7  # signed out after this long unused
    login_max_failures: int = 5  # within login_lockout_minutes -> locked for that long
    login_lockout_minutes: int = 15


settings = Settings()
