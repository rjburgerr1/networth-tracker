"""SimpleFIN adapter (protocol v2, with v1 fallbacks). Spec: https://www.simplefin.org/protocol.html

Flow: the user pastes a Setup Token (base64 of a one-time claim URL). We POST
to it once to get an Access URL with embedded Basic Auth credentials, store
that encrypted, and GET {access_url}/accounts on each sync.

The Access URL is a credential: it is never logged or returned by the API.
"""

import base64
import binascii
import re
from datetime import UTC, datetime
from decimal import Decimal, InvalidOperation
from urllib.parse import urlsplit, urlunsplit

import httpx

from app.config import settings
from app.providers.base import FetchResult, ProviderAccount, ProviderAuthError, ProviderError, ProviderUnavailable

# Swappable in tests (httpx.MockTransport).
transport: httpx.BaseTransport | None = None


def _client() -> httpx.Client:
    # verify=True is httpx's default; certificates are always checked.
    return httpx.Client(transport=transport, timeout=settings.http_timeout_seconds, follow_redirects=False)


def _sanitize(text: object, limit: int = 300) -> str:
    text = re.sub(r"[\x00-\x1f\x7f]", " ", str(text)).strip()
    return text[:limit]


def _require_https(url: str, what: str) -> None:
    if urlsplit(url).scheme != "https":
        raise ValueError(f"{what} must use HTTPS")


def decode_setup_token(setup_token: str) -> str:
    token = "".join(setup_token.split())
    try:
        claim_url = base64.b64decode(token + "=" * (-len(token) % 4), validate=True).decode()
    except (binascii.Error, UnicodeDecodeError) as e:
        raise ValueError("That doesn't look like a SimpleFIN setup token") from e
    _require_https(claim_url, "Setup token URL")
    return claim_url


def claim_access_url(setup_token: str) -> str:
    """Exchange a one-time setup token for an Access URL."""
    claim_url = decode_setup_token(setup_token)
    try:
        with _client() as client:
            resp = client.post(claim_url, headers={"Content-Length": "0"})
    except httpx.HTTPError as e:
        raise ProviderUnavailable(f"Could not reach SimpleFIN: {type(e).__name__}") from e
    if resp.status_code == 403:
        raise ProviderAuthError(
            "SimpleFIN rejected this setup token: it was already used or doesn't exist. If you didn't use it "
            "yourself, someone else may have claimed it. Disable it in SimpleFIN Bridge and create a new one."
        )
    if 300 <= resp.status_code < 400:
        raise ProviderAuthError("SimpleFIN didn't accept this setup token (it isn't a valid claim link).")
    if resp.status_code != 200:
        raise ProviderUnavailable(f"SimpleFIN claim failed with HTTP {resp.status_code}")
    access_url = resp.text.strip()
    _require_https(access_url, "Access URL")
    if not urlsplit(access_url).username:
        raise ProviderUnavailable("SimpleFIN returned an Access URL without credentials")
    return access_url


def _split_credentials(access_url: str) -> tuple[str, httpx.BasicAuth]:
    parts = urlsplit(access_url)
    auth = httpx.BasicAuth(parts.username or "", parts.password or "")
    netloc = parts.hostname or ""
    if parts.port:
        netloc += f":{parts.port}"
    return urlunsplit((parts.scheme, netloc, parts.path.rstrip("/"), "", "")), auth


def _decimal(value: object) -> Decimal | None:
    if value is None or value == "":
        return None
    try:
        return Decimal(str(value))
    except InvalidOperation:
        return None


def _currency(value: object) -> str:
    """ISO code (upper-cased), or a custom-currency URL (points, miles) kept as-is."""
    cur = _sanitize(value or "USD", 200)
    return cur if cur.startswith("http") else cur.upper()


def parse_account_set(data: dict) -> FetchResult:
    result = FetchResult()

    # v2 structured errors, v1 plain strings.
    for err in data.get("errlist") or []:
        result.errors.append(
            ProviderError(
                code=_sanitize(err.get("code", "gen"), 40),
                message=_sanitize(err.get("msg", "Unknown error")),
                external_account_id=err.get("account_id"),
            )
        )
    if not data.get("errlist"):
        for msg in data.get("errors") or []:
            result.errors.append(ProviderError(code="gen", message=_sanitize(msg)))

    conn_names = {c.get("conn_id"): c.get("org_name") or c.get("name") for c in data.get("connections") or []}

    for raw in data.get("accounts") or []:
        balance = _decimal(raw.get("balance"))
        if raw.get("id") is None or balance is None:
            result.errors.append(ProviderError("act.", "Skipped an account with missing id or balance"))
            continue
        conn_id = raw.get("conn_id")
        # Account ids are only unique within a SimpleFIN connection (bank login).
        external_id = f"{conn_id}:{raw['id']}" if conn_id else str(raw["id"])
        institution = conn_names.get(conn_id) or raw.get("conn_name") or (raw.get("org") or {}).get("name")
        try:
            balance_date = datetime.fromtimestamp(int(raw.get("balance-date")), UTC)
        except (TypeError, ValueError):
            balance_date = datetime.now(UTC)
        result.accounts.append(
            ProviderAccount(
                external_id=_sanitize(external_id, 200),
                name=_sanitize(raw.get("name") or "Unnamed account", 120),
                institution=_sanitize(institution, 120) if institution else None,
                currency=_currency(raw.get("currency")),
                balance=balance,
                balance_date=balance_date,
                available_balance=_decimal(raw.get("available-balance")),
            )
        )
    return result


class SimpleFINProvider:
    name = "simplefin"

    def fetch(self, secret: str) -> FetchResult:
        base_url, auth = _split_credentials(secret)
        _require_https(base_url, "Access URL")
        try:
            with _client() as client:
                resp = client.get(
                    f"{base_url}/accounts", params={"balances-only": "1", "version": "2"}, auth=auth
                )
        except httpx.HTTPError as e:
            raise ProviderUnavailable(f"Could not reach SimpleFIN: {type(e).__name__}") from e
        if resp.status_code == 403:
            raise ProviderAuthError("SimpleFIN access was revoked or the credentials are invalid. Re-link it.")
        if resp.status_code == 402:
            raise ProviderUnavailable("SimpleFIN Bridge says payment is required. Check your subscription.")
        if resp.status_code != 200:
            raise ProviderUnavailable(f"SimpleFIN returned HTTP {resp.status_code}")
        try:
            data = resp.json()
        except ValueError as e:
            raise ProviderUnavailable("SimpleFIN returned invalid JSON") from e
        return parse_account_set(data)
