"""Saving a balance in your net worth Worker. Shared by the scripts here; not run by itself."""

import json
import re
import urllib.error
import urllib.request
from urllib.parse import urlsplit

# A change bigger than both of these needs --force.
JUMP_FRACTION, JUMP_CENTS = 0.20, 1_000_00


class Refused(Exception):
    """Nothing was saved; the message says why."""


def dollars(cents: int) -> str:
    return f"${cents / 100:,.2f}"


def pause(message: str) -> None:
    try:
        input(message)
    except EOFError:
        pass


class Worker:
    """The few admin calls the scripts need."""

    def __init__(self, url: str, password: str):
        parts = urlsplit(url.strip().rstrip("/"))
        local = parts.hostname in ("localhost", "127.0.0.1")
        if not parts.hostname or "<" in url or not (parts.scheme == "https" or (parts.scheme == "http" and local)):
            raise Refused("NETWORTH_URL in .env should look like https://networth.you.workers.dev")
        self.base, self.cookie = f"{parts.scheme}://{parts.netloc}", ""
        self.call("POST", "/api/login", {"password": password})

    def call(self, method: str, path: str, body: dict | None = None) -> dict:
        request = urllib.request.Request(self.base + path, method=method, data=json.dumps(body).encode() if body else None,
                                         headers={"Content-Type": "application/json", "User-Agent": "networth-script",
                                                  **({"Cookie": self.cookie} if self.cookie else {})})
        try:
            with urllib.request.urlopen(request, timeout=30) as response:
                if cookie := response.headers.get("Set-Cookie"):
                    self.cookie = cookie.split(";")[0]
                return json.load(response)
        except urllib.error.HTTPError as e:
            try:
                why = json.load(e)["error"]
            except (ValueError, KeyError, TypeError):
                why = f"HTTP {e.code}"
            raise Refused(f"Your net worth Worker said: {why}") from None
        except (urllib.error.URLError, TimeoutError, ValueError):
            raise Refused(f"Couldn't reach your net worth Worker at {self.base}") from None

    def save(self, name: str, owed: int, similar: str, force: bool) -> str:
        """Create or update the debt called `name`. Returns what happened, for printing.
        `similar` is a pattern for other entries that might be the same debt."""
        state = self.call("GET", "/api/state")
        entries, debts = state["manual"], state.get("debts", [])
        # A debt in the Debts tab keeps its payment schedule; only its balance is corrected.
        debt = next((d for d in debts if d["name"].lower() == name.lower()), None)
        if debt:
            old = debt["owed_cents"]
            if old == owed:
                return "no change"
            self.check_jump(old, owed, force)
            self.call("POST", f"/api/debts/{debt['id']}/events",
                      {"kind": "set", "amount": f"{owed / 100:.2f}", "note": "Updated by script"})
            return f"was {dollars(old)}"
        mine = [m for m in entries if m["name"] == name]
        if len(mine) > 1:
            raise Refused(f"There are {len(mine)} entries named {name!r}. Delete the extras on the admin page.")
        body = {"name": name, "amount": f"{-owed / 100:.2f}"}
        if not mine:
            others = [m["name"] for m in entries + debts if re.search(similar, m["name"], re.I)]
            if others and not force:
                raise Refused(f"You already have {others[0]!r}, so this could count the debt twice. Delete it on the "
                              f"admin page, or rename it {name!r}. If it's a different debt, use --force.")
            self.call("POST", "/api/manual", body)
            return "added"
        old = -mine[0]["amount_cents"]
        if old == owed:
            return "no change"
        self.check_jump(old, owed, force)
        self.call("PATCH", f"/api/manual/{mine[0]['id']}", body)
        return f"was {dollars(old)}"

    @staticmethod
    def check_jump(old: int, owed: int, force: bool) -> None:
        if not force and abs(owed - old) > max(abs(old) * JUMP_FRACTION, JUMP_CENTS):
            raise Refused(f"The total went from {dollars(old)} to {dollars(owed)}. If that's right, run this again with --force.")
