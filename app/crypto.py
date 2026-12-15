"""Encryption for provider credentials (e.g. SimpleFIN access URLs) at rest.

The key comes from NETWORTH_SECRET_KEY if set. Otherwise it is created on
first start in NETWORTH_SECRET_KEY_FILE (default ./data/secret.key), so a new
install works without editing config. Either way the key is never stored in
the database. Losing it means re-linking every connection, so back it up,
separately from database backups.
"""

import logging
import os
from pathlib import Path

from cryptography.fernet import Fernet, InvalidToken

from app.config import settings

log = logging.getLogger("networth.crypto")


class SecretKeyMissing(RuntimeError):
    pass


def generate_key() -> str:
    return Fernet.generate_key().decode()


def key_source() -> str | None:
    """'env', 'file', or None (no key yet / auto-create disabled)."""
    if settings.secret_key:
        return "env"
    if settings.secret_key_file and Path(settings.secret_key_file).is_file():
        return "file"
    return None


def ensure_key() -> str:
    """Return the key, creating the key file if needed. Raises SecretKeyMissing if neither source is allowed."""
    if settings.secret_key:
        return settings.secret_key
    if not settings.secret_key_file:
        raise SecretKeyMissing(
            "NETWORTH_SECRET_KEY is not set. Generate one with `uv run python -m app.cli genkey` "
            "and put it in .env as NETWORTH_SECRET_KEY=..."
        )
    path = Path(settings.secret_key_file)
    if path.is_file():
        return path.read_text().strip()
    path.parent.mkdir(parents=True, exist_ok=True)
    key = generate_key()
    # Create with owner-only permissions where the OS supports it (no-op on Windows).
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    with os.fdopen(fd, "w") as f:
        f.write(key + "\n")
    log.warning("Created a new encryption key at %s. Back it up somewhere other than your database backups.",
                path.resolve())
    return key


def _fernet() -> Fernet:
    return Fernet(ensure_key().encode())


def encrypt(plaintext: str) -> str:
    return _fernet().encrypt(plaintext.encode()).decode()


def decrypt(token: str) -> str:
    try:
        return _fernet().decrypt(token.encode()).decode()
    except InvalidToken as e:
        raise RuntimeError("Could not decrypt credential: the encryption key changed or data is corrupt") from e
