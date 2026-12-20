# /// script
# requires-python = ">=3.12"
# dependencies = ["selenium>=4.20", "python-dotenv>=1.0"]
# ///
"""Read your Nelnet student loan balance and save it in your net worth Worker.

    uv run --script scripts/nelnet_login.py

Copy .env.example to .env first and fill in your logins. They're stored as plain
text, so anyone who can read your files can read them.

In its own Chrome window, the script declines optional cookies, ACCEPTS NELNET'S
FEDERAL NOTICE AND TERMS OF USE FOR YOU (read them once at
https://nelnet.studentaid.gov/account/agreements), signs in and reads your loan
balances. Only a security code, if Nelnet asks for one, is left to you. The login is
typed only on Nelnet's own sign-in address and submitted once: if Nelnet rejects it,
the script doesn't retry, so it can't lock your account.

The total (principal plus unpaid interest) is saved as a manual entry named "Nelnet
student loans", a negative amount. Keep that name, or the next run adds a second
entry. Nothing is saved if the page can't be read or the numbers don't add up; the
page layout, with every digit hidden, then goes to data/nelnet-layout.txt.
Use --force to accept an unusually large change.
"""

import json
import re
import sys
import time
import urllib.error
import urllib.request
from pathlib import Path
from urllib.parse import urlsplit

from dotenv import dotenv_values
from selenium import webdriver
from selenium.common.exceptions import WebDriverException
from selenium.webdriver.common.by import By

ROOT = Path(__file__).resolve().parent.parent
SITE = "https://nelnet.studentaid.gov"
AUTH = "https://auth.nelnet.studentaid.gov"  # where the login form is
LOG_IN, LOANS = "/account/login", "/loan-details"
SIGNED_OUT = ("", "/welcome", LOG_IN, "/account/agreements")
FORM_SECONDS, CODE_SECONDS, SETTLE_SECONDS = 90, 300, 5
ENTRY = "Nelnet student loans"
# A change bigger than both of these needs --force.
JUMP_FRACTION, JUMP_CENTS = 0.20, 1_000_00
AMOUNT = re.compile(r"^\$(\d{1,3}(,\d{3})*|\d+)\.\d{2}$")
LAYOUT_FILE = ROOT / "data" / "nelnet-layout.txt"
DETAILS = re.compile(r"loan|group|balance|detail", re.I)


def at(driver, site: str) -> bool:
    a, b = urlsplit(driver.current_url), urlsplit(site)
    return (a.scheme, a.netloc) == (b.scheme, b.netloc)


def visible(driver, css: str) -> list:
    return [e for e in driver.find_elements(By.CSS_SELECTOR, css) if e.is_displayed() and e.is_enabled()]


def decline_cookies(driver) -> None:
    """The cookie banner sits on top of the page and blocks clicks."""
    for host in driver.find_elements(By.ID, "transcend-consent-manager"):
        for button in host.shadow_root.find_elements(By.CSS_SELECTOR, "button"):
            if button.text.strip().lower() == "reject all":
                button.click()
                return


def sign_in(driver, username: str, password: str) -> bool:
    """Click through to the login form and submit it once. False if it never shows up."""
    deadline = time.monotonic() + FORM_SECONDS
    while time.monotonic() < deadline:
        try:
            decline_cookies(driver)
            if at(driver, SITE):
                for button in visible(driver, "#accept-disclaimer"):
                    button.click()
            elif at(driver, AUTH):
                user, secret = visible(driver, "#username-textfield"), visible(driver, "#password-textfield")
                if user and secret:
                    user[0].clear()
                    user[0].send_keys(username)
                    secret[0].send_keys(password)
                    visible(driver, "#btnSubmit")[0].click()
                    return True
        except (WebDriverException, IndexError):
            driver.current_url  # raises if the window was closed; otherwise the page was just changing
        time.sleep(1)
    return False


def path(driver) -> str:
    """The page's path only: the rest of the address can hold sign-in codes."""
    return urlsplit(driver.current_url).path.rstrip("/").lower()


def signed_in(driver) -> bool:
    """Nelnet sends you back to its main address once the login and any code are done.
    It then finishes signing in there, so wait until the address stops changing:
    leaving too early throws the sign-in away."""
    deadline = time.monotonic() + CODE_SECONDS
    told, last, since = False, None, time.monotonic()
    time.sleep(3)
    while time.monotonic() < deadline:
        try:
            if driver.current_url != last:
                last, since = driver.current_url, time.monotonic()
                print(f"  at {urlsplit(last).netloc}{path(driver)}")
            if at(driver, SITE) and time.monotonic() - since > SETTLE_SECONDS:
                return path(driver) not in SIGNED_OUT
            if not told and at(driver, AUTH) and time.monotonic() - since > SETTLE_SECONDS:
                told = True
                print("Nelnet needs you in the window: enter the security code, or fix the login if it was rejected.")
        except WebDriverException:
            driver.current_url  # raises if the window was closed
        time.sleep(0.5)
    return False


