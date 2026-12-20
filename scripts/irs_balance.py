# /// script
# requires-python = ">=3.12"
# dependencies = ["selenium>=4.20", "python-dotenv>=1.0"]
# ///
"""Read what you owe the IRS and save it in your net worth Worker.

    uv run --script scripts/irs_balance.py

Copy .env.example to .env first and fill in your Login.gov login. It's stored as
plain text, so anyone who can read your files can read it. ID.me won't work: it blocks
browsers controlled by a script. Leave IRS_EMAIL and IRS_PASSWORD empty to sign in
yourself.

The script opens your IRS online account in its own Chrome window and signs in. The
security code is left to you. The login is typed only on the real Login.gov address
and submitted once: if it's rejected, the script doesn't retry, so it can't lock your
account. The window forgets your sign-in when it closes.

The first time, you pick which amount on the page is your total balance. Later runs
take the amount with the same label, and ask again if they can't find exactly one.

The amount is saved as a manual entry named "IRS balance", a negative amount. Keep
that name, or the next run adds a second entry. NETWORTH_URL and
NETWORTH_ADMIN_PASSWORD must be in .env.

    --pick     choose the amount again
    --force    accept an unusually large change
"""

import re
import sys
import time
from pathlib import Path
from urllib.parse import urlsplit

from dotenv import dotenv_values
from selenium.common.exceptions import WebDriverException
from selenium.webdriver.common.by import By
from selenium.webdriver.common.keys import Keys

from chrome_window import open_chrome
from networth_worker import Refused, Worker, dollars

ROOT = Path(__file__).resolve().parent.parent
ACCOUNT = "https://sa.www4.irs.gov/ola/"
SIGN_IN_SECONDS, SETTLE_SECONDS = 900, 4
FORM_SECONDS = 90
ENTRY = "IRS balance"
LABEL_FILE = ROOT / "data" / "irs-label.txt"
# The IRS page's link to Login.gov, and the only address the login may be typed on.
LOGIN_LINK, LOGIN_SITE = "/sso/login/LOGIN_GOV?op=signin", "https://secure.login.gov"
DETAILS_LINK = "View balance details"
AMOUNT = re.compile(r"(?<![\w$.,])[-\u2212]?\$\s?(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d{2})?(?![\d,]*\d|\.\d)")
LIKELY = re.compile(r"\b(owed?|balance|amount due|total due|payoff)\b", re.I)


def login_from(env: dict) -> dict | None:
    """The login in .env. None means you'll sign in yourself."""
    email, password = env.get("IRS_EMAIL"), env.get("IRS_PASSWORD")
    if not email and not password:
        return None
    if not (email and password):
        raise Refused("Fill in both IRS_EMAIL and IRS_PASSWORD in .env, or leave both empty to sign in yourself.")
    # Checked so that an ID.me password is never typed on Login.gov.
    provider = (env.get("IRS_PROVIDER") or "").strip().lower()
    if provider in ("id.me", "idme"):
        raise Refused("ID.me blocks browsers controlled by a script. Put your Login.gov login in .env, with IRS_PROVIDER='login.gov'.")
    if provider != "login.gov":
        raise Refused("Set IRS_PROVIDER in .env to 'login.gov'.")
    return {"email": email, "password": password}


def at(driver, site: str) -> bool:
    a, b = urlsplit(driver.current_url), urlsplit(site)
    return (a.scheme, a.netloc) == (b.scheme, b.netloc)


def field(driver, css: str):
    """The one visible field that matches, or None."""
    shown = [e for e in driver.find_elements(By.CSS_SELECTOR, css) if e.is_displayed() and e.is_enabled()]
    return shown[0] if len(shown) == 1 else None


def sign_in(driver, login: dict) -> bool:
    """Choose Login.gov and submit the email and password once. False if the form
    never showed up."""
    deadline = time.monotonic() + FORM_SECONDS
    chosen = password_sent = False
    while time.monotonic() < deadline and not password_sent:
        try:
            if at(driver, ACCOUNT) and not chosen:
                if button := field(driver, f"a[href*='{LOGIN_LINK}']"):
                    chosen = True
                    button.click()
            elif at(driver, LOGIN_SITE):
                email = field(driver, "input[type=email]")
                secret = field(driver, "input[type=password]:not([autocomplete=new-password])")
                if email and secret:
                    email.clear()
                    email.send_keys(login["email"])
                    secret.clear()
                    secret.send_keys(login["password"])
                    password_sent = True  # before submitting, so it can't be sent twice
                    secret.send_keys(Keys.ENTER)
        except WebDriverException:
            driver.window_handles  # raises if the window was closed; otherwise the page was just changing
        time.sleep(1)
    if password_sent:
        print("Login.gov login submitted. Finish the security step in the window or on your phone.")
        print("If it was rejected, fix it in the window, then correct it in .env.")
    return password_sent


def find_amounts(text: str) -> list[tuple[str, int]]:
    """Every dollar amount in the page's text, with the words beside or above it.
    Ones that sound like a balance come first. Credits (negative) are left out."""
    found, above = [], ""
    for line in (l.strip() for l in text.splitlines()):
        if not line:
            continue
        amounts = AMOUNT.findall(line)
        words = " ".join(AMOUNT.sub(" ", line).split())
        label = words if re.search(r"[A-Za-z]", words) else above
        for amount in amounts:
            if amount[0] not in "-\u2212":
                digits = re.sub(r"[^\d.]", "", amount)
                item = (label[:90] or "(no label)", round(float(digits) * 100))
                if item not in found:
                    found.append(item)
        if re.search(r"[A-Za-z]", words):
            above = words
    return sorted(found, key=lambda item: not LIKELY.search(item[0]))


