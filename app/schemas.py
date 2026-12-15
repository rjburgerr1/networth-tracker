from datetime import date, datetime
from decimal import Decimal
from typing import Annotated

from pydantic import BaseModel, ConfigDict, Field, PlainSerializer, field_validator

from app.models import AccountKind, AccountType
from app.money import as_utc

# Decimal internally, plain JSON number on the wire (easy for the dashboard and widget).
Money = Annotated[Decimal, PlainSerializer(float, return_type=float, when_used="json")]


class AccountCreate(BaseModel):
    name: str = Field(min_length=1, max_length=120)
    type: AccountType
    kind: AccountKind | None = None  # defaults from type (credit_card/loan/... -> liability)
    institution: str | None = Field(default=None, max_length=120)
    currency: str = Field(default="USD", min_length=3, max_length=10)
    initial_balance: Money | None = None

    @field_validator("currency")
    @classmethod
    def upper(cls, v: str) -> str:
        return v.upper()


class AccountUpdate(BaseModel):
    name: str | None = Field(default=None, min_length=1, max_length=120)
    type: AccountType | None = None
    kind: AccountKind | None = None
    institution: str | None = None
    is_archived: bool | None = None


class AccountOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: int
    name: str
    institution: str | None
    kind: AccountKind
    type: AccountType
    currency: str
    is_manual: bool
    is_archived: bool
    connection_id: int | None
    balance: Money | None = None
    balance_as_of: datetime | None = None
    last_seen_at: datetime | None = None
    is_stale: bool = False


class BalanceCreate(BaseModel):
    balance: Money = Field(description="For liabilities, the amount owed as a positive number.")
    as_of: datetime | None = None

    @field_validator("as_of")
    @classmethod
    def utc(cls, v: datetime | None) -> datetime | None:
        return as_utc(v) if v else None


class BalanceOut(BaseModel):
    id: int
    account_id: int
    balance: Money
    as_of: datetime
    source: str


class AccountBalanceOut(BaseModel):
    account_id: int
    name: str
    kind: AccountKind
    type: AccountType
    currency: str
    balance: Money
    as_of: datetime


class NetWorthOut(BaseModel):
    at: datetime
    currency: str
    net_worth: Money
    assets: Money
    liabilities: Money
    by_type: dict[str, Money]
    accounts: list[AccountBalanceOut]
    unconverted: list[AccountBalanceOut] = Field(description="Other-currency accounts, not in totals yet.")
    accounts_without_balance: list[int]
    stale_account_ids: list[int] = Field(description="Synced accounts not refreshed recently; total may be off.")
    last_synced_at: datetime | None = Field(description="Most recent successful sync of any connection.")


class HistoryPoint(BaseModel):
    date: date
    net_worth: Money
    assets: Money
    liabilities: Money


class HistoryOut(BaseModel):
    currency: str
    points: list[HistoryPoint]


class AccountSeries(BaseModel):
    account_id: int
    name: str
    institution: str | None
    kind: AccountKind
    type: AccountType
    values: list[Money | None]


class AccountHistoryOut(BaseModel):
    currency: str
    dates: list[date]
    accounts: list[AccountSeries]