def open_loans(driver) -> bool:
    """Open loan details, by the site's own link if there is one (a full page load
    can drop the sign-in). If sent back to the notice, accept it and try once more."""
    for attempt in range(2):
        links = driver.find_elements(By.CSS_SELECTOR, f"a[href$='{LOANS}']")
        if links:
            driver.execute_script("arguments[0].click()", links[0])  # it may be inside a closed menu
        else:
            driver.get(SITE + LOANS)
        time.sleep(SETTLE_SECONDS + 3)
        print(f"  at {urlsplit(driver.current_url).netloc}{path(driver)}")
        if at(driver, SITE) and path(driver) == LOANS:
            return True
        if attempt == 0 and at(driver, SITE):
            decline_cookies(driver)
            for button in visible(driver, "#accept-disclaimer"):
                button.click()
            # Never types the login again: if Nelnet asks for it, that's yours to do.
            if not signed_in(driver):
                return False
    return False


def open_details(driver) -> None:
    """Expand collapsed loan sections. Never touches payment or settings buttons."""
    for button in visible(driver, "main button[aria-expanded=false], [role=main] button[aria-expanded=false]")[:20]:
        try:
            if DETAILS.search(button.accessible_name or button.text):
                button.click()
        except WebDriverException:
            continue


# Each piece of text in the page's main part (not the header, which has your name),
# with the tag and ids needed to find it again.
LAYOUT_JS = """
const root = document.querySelector('main, [role=main]');
if (!root) return null;
return [...root.querySelectorAll('*')].filter(e => e.offsetParent && !e.closest('script,style,svg')).map(e => {
  const own = [...e.childNodes].filter(n => n.nodeType === 3).map(n => n.textContent.trim()).filter(Boolean).join(' ');
  const cy = e.closest('[data-cy]');
  return own && [e.tagName.toLowerCase(), e.id && '#' + e.id, cy && 'cy=' + cy.dataset.cy, '| ' + own.slice(0, 120)].filter(Boolean).join(' ');
}).filter(Boolean);
"""


def save_layout(driver) -> int:
    """Save how the loan page is laid out, every digit replaced by #. Returns the line count."""
    lines = driver.execute_script(LAYOUT_JS) or []
    if lines:
        LAYOUT_FILE.parent.mkdir(parents=True, exist_ok=True)
        LAYOUT_FILE.write_text("\n".join(re.sub(r"\d", "#", l) for l in lines), encoding="utf-8")
    return len(lines)


READ_JS = """
const all = cy => [...document.querySelectorAll(`[data-cy="${cy}"]`)].map(e => e.textContent.trim());
return {groups: all('group-headline').length, current: all('current-balance-value'),
        outstanding: all('outstanding-balance-value'), principal: all('principal-balance-value')};
"""


def read_balances(driver) -> dict | None:
    """The amounts for each loan group, once they've all loaded."""
    for _ in range(20):
        r = driver.execute_script(READ_JS)
        if r["groups"] and len(r["current"]) == 1 and len(r["outstanding"]) == len(r["principal"]) == r["groups"] \
                and all([*r["current"], *r["outstanding"], *r["principal"]]):
            return {"current": r["current"][0], "outstanding": r["outstanding"], "principal": r["principal"]}
        time.sleep(1)
    return None


class Refused(Exception):
    """Nothing was saved; the message says why."""


def to_cents(text: str) -> int:
    if not AMOUNT.match(text):
        raise Refused("Nelnet showed a balance in a form this script doesn't know.")
    return int(re.sub(r"\D", "", text))


def dollars(cents: int) -> str:
    return f"${cents / 100:,.2f}"


def total_owed(balances: dict) -> int:
    """Principal plus unpaid interest, in cents. The loan groups must add up to
    Nelnet's headline (which may or may not include unpaid interest)."""
    outstanding = [to_cents(v) for v in balances["outstanding"]]
    principal = [to_cents(v) for v in balances["principal"]]
    if to_cents(balances["current"]) not in (sum(outstanding), sum(principal)):
        raise Refused("The loan groups don't add up to Nelnet's total.")
    return sum(outstanding)


