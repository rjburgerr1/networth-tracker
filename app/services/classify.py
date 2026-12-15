"""Guess an account's type from its name and balance.

SimpleFIN doesn't report account types, so this is a best guess made once,
when the account is first seen. Fix wrong guesses with PATCH /accounts/{id};
later syncs never overwrite your choice.
"""

import re
from decimal import Decimal

from app.models import DEFAULT_KIND, AccountKind, AccountType

# Checked in order; first match wins. Word-boundary matches on the lowercased name.
_RULES: list[tuple[AccountType, list[str]]] = [
    (AccountType.mortgage, ["mortgage", "home loan"]),
    (AccountType.line_of_credit, ["heloc", "line of credit", "credit line", r"\bloc\b"]),
    (AccountType.loan, ["loan", "auto", "student", "personal loan", "lending"]),
    (AccountType.credit_card, ["credit card", "card", "visa", "mastercard", "amex", "american express",
                               "sapphire", "freedom", "venture", "quicksilver", "double cash"]),
    (AccountType.checking, ["checking", "chk", "share draft", "spending", "everyday"]),
    (AccountType.retirement, ["401k", "403b", "ira", "roth", "sep", "pension", "retirement", "tsp"]),
    (AccountType.investment, ["brokerage", "investment", "joint tenant", "hsa", "529", "stock", "trading"]),
    (AccountType.savings, ["savings", "money market", r"\bmmda?\b", r"\bcd\b", "certificate", "share"]),
]


def guess(name: str, balance: Decimal) -> tuple[AccountType, AccountKind]:
    lowered = name.lower()
    for account_type, patterns in _RULES:
        if any(re.search(rf"\b{p}\b" if not p.startswith(r"\b") else p, lowered) for p in patterns):
            return account_type, DEFAULT_KIND.get(account_type, AccountKind.asset)
    # Unknown name: SimpleFIN reports money owed as negative, so a negative
    # balance most likely means a liability.
    if balance < 0:
        return AccountType.other, AccountKind.liability
    return AccountType.other, AccountKind.asset
