"""Fill a SEPARATE demo database with made-up accounts and ~6 months of history,
for trying the dashboard. Refuses to touch a database that already has data.

    $env:NETWORTH_DATABASE_URL = "sqlite:///./data/demo.db"
    $env:NETWORTH_DEMO_PASSWORD = "<at least 12 characters>"
    uv run python scripts/seed_demo.py
"""

import os
import random
import sys
from datetime import UTC, datetime, timedelta
from decimal import Decimal

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from sqlalchemy import func, select  # noqa: E402

from app import auth  # noqa: E402
from app.db import SessionLocal, init_db  # noqa: E402
from app.models import Account, AccountKind, AccountType, BalanceSnapshot  # noqa: E402
from app.money import to_cents  # noqa: E402

DEMO = [
    # name, institution, type, kind, start, drift/day, noise
    ("Everyday Checking", "Demo Bank", AccountType.checking, AccountKind.asset, 4200, 3, 450),
    ("High Yield Savings", "Demo Bank", AccountType.savings, AccountKind.asset, 18000, 25, 0),
    ("Brokerage", "Demo Invest", AccountType.investment, AccountKind.asset, 42000, 40, 600),
    ("401(k)", "Demo Invest", AccountType.retirement, AccountKind.asset, 88000, 70, 900),
    ("House", None, AccountType.property, AccountKind.asset, 410000, 0, 0),
    ("Rewards Card", "Demo Bank", AccountType.credit_card, AccountKind.liability, 1400, 0, 500),
    ("Car Loan", "Demo Auto", AccountType.loan, AccountKind.liability, 16500, -12, 0),
    ("Mortgage", "Demo Home", AccountType.mortgage, AccountKind.liability, 298000, -28, 0),
]


def main() -> int:
    password = os.environ.get("NETWORTH_DEMO_PASSWORD")
    if not password:
        print("Set NETWORTH_DEMO_PASSWORD first.")
        return 1
    init_db()
    random.seed(7)
    now = datetime.now(UTC)
    with SessionLocal() as s:
        if s.scalar(select(func.count(Account.id))):
            print("This database already has accounts; refusing to add demo data.")
            return 1
        for name, inst, type_, kind, start, drift, noise in DEMO:
            manual = type_ == AccountType.property
            acct = Account(name=name, institution=inst, type=type_, kind=kind, is_manual=manual,
                           last_seen_at=None if manual else now, provider_balance_date=None if manual else now)
            s.add(acct)
            s.flush()
            value = float(start)
            for days_ago in range(180, -1, -1 if not manual else -60):
                value = max(0.0, value + drift * (1 if not manual else 60) + random.uniform(-noise, noise) * 0.3)
                if manual:
                    value += 2500
                s.add(BalanceSnapshot(account_id=acct.id, balance_cents=to_cents(Decimal(f"{value:.2f}")),
                                      as_of=now - timedelta(days=days_ago, hours=1), source="demo"))
        s.commit()
        auth.set_password(s, password)
    print("Demo data created.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
