"""Command-line helpers. Run from the project folder:

    uv run python -m app.cli genkey            print a new NETWORTH_SECRET_KEY
    uv run python -m app.cli set-password      set or change the login password
    uv run python -m app.cli setup-totp        turn on authenticator-app codes
    uv run python -m app.cli disable-totp      turn them off (e.g. lost phone)
    uv run python -m app.cli logout-all        sign out every browser
"""

import getpass
import sys

from app import auth
from app.crypto import generate_key


def _session():
    from app.db import SessionLocal, init_db

    init_db()
    return SessionLocal()


def set_password() -> int:
    pw = getpass.getpass(f"New password (min {auth.MIN_PASSWORD_LENGTH} chars): ")
    if pw != getpass.getpass("Repeat: "):
        print("Passwords didn't match.")
        return 1
    with _session() as s:
        try:
            auth.set_password(s, pw)
        except ValueError as e:
            print(e)
            return 1
    print("Password set. All existing sessions were signed out.")
    return 0


def setup_totp() -> int:
    import qrcode

    secret = auth.new_totp_secret()
    uri = auth.totp_uri(secret)
    qr = qrcode.QRCode(border=1)
    qr.add_data(uri)
    print("Scan this with your authenticator app (Google Authenticator, Aegis, 1Password, ...):\n")
    qr.print_ascii(invert=True)
    print(f"\nOr enter this key manually: {secret}\n")
    code = input("Then type the 6-digit code it shows: ")
    with _session() as s:
        try:
            auth.enable_totp(s, secret, code)
        except Exception as e:  # wrong code or missing NETWORTH_SECRET_KEY
            print(e)
            return 1
    print("Authenticator codes are now required to sign in.")
    return 0


def disable_totp() -> int:
    with _session() as s:
        auth.disable_totp(s)
    print("Authenticator codes turned off. Run setup-totp to turn them back on.")
    return 0


def logout_all() -> int:
    with _session() as s:
        n = auth.revoke_all_sessions(s)
    print(f"Signed out {n} session(s).")
    return 0


COMMANDS = {
    "genkey": lambda: print(generate_key()) or 0,
    "set-password": set_password,
    "setup-totp": setup_totp,
    "disable-totp": disable_totp,
    "logout-all": logout_all,
}


def main(argv: list[str]) -> int:
    if argv[:1] and argv[0] in COMMANDS:
        return COMMANDS[argv[0]]()
    print(__doc__)
    return 1


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
