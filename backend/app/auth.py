"""Admin sign-in.

- Passwords: scrypt (Python standard library), salted, stored as one string.
- Sessions: a random token in an HttpOnly cookie; the database keeps only its
  SHA-256, so a leaked database can't be used to sign in.
- CSRF: every change (POST/PUT/PATCH/DELETE) must send the session's
  X-CSRF-Token header, which the admin app gets from /api/auth/me.
- Brute force: repeated failed sign-ins from one address or for one email are
  refused for a while.
"""
import base64
import hashlib
import hmac
import logging
import secrets
from datetime import UTC, datetime, timedelta
from urllib.parse import urlsplit

from fastapi import Depends, HTTPException, Request, Response
from sqlalchemy import delete, func, select
from sqlalchemy.orm import Session

from .config import settings
from .db import get_db
from .models import AdminSession, LoginAttempt, User

log = logging.getLogger("lordknows.auth")

COOKIE = "lk_session"
SECURE_COOKIE = "__Host-lk_session"  # used over HTTPS
SAFE_METHODS = {"GET", "HEAD", "OPTIONS"}
MIN_PASSWORD = 10

# ---------------------------------------------------------------- passwords
_N, _R, _P = 2**15, 8, 1


def hash_password(password: str) -> str:
    salt = secrets.token_bytes(16)
    dk = hashlib.scrypt(password.encode(), salt=salt, n=_N, r=_R, p=_P, maxmem=64 * 1024 * 1024, dklen=32)
    b64 = lambda b: base64.b64encode(b).decode()  # noqa: E731
    return f"scrypt${_N}${_R}${_P}${b64(salt)}${b64(dk)}"


def verify_password(password: str, stored: str) -> bool:
    try:
        algo, n, r, p, salt, dk = stored.split("$")
        assert algo == "scrypt"
        expected = base64.b64decode(dk)
        got = hashlib.scrypt(password.encode(), salt=base64.b64decode(salt), n=int(n), r=int(r), p=int(p),
                             maxmem=64 * 1024 * 1024, dklen=len(expected))
    except Exception:  # malformed hash: never matches
        return False
    return hmac.compare_digest(got, expected)


_DUMMY_HASH = hash_password(secrets.token_hex(8))  # equalises timing for unknown emails


# Passwords people pick first; long enough to pass the length rule but guessed early.
COMMON_PASSWORDS = {
    "password123", "password1234", "1234567890", "12345678910", "qwertyuiop", "qwerty12345", "iloveyou123",
    "admin12345", "administrator", "letmein123", "welcome123", "changeme123", "passw0rd123", "lordknows123",
    "lordknows1234", "lordknows2023", "lordknows2024", "lordknows2025", "lordknows2026", "0000000000",
    "1111111111", "abcdefghij", "abc1234567", "football123", "princess123", "sunshine123", "monkey12345",
    "dragon12345", "baseball123", "trustno1234", "superman123", "jesuslovesme", "godisgood123", "blessed1234",
}


def password_problem(password: str, email: str = "") -> str | None:
    """Why a new password isn't acceptable, or None if it's fine."""
    if len(password) < MIN_PASSWORD:
        return f"Use at least {MIN_PASSWORD} characters for the password."
    if len(password) > 200:
        return "That password is too long."
    low = password.lower()
    if low in COMMON_PASSWORDS or len(set(low)) <= 2:
        return "That password is too easy to guess. Try a few unrelated words together."
    name = email.split("@")[0].lower()
    if email and (low == email.lower() or (len(name) >= 4 and name in low)):
        return "Don't use your email address in the password."
    return None


def check_new_password(password: str, email: str = "") -> None:
    if problem := password_problem(password, email):
        raise HTTPException(422, problem)


# ---------------------------------------------------------------- failed sign-ins
# Limits live in the database: shared by every server process, kept across restarts.
WINDOW = timedelta(minutes=15)
MAX_FAILS_PER_IP = 10      # one address guessing at any accounts
MAX_FAILS_PER_EMAIL = 20   # many addresses guessing one account (kept higher so a stranger can't easily lock you out)


