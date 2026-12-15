"""Import federal student loan balances from StudentAid.gov's "Download My Aid Data" file.

The file (MyStudentData.txt) is plain "Name:Value" lines in a fixed order
(NSLDS Download My Aid Data File Layout, Oct. 2022). Each loan starts with a
"Loan Type Code" line; its fields follow until the next loan or the grants.

The file also holds personal details (name, address, partial SSN inside the
Award ID). Only the loan fields below are read, the file itself is never stored,
and the Award ID is kept only as a one-way hash to recognise the loan next time.
"""

import hashlib
from dataclasses import dataclass, field
from datetime import UTC, date, datetime, time
from decimal import Decimal, InvalidOperation

from sqlalchemy import select
from sqlalchemy.orm import Session

from app.models import Account, AccountKind, AccountType, BalanceSnapshot
from app.money import as_utc, to_cents

SOURCE = "studentaid"
TOTAL_ID = f"{SOURCE}:total"
MAX_BYTES = 5_000_000


class NotAidFile(ValueError):
    pass


@dataclass
class Loan:
    type_code: str = ""
    description: str = ""
    award_hash: str = ""
    school: str = ""
    loan_date: date | None = None
    principal: Decimal = Decimal(0)
    interest: Decimal = Decimal(0)
    principal_as_of: date | None = None
    interest_as_of: date | None = None
    status: str = ""
    status_description: str = ""
    servicer: str = ""
    _fallback_key: list[str] = field(default_factory=list, repr=False)

    @property
    def balance(self) -> Decimal:
        return self.principal + self.interest

    @property
    def as_of(self) -> date | None:
        dates = [d for d in (self.principal_as_of, self.interest_as_of) if d]
        return max(dates) if dates else None

    @property
    def key(self) -> str:
        basis = self.award_hash or hashlib.sha256("|".join(self._fallback_key).encode()).hexdigest()
        return f"{SOURCE}:{basis[:24]}"

    @property
    def label(self) -> str:
        name = _title(self.description) or "Federal student loan"
        when = f" · {self.loan_date:%b %Y}" if self.loan_date else ""
        return (name + when)[:120]


@dataclass
class AidFile:
    loans: list[Loan]
    total_principal: Decimal | None
    total_interest: Decimal | None
    requested: date | None

    @property
    def total(self) -> Decimal:
        if self.total_principal is not None:
            return self.total_principal + (self.total_interest or Decimal(0))
        return sum((l.balance for l in self.loans), Decimal(0))

    @property
    def as_of(self) -> date | None:
        dates = [l.as_of for l in self.loans if l.as_of]
        return max(dates) if dates else self.requested


def _title(s: str) -> str:
    small = {"AND", "OF", "OR", "THE"}
    words = [w.capitalize() if w not in small else w.lower() for w in s.split()]
    return " ".join(words).replace("(Sula Eligible)", "").replace("Plus", "PLUS").strip()


def _money(v: str) -> Decimal:
    v = v.strip().replace("$", "").replace(",", "")
    if not v:
        return Decimal(0)
    try:
        return Decimal(v)
    except InvalidOperation:
        raise NotAidFile(f"Unexpected amount {v[:20]!r}") from None


def _date(v: str) -> date | None:
    v = v.strip()
    for fmt in ("%m/%d/%Y", "%Y-%m-%d"):
        try:
            return datetime.strptime(v[:10], fmt).date()
        except ValueError:
            continue
    return None


def _lines(text: str):
    """Yield (name, value) pairs. Tolerates the quoted, comma-ended style of the
    sample in the official layout as well as plain lines."""
    for raw in text.splitlines():
        line = raw.strip()
        if line.endswith(","):
            line = line[:-1].rstrip()
        if len(line) >= 2 and line[0] == '"' and line[-1] == '"':
            line = line[1:-1]
        name, sep, value = line.partition(":")
        if sep:
            yield name.strip(), value.strip()


def parse(text: str) -> AidFile:
    if len(text.encode("utf-8", "ignore")) > MAX_BYTES:
        raise NotAidFile("That file is too large to be a My Aid Data file")
    loans: list[Loan] = []
    cur: Loan | None = None
    seen_file_header = False
    total_p = total_i = None
    requested = None
    for name, value in _lines(text):
        if name == "File Source":
            seen_file_header = True
        elif name == "File Request Date":
            requested = _date(value.replace(".", "-")[:10]) if value else None
        elif name == "Student Total All Loans Outstanding Principal":
            total_p = _money(value)
        elif name == "Student Total All Loans Outstanding Interest":
            total_i = _money(value)
        elif name == "Loan Type Code":
            cur = Loan(type_code=value)
            loans.append(cur)
        elif name.startswith(("Grant ", "Overpayment", "Aid Overpayment", "Program ")):
            cur = None  # loans are over; don't let later sections overwrite loan fields
        elif cur is not None:
            match name:
                case "Loan Type Description":
                    cur.description = value
                case "Loan Award ID":
                    if value:
                        cur.award_hash = hashlib.sha256(value.encode()).hexdigest()
                case "Loan Attending School Name":
                    cur.school = value
                case "Loan Date":
                    cur.loan_date = _date(value)
                case "Loan Amount":
                    cur._fallback_key = [cur.type_code, value]
                case "Loan Outstanding Principal Balance":
                    cur.principal = _money(value)
                case "Loan Outstanding Principal Balance as of Date":
                    cur.principal_as_of = _date(value)
                case "Loan Outstanding Interest Balance":
                    cur.interest = _money(value)
                case "Loan Outstanding Interest Balance as of Date":
                    cur.interest_as_of = _date(value)
                case "Current Loan Status":
                    cur.status = value
                case "Current Loan Status Description":
                    cur.status_description = value
                case "Loan Status" if not cur.status:
                    cur.status = value
                case "Loan Status Description" if not cur.status_description:
                    cur.status_description = value
                case "Loan Contact Name" if not cur.servicer:
                    cur.servicer = value
    seen: set[str] = set()
    for i, l in enumerate(loans):
        l._fallback_key = [l.type_code, str(l.loan_date), l.school, *l._fallback_key[1:]]
        if l.key in seen:  # two loans that look identical: keep them apart
            l.award_hash = hashlib.sha256(f"{l.key}|{i}".encode()).hexdigest()
        seen.add(l.key)
    if not loans and total_p is None:
        raise NotAidFile(
            "This doesn't look like a My Aid Data file. On StudentAid.gov open your dashboard, "
            "choose “Download My Aid Data”, and upload the .txt file it gives you."
            if not seen_file_header else "The file has no loans in it."
        )
    return AidFile(loans=loans, total_principal=total_p, total_interest=total_i, requested=requested)


