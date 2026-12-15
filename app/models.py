"""Database tables.

Money is stored as integer minor units (cents) to avoid float rounding.

Sign convention: every balance is stored as a non-negative-is-normal amount
in the account's own terms. Asset accounts hold what you own; liability
accounts hold what you owe (a $500 credit card balance is stored as 50000 on
a liability account). Net worth = sum(assets) - sum(liabilities). Provider
adapters (Phase 2) are responsible for normalizing into this convention.
"""

import enum
from datetime import UTC, datetime

from sqlalchemy import BigInteger, DateTime, Enum, ForeignKey, Index, String, UniqueConstraint
from sqlalchemy.orm import Mapped, mapped_column, relationship

from app.db import Base


def utcnow() -> datetime:
    return datetime.now(UTC)


class AccountKind(str, enum.Enum):
    asset = "asset"
    liability = "liability"


class AccountType(str, enum.Enum):
    checking = "checking"
    savings = "savings"
    credit_card = "credit_card"
    loan = "loan"
    mortgage = "mortgage"
    line_of_credit = "line_of_credit"
    investment = "investment"
    retirement = "retirement"
    crypto = "crypto"
    property = "property"
    vehicle = "vehicle"
    cash = "cash"
    other = "other"


DEFAULT_KIND: dict[AccountType, AccountKind] = {
    AccountType.credit_card: AccountKind.liability,
    AccountType.loan: AccountKind.liability,
    AccountType.mortgage: AccountKind.liability,
    AccountType.line_of_credit: AccountKind.liability,
}


class ConnectionStatus(str, enum.Enum):
    active = "active"
    needs_reauth = "needs_reauth"
    error = "error"
    disabled = "disabled"


class Connection(Base):
    """A link to a data provider (e.g. one SimpleFIN access URL). Unused until Phase 2."""

    __tablename__ = "connections"

    id: Mapped[int] = mapped_column(primary_key=True)
    provider: Mapped[str] = mapped_column(String(32))  # "simplefin", later "coinbase", "evm_wallet", ...
    name: Mapped[str] = mapped_column(String(120))
    # Encrypted credential (access URL / token). Never store plaintext here.
    encrypted_secret: Mapped[str | None] = mapped_column(String, default=None)
    status: Mapped[ConnectionStatus] = mapped_column(
        Enum(ConnectionStatus, native_enum=False), default=ConnectionStatus.active
    )
    last_synced_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), default=None)
    last_error: Mapped[str | None] = mapped_column(String, default=None)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow)

    accounts: Mapped[list["Account"]] = relationship(back_populates="connection")


class Account(Base):
    __tablename__ = "accounts"
    __table_args__ = (UniqueConstraint("connection_id", "external_id"),)

    id: Mapped[int] = mapped_column(primary_key=True)
    connection_id: Mapped[int | None] = mapped_column(ForeignKey("connections.id", ondelete="SET NULL"))
    external_id: Mapped[str | None] = mapped_column(String(200))  # provider's account id
    name: Mapped[str] = mapped_column(String(120))
    institution: Mapped[str | None] = mapped_column(String(120))
    kind: Mapped[AccountKind] = mapped_column(Enum(AccountKind, native_enum=False))
    type: Mapped[AccountType] = mapped_column(Enum(AccountType, native_enum=False))
    # ISO code, or a SimpleFIN custom-currency URL (reward points, miles).
    currency: Mapped[str] = mapped_column(String(200), default="USD")
    is_manual: Mapped[bool] = mapped_column(default=True)
    # Excluded from net worth (e.g. closed accounts) but history is kept.
    is_archived: Mapped[bool] = mapped_column(default=False)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow)
    # Synced accounts only. Unchanged balances don't create snapshots, so freshness
    # is tracked here: when the provider last returned this account, and the
    # balance date it reported (a bank link broken inside SimpleFIN keeps
    # returning an old balance date).
    last_seen_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), default=None)
    provider_balance_date: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), default=None)

    connection: Mapped[Connection | None] = relationship(back_populates="accounts")
    snapshots: Mapped[list["BalanceSnapshot"]] = relationship(
        back_populates="account", cascade="all, delete-orphan", passive_deletes=True
    )


class SyncRun(Base):
    """One attempt to sync one connection. Skipped syncs (too soon) aren't logged."""

    __tablename__ = "sync_runs"
    __table_args__ = (Index("ix_sync_run_conn_time", "connection_id", "started_at"),)

    id: Mapped[int] = mapped_column(primary_key=True)
    connection_id: Mapped[int | None] = mapped_column(ForeignKey("connections.id", ondelete="SET NULL"))
    trigger: Mapped[str] = mapped_column(String(16))  # "scheduled", "manual", "connect"
    started_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow)
    finished_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), default=None)
    status: Mapped[str] = mapped_column(String(16))  # "ok", "partial", "auth_error", "unavailable", "error"
    accounts_seen: Mapped[int] = mapped_column(default=0)
    snapshots_added: Mapped[int] = mapped_column(default=0)
    message: Mapped[str | None] = mapped_column(String, default=None)
    # Whether this run left the connection in a "needs attention" state.
    # Alerts fire only when this flips, so a broken link alerts once, not every 6h.
    problem: Mapped[bool] = mapped_column(default=False)


class AuthConfig(Base):
    """The single user's login settings (one row, id=1). Set up from the CLI."""

    __tablename__ = "auth_config"

    id: Mapped[int] = mapped_column(primary_key=True)
    password_hash: Mapped[str | None] = mapped_column(String, default=None)  # argon2id
    totp_secret_encrypted: Mapped[str | None] = mapped_column(String, default=None)
    # Last accepted TOTP time-step, so a code can't be replayed.
    totp_last_step: Mapped[int | None] = mapped_column(BigInteger, default=None)
    updated_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow)


class AuthSession(Base):
    __tablename__ = "auth_sessions"

    id: Mapped[int] = mapped_column(primary_key=True)
    token_hash: Mapped[str] = mapped_column(String(64), unique=True)  # sha256; the raw token is only in the cookie
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow)
    expires_at: Mapped[datetime] = mapped_column(DateTime(timezone=True))
    last_seen_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow)
    user_agent: Mapped[str | None] = mapped_column(String(300), default=None)


class WidgetToken(Base):
    """A read-only key for a phone widget. It can only read the summary, nothing else.
    Only its SHA-256 is stored; delete the row to revoke it."""

    __tablename__ = "widget_tokens"

    id: Mapped[int] = mapped_column(primary_key=True)
    name: Mapped[str] = mapped_column(String(80))
    token_hash: Mapped[str] = mapped_column(String(64), unique=True)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow)
    last_used_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), default=None)


class BalanceSnapshot(Base):
    __tablename__ = "balance_snapshots"
    __table_args__ = (Index("ix_snapshot_account_time", "account_id", "as_of"),)

    id: Mapped[int] = mapped_column(primary_key=True)
    account_id: Mapped[int] = mapped_column(ForeignKey("accounts.id", ondelete="CASCADE"))
    balance_cents: Mapped[int] = mapped_column(BigInteger)
    # When the balance was true (provider's "balance-date"), not when we stored it.
    as_of: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow)
    source: Mapped[str] = mapped_column(String(32), default="manual")
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow)

    account: Mapped[Account] = relationship(back_populates="snapshots")