def check_throttle(db: Session, ip: str, email: str) -> None:
    since = now() - WINDOW
    count = lambda k: db.scalar(select(func.count()).where(LoginAttempt.key == k, LoginAttempt.at > since))  # noqa: E731
    if count(f"ip:{ip}") >= MAX_FAILS_PER_IP or count(f"email:{email}") >= MAX_FAILS_PER_EMAIL:
        log.warning("sign-in refused (too many attempts) email=%s ip=%s", email, ip)
        raise HTTPException(429, "Too many sign-in attempts. Wait 15 minutes and try again.")


def record_failure(db: Session, ip: str, email: str) -> None:
    db.add_all([LoginAttempt(key=f"ip:{ip}"), LoginAttempt(key=f"email:{email}")])
    db.execute(delete(LoginAttempt).where(LoginAttempt.at < now() - WINDOW))  # tidy
    db.commit()
    log.warning("sign-in failed email=%s ip=%s", email, ip)


def clear_failures(db: Session, ip: str, email: str) -> None:
    db.execute(delete(LoginAttempt).where(LoginAttempt.key.in_([f"ip:{ip}", f"email:{email}"])))


# ---------------------------------------------------------------- where requests come from
def check_origin(request: Request) -> None:
    """Refuse state-changing requests sent by another website (a second wall behind the CSRF token)."""
    origin = request.headers.get("origin")
    if origin and origin != "null":
        if urlsplit(origin).netloc.lower() != (request.headers.get("host") or "").lower():
            raise HTTPException(403, "This request came from another website and was refused.")
    elif origin == "null":
        raise HTTPException(403, "This request came from another website and was refused.")


# ---------------------------------------------------------------- sessions
IDLE_LIMIT = timedelta(days=3)  # signed out after this long without using the admin


def _hash_token(token: str) -> str:
    return hashlib.sha256(token.encode()).hexdigest()


def now() -> datetime:
    return datetime.now(UTC)


def cookie_name(request: Request) -> str:
    # Over HTTPS the "__Host-" prefix makes browsers insist the cookie is Secure,
    # path=/ and tied to this exact host, so sibling sub-domains can't plant one.
    return SECURE_COOKIE if request.url.scheme == "https" else COOKIE


def start_session(db: Session, user: User, request: Request, response: Response) -> AdminSession:
    token = secrets.token_urlsafe(32)
    s = AdminSession(token_hash=_hash_token(token), csrf=secrets.token_urlsafe(24), user=user,
                     user_agent=(request.headers.get("user-agent") or "")[:300],
                     expires_at=now() + timedelta(days=settings.session_days))
    db.add(s)
    db.execute(delete(AdminSession).where(
        (AdminSession.expires_at < now()) | (AdminSession.last_seen_at < now() - IDLE_LIMIT)))  # tidy old ones
    response.set_cookie(cookie_name(request), token, max_age=settings.session_days * 86400, httponly=True,
                        secure=request.url.scheme == "https", samesite="lax", path="/")
    return s


def _token(request: Request) -> str | None:
    return request.cookies.get(SECURE_COOKIE) or request.cookies.get(COOKIE)


def end_session(db: Session, request: Request, response: Response) -> None:
    if token := _token(request):
        db.execute(delete(AdminSession).where(AdminSession.token_hash == _hash_token(token)))
    for name in (COOKIE, SECURE_COOKIE):
        response.delete_cookie(name, path="/", secure=name == SECURE_COOKIE, httponly=True, samesite="lax")


def current_session(db: Session, request: Request) -> AdminSession | None:
    token = _token(request)
    if not token or len(token) > 100:
        return None
    s = db.scalar(select(AdminSession).where(AdminSession.token_hash == _hash_token(token)))
    if s is None or s.expires_at < now() or now() - s.last_seen_at > IDLE_LIMIT or not s.user.is_active:
        return None
    return s


def require_session(request: Request, db: Session = Depends(get_db)) -> AdminSession:
    s = current_session(db, request)
    if s is None:
        raise HTTPException(401, "Please sign in.")
    if request.method not in SAFE_METHODS:
        check_origin(request)
        sent = request.headers.get("x-csrf-token", "")
        if not hmac.compare_digest(sent.encode(), s.csrf.encode()):
            raise HTTPException(403, "Your session token is missing or out of date. Reload the page.")
    if now() - s.last_seen_at > timedelta(minutes=5):
        s.last_seen_at = now()
        db.commit()
    return s


def require_admin(s: AdminSession = Depends(require_session)) -> User:
    return s.user
