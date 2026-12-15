"""Provider adapter interface.

Each data source (SimpleFIN now; exchanges and wallets in Phase 3) turns its
API response into ProviderAccount records. The sync service handles storage,
classification and sign conventions, so adapters stay thin.
"""

from dataclasses import dataclass, field
from datetime import datetime
from decimal import Decimal
from typing import Protocol


@dataclass
class ProviderAccount:
    external_id: str  # stable and unique within one Connection
    name: str
    institution: str | None
    currency: str
    # Balance exactly as the provider reports it. For SimpleFIN, money owed is negative.
    balance: Decimal
    balance_date: datetime
    available_balance: Decimal | None = None


@dataclass
class ProviderError:
    code: str  # e.g. "con.auth", "act.failed", "gen"
    message: str  # sanitized, safe to show
    external_account_id: str | None = None


@dataclass
class FetchResult:
    accounts: list[ProviderAccount] = field(default_factory=list)
    errors: list[ProviderError] = field(default_factory=list)


class ProviderAuthError(Exception):
    """Credential rejected (revoked, wrong, or claim token already used). User must re-link."""


class ProviderUnavailable(Exception):
    """Temporary failure (network, 5xx, payment required). Retry later."""


class Provider(Protocol):
    name: str

    def fetch(self, secret: str) -> FetchResult: ...