class Worker:
    """The few admin calls this needs."""

    def __init__(self, url: str, password: str):
        parts = urlsplit(url.strip().rstrip("/"))
        local = parts.hostname in ("localhost", "127.0.0.1")
        if not parts.hostname or "<" in url or not (parts.scheme == "https" or (parts.scheme == "http" and local)):
            raise Refused("NETWORTH_URL in .env should look like https://networth.you.workers.dev")
        self.base, self.cookie = f"{parts.scheme}://{parts.netloc}", ""
        self.call("POST", "/api/login", {"password": password})

    def call(self, method: str, path: str, body: dict | None = None) -> dict:
        request = urllib.request.Request(self.base + path, method=method, data=json.dumps(body).encode() if body else None,
                                         headers={"Content-Type": "application/json", "User-Agent": "networth-nelnet-script",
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

    def save(self, owed: int, force: bool) -> str:
        """Create or update the entry. Returns what happened, for printing."""
        entries = self.call("GET", "/api/state")["manual"]
        mine = [m for m in entries if m["name"] == ENTRY]
        if len(mine) > 1:
            raise Refused(f"There are {len(mine)} entries named {ENTRY!r}. Delete the extras on the admin page.")
        body = {"name": ENTRY, "amount": f"{-owed / 100:.2f}"}
        if not mine:
            similar = [m["name"] for m in entries if re.search(r"nelnet|student", m["name"], re.I)]
            if similar and not force:
                raise Refused(f"You already have {similar[0]!r}, so this could count the loans twice. Delete it on the "
                              f"admin page, or rename it {ENTRY!r}. If it's a different loan, use --force.")
            self.call("POST", "/api/manual", body)
            return "added"
        old = -mine[0]["amount_cents"]
        if old == owed:
            return "no change"
        if not force and abs(owed - old) > max(abs(old) * JUMP_FRACTION, JUMP_CENTS):
            raise Refused(f"The total went from {dollars(old)} to {dollars(owed)}. If that's right, run this again with --force.")
        self.call("PATCH", f"/api/manual/{mine[0]['id']}", body)
        return f"was {dollars(old)}"


def pause(message: str) -> None:
    try:
        input(message)
    except EOFError:
        pass


def main() -> int:
    env = dotenv_values(ROOT / ".env", interpolate=False)
    username, password = env.get("NELNET_USERNAME"), env.get("NELNET_PASSWORD")
    url, admin = env.get("NETWORTH_URL"), env.get("NETWORTH_ADMIN_PASSWORD")
    if not (username and password and url and admin):
        print("Copy .env.example to .env and fill in all four values first.")
        return 1
    try:
        worker = Worker(url, admin)  # first, so a wrong address or password shows up before Nelnet opens
    except Refused as e:
        print(e)
        return 1
    options = webdriver.ChromeOptions()
    # Its own profile, so Nelnet can remember this browser if you tell it to.
    options.add_argument(f"--user-data-dir={ROOT / 'data' / 'nelnet-browser'}")
    driver = webdriver.Chrome(options=options)
    try:
        driver.set_window_size(1400, 950)  # narrower, and Nelnet's menu covers the page
        driver.get(SITE + LOG_IN)
        if not sign_in(driver, username, password):
            print(f"The login form didn't show up. Stopped at {urlsplit(driver.current_url).path}")
            pause("Press Enter to close the window... ")
            return 1
        print("Login submitted.")
        if not signed_in(driver):
            print("Sign-in didn't finish. If the window shows an error, that's why.")
            pause("Press Enter to close the window... ")
            return 1
        print("Signed in. Opening loan details.")
        if not open_loans(driver):
            print("Couldn't open loan details.")
            pause("Press Enter to close the window... ")
            return 1
        decline_cookies(driver)
        open_details(driver)
        time.sleep(2)
        balances = read_balances(driver)
        if balances is None:
            count = save_layout(driver)
            print("Nothing saved. The balances weren't where they used to be."
                  + (f" The page layout, digits hidden, is in {LAYOUT_FILE.relative_to(ROOT)}" if count else ""))
            return 1
    except WebDriverException:
        print("The window was closed or stopped responding.")
        return 1
    finally:
        try:
            driver.quit()
        except WebDriverException:
            pass
    try:
        owed = total_owed(balances)
        result = worker.save(owed, force="--force" in sys.argv[1:])
    except Refused as e:
        print(f"Nothing saved. {e}")
        return 1
    print(f"Saved. {ENTRY}: {dollars(owed)} owed ({result})")
    return 0


if __name__ == "__main__":
    sys.exit(main())