# ---- applying to the database -------------------------------------------------

@dataclass
class PlannedItem:
    key: str
    name: str
    servicer: str
    status: str
    principal: Decimal
    interest: Decimal
    as_of: date | None
    action: str  # "create", "update", "unchanged", "skip" (paid off, never tracked)
    account_id: int | None = None


def _when(d: date | None) -> datetime:
    """Midday UTC on the file's date, so it's the same calendar day in US time zones."""
    now = datetime.now(UTC)
    if d is None:
        return now
    return min(datetime.combine(d, time(12), tzinfo=UTC), now)


def _existing(session: Session) -> dict[str, Account]:
    rows = session.scalars(
        select(Account).where(Account.connection_id.is_(None), Account.external_id.like(f"{SOURCE}:%"))
    )
    return {a.external_id: a for a in rows}


def _latest(session: Session, account_id: int) -> BalanceSnapshot | None:
    return session.scalars(
        select(BalanceSnapshot).where(BalanceSnapshot.account_id == account_id)
        .order_by(BalanceSnapshot.as_of.desc(), BalanceSnapshot.id.desc()).limit(1)
    ).first()


def _action(session: Session, account: Account | None, cents: int, when: datetime) -> str:
    if account is None:
        return "create" if cents else "skip"
    latest = _latest(session, account.id)
    if latest and latest.balance_cents == cents and as_utc(latest.as_of) <= when:
        return "unchanged"
    return "update"


def plan(session: Session, aid: AidFile, mode: str) -> tuple[list[PlannedItem], list[Account]]:
    """What importing would do. Returns the items and the accounts of the other
    mode that would be archived (so loans aren't counted twice)."""
    existing = _existing(session)
    items: list[PlannedItem] = []
    if mode == "total":
        acct = existing.get(TOTAL_ID)
        principal = aid.total_principal if aid.total_principal is not None else sum((l.principal for l in aid.loans), Decimal(0))
        interest = aid.total_interest if aid.total_interest is not None else sum((l.interest for l in aid.loans), Decimal(0))
        when = _when(aid.as_of)
        items.append(PlannedItem(TOTAL_ID, acct.name if acct else "Federal student loans", "Federal Student Aid",
                                 f"{sum(1 for l in aid.loans if l.balance)} loan(s) with a balance",
                                 principal, interest, aid.as_of,
                                 _action(session, acct, to_cents(principal + interest), when),
                                 acct.id if acct else None))
        other = [a for k, a in existing.items() if k != TOTAL_ID and not a.is_archived]
    else:
        for l in aid.loans:
            acct = existing.get(l.key)
            items.append(PlannedItem(l.key, acct.name if acct else l.label, l.servicer,
                                     _title(l.status_description) or l.status, l.principal, l.interest, l.as_of,
                                     _action(session, acct, to_cents(l.balance), _when(l.as_of)),
                                     acct.id if acct else None))
        other = [a for k, a in existing.items() if k == TOTAL_ID and not a.is_archived]
    return items, other


def apply(session: Session, aid: AidFile, mode: str) -> tuple[list[PlannedItem], list[Account]]:
    items, other = plan(session, aid, mode)
    existing = _existing(session)
    for it in items:
        if it.action in ("skip", "unchanged"):
            continue
        acct = existing.get(it.key)
        if acct is None:
            acct = Account(name=it.name, institution=(_title(it.servicer) or "Federal Student Aid")[:120],
                           kind=AccountKind.liability, type=AccountType.loan, currency="USD",
                           is_manual=True, external_id=it.key)
            session.add(acct)
            session.flush()
            it.account_id = acct.id
        elif acct.is_archived and (it.principal + it.interest):
            acct.is_archived = False
        session.add(BalanceSnapshot(account_id=acct.id, balance_cents=to_cents(it.principal + it.interest),
                                    as_of=_when(it.as_of), source=SOURCE))
    for a in other:
        a.is_archived = True
    session.commit()
    return items, other
