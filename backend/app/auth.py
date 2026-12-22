import hashlib
import hmac
import secrets
import time
from collections import defaultdict
from pathlib import Path

from fastapi import HTTPException, Request

from .config import Settings

COOKIE_NAME = "loom_session"
SESSION_TTL = 30 * 24 * 3600
MAX_FAILURES = 5
FAILURE_WINDOW = 60


def load_secret_key(settings: Settings) -> bytes:
    """SECRET_KEY if set, otherwise a random key generated once and kept in the data directory."""
    if settings.secret_key:
        return settings.secret_key.encode()
    path: Path = settings.data_dir / "secret_key"
    if not path.exists():
        path.parent.mkdir(parents=True, exist_ok=True)
        path.touch(mode=0o600)
        path.write_text(secrets.token_hex(32))
    return path.read_text().strip().encode()


def same(a: str, b: str) -> bool:
    return secrets.compare_digest(a.encode(), b.encode())


class Auth:
    def __init__(self, settings: Settings, secret_key: bytes) -> None:
        self._password = settings.owner_password
        self._api_token = settings.api_token
        # Mixing in the password means changing it signs out every existing session.
        self._session_key = hmac.new(
            secret_key, b"session:" + self._password.encode(), hashlib.sha256
        ).digest()
        self._failures: dict[str, list[float]] = defaultdict(list)

    def _sign(self, expires: str) -> str:
        return hmac.new(self._session_key, expires.encode(), hashlib.sha256).hexdigest()

    def login(self, password: str, client: str) -> str:
        """Return a session cookie value, or raise 401/429."""
        now = time.time()
        recent = [t for t in self._failures.pop(client, []) if t > now - FAILURE_WINDOW]
        if recent:
            self._failures[client] = recent
        if len(recent) >= MAX_FAILURES:
            raise HTTPException(429, "Too many attempts. Wait a minute and try again.")
        if not same(password, self._password):
            self._failures[client].append(now)
            raise HTTPException(401, "Wrong password")
        self._failures.pop(client, None)
        expires = str(int(now) + SESSION_TTL)
        return f"{expires}.{self._sign(expires)}"

    def is_owner(self, request: Request) -> bool:
        scheme, _, token = request.headers.get("authorization", "").partition(" ")
        if scheme.lower() == "bearer" and self._api_token and same(token, self._api_token):
            return True
        expires, _, signature = request.cookies.get(COOKIE_NAME, "").partition(".")
        return (
            same(signature, self._sign(expires))
            and expires.isdigit()
            and int(expires) > time.time()
        )


def require_owner(request: Request) -> None:
    if not request.app.state.auth.is_owner(request):
        raise HTTPException(401, "Sign in to continue")