def account_text(driver) -> str:
    """The text of the account page, or "" while you're still signing in.
    Reads nothing on any other site, or on the IRS sign-in page."""
    account = urlsplit(ACCOUNT)
    for handle in driver.window_handles:  # the IRS may open a new tab
        driver.switch_to.window(handle)
        here = urlsplit(driver.current_url)
        if (here.scheme, here.netloc) == (account.scheme, account.netloc) and (here.path + "/").startswith(account.path):
            return driver.find_element(By.TAG_NAME, "body").text
    return ""


def wait_for_amounts(driver, open_details: bool) -> list[tuple[str, int]]:
    """Wait for you to sign in and for the amounts to stop changing. With
    `open_details`, first follow the account home page's link to your balance."""
    deadline = time.monotonic() + SIGN_IN_SECONDS
    last, since = [], time.monotonic()
    while time.monotonic() < deadline:
        try:
            text = account_text(driver)
            links = driver.find_elements(By.LINK_TEXT, DETAILS_LINK) if text and open_details else []
            if links:
                links[0].click()
                open_details, text = False, ""
            amounts = find_amounts(text)
        except WebDriverException:
            driver.window_handles  # raises if the window was closed; otherwise the page was just changing
            amounts = []
        if amounts != last:
            last, since = amounts, time.monotonic()
        elif amounts and time.monotonic() - since > SETTLE_SECONDS:
            return amounts
        time.sleep(1)
    return []


def same_label(label: str) -> str:
    """The label with digits hidden, so a date in it doesn't matter."""
    return re.sub(r"\d+", "#", label)


def choose(driver, known: str) -> tuple[str, int] | None:
    """The total's label and amount: the one labeled `known`, or else the one you pick.
    None if you quit or no amounts ever showed up."""
    open_details = True
    while amounts := wait_for_amounts(driver, open_details):
        open_details = False  # from here on, you choose the page
        matches = [item for item in amounts if known and same_label(item[0]) == known]
        # Zero could be a page that hasn't loaded, so that one is always yours to confirm.
        if len(matches) == 1 and matches[0][1] > 0:
            return matches[0]
        print("\nAmounts on the page:")
        for number, (label, cents) in enumerate(amounts, 1):
            print(f"  {number}. {dollars(cents)}  {label}")
        print("Which is the total you owe? If it's not listed, open the page that shows it, then press Enter.")
        answer = input("Number, Enter to read the page again, or q to quit: ").strip().lower()
        if answer == "q":
            return None
        if answer.isdecimal() and 1 <= int(answer) <= len(amounts):
            return amounts[int(answer) - 1]
        if answer:
            print("That isn't one of the numbers.")
    print("No dollar amounts showed up on your IRS account page.")
    return None


def main() -> int:
    flags = sys.argv[1:]
    if unknown := set(flags) - {"--pick", "--force"}:
        print(f"Unknown option: {' '.join(sorted(unknown))}")
        return 1
    env = dotenv_values(ROOT / ".env", interpolate=False)
    url, admin = env.get("NETWORTH_URL"), env.get("NETWORTH_ADMIN_PASSWORD")
    if not (url and admin):
        print("Copy .env.example to .env and fill in NETWORTH_URL and NETWORTH_ADMIN_PASSWORD first.")
        return 1
    try:
        login = login_from(env)
        Worker(url, admin)  # first, so a wrong address or password shows up before you sign in
    except Refused as e:
        print(e)
        return 1
    known = LABEL_FILE.read_text(encoding="utf-8") if LABEL_FILE.exists() and "--pick" not in flags else ""
    try:
        driver = open_chrome()  # a throwaway profile
    except WebDriverException as e:
        print(f"Couldn't open Chrome: {e.msg}")
        return 1
    try:
        driver.set_window_size(1400, 950)
        driver.get(ACCOUNT)
        if not (login and sign_in(driver, login)):
            print(f"Sign in to the IRS in the Chrome window. You have {SIGN_IN_SECONDS // 60} minutes.")
        picked = choose(driver, known)
    except WebDriverException:
        print("Nothing saved. The window was closed or stopped responding.")
        return 1
    except (EOFError, KeyboardInterrupt):
        picked = None
    finally:
        try:
            driver.quit()
        except WebDriverException:
            pass
    if picked is None:
        print("Nothing saved.")
        return 1
    label, owed = picked
    try:
        # Sign in again: the first session may have run out while you were at the IRS.
        result = Worker(url, admin).save(ENTRY, owed, similar=r"\birs\b|\btax(es)?\b", force="--force" in flags)
    except Refused as e:
        print(f"Nothing saved. {e}")
        return 1
    LABEL_FILE.parent.mkdir(parents=True, exist_ok=True)
    LABEL_FILE.write_text(same_label(label), encoding="utf-8")
    print(f"Saved. {ENTRY}: {dollars(owed)} owed ({result}), from {label!r}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
