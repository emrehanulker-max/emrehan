from __future__ import annotations

import hashlib
import secrets
from collections.abc import Callable

from fastapi import Header, HTTPException, status

from app.config import Settings

_PBKDF2_PREFIX = "pbkdf2_sha256"
_PBKDF2_ITERATIONS = 200_000


def _constant_time_equals(provided: str | None, expected: str | None) -> bool:
    """Compare two secrets in constant time, safely handling Unicode input."""
    if not provided or not expected:
        return False
    return secrets.compare_digest(provided.encode("utf-8"), expected.encode("utf-8"))


def _extract_bearer_token(authorization: str | None) -> str | None:
    if not authorization:
        return None
    parts = authorization.strip().split(None, 1)
    if len(parts) != 2 or parts[0].lower() != "bearer":
        return None
    token = parts[1].strip()
    return token or None


def verify_ws_token(token: str | None, settings: Settings) -> bool:
    """Validate a WebSocket or SSE query token against `settings.app_token`."""
    return _constant_time_equals(token, settings.app_token)


def require_app_auth(
    settings: Settings,
    x_auth_token: str | None = None,
    authorization: str | None = None,
) -> str:
    """Validate `X-Auth-Token` or `Authorization: Bearer` for app routes."""
    if x_auth_token is not None and x_auth_token.strip():
        candidate: str | None = x_auth_token.strip()
    else:
        candidate = _extract_bearer_token(authorization)

    if not _constant_time_equals(candidate, settings.app_token):
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Invalid or missing authentication token",
            headers={"WWW-Authenticate": "Bearer"},
        )
    assert candidate is not None
    return candidate


def require_publish_auth(
    settings: Settings,
    x_publish_secret: str | None = None,
) -> str:
    """Validate `X-Publish-Secret` for live-update publishing endpoints."""
    secret = x_publish_secret.strip() if x_publish_secret else None
    if not _constant_time_equals(secret, settings.publish_secret):
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Invalid or missing publish secret",
        )
    assert secret is not None
    return secret


def make_app_auth_dependency(settings: Settings) -> Callable[..., str]:
    """Create a FastAPI dependency enforcing app token authentication."""

    def _app_auth_dependency(
        x_auth_token: str | None = Header(default=None, alias="X-Auth-Token"),
        authorization: str | None = Header(default=None, alias="Authorization"),
    ) -> str:
        return require_app_auth(
            settings=settings,
            x_auth_token=x_auth_token,
            authorization=authorization,
        )

    return _app_auth_dependency


def make_publish_auth_dependency(settings: Settings) -> Callable[..., str]:
    """Create a FastAPI dependency enforcing publisher secret authentication."""

    def _publish_auth_dependency(
        x_publish_secret: str | None = Header(default=None, alias="X-Publish-Secret"),
    ) -> str:
        return require_publish_auth(
            settings=settings,
            x_publish_secret=x_publish_secret,
        )

    return _publish_auth_dependency


def hash_pin(pin: str) -> str:
    """Derive a salted PBKDF2-HMAC-SHA256 hash string for a personal PIN."""
    if not pin:
        raise ValueError("PIN must not be empty")
    salt = secrets.token_bytes(16)
    digest = hashlib.pbkdf2_hmac(
        "sha256",
        pin.encode("utf-8"),
        salt,
        _PBKDF2_ITERATIONS,
    )
    return f"{_PBKDF2_PREFIX}${_PBKDF2_ITERATIONS}${salt.hex()}${digest.hex()}"


def verify_pin(pin: str, pin_hash: str | None) -> bool:
    """Verify a plaintext PIN against a stored PBKDF2 hash in constant time."""
    if not pin or not pin_hash:
        return False
    parts = pin_hash.split("$")
    if len(parts) != 4 or parts[0] != _PBKDF2_PREFIX:
        return False
    try:
        iterations = int(parts[1])
        salt = bytes.fromhex(parts[2])
        expected_digest = bytes.fromhex(parts[3])
    except ValueError:
        return False
    if iterations <= 0:
        return False
    actual_digest = hashlib.pbkdf2_hmac(
        "sha256",
        pin.encode("utf-8"),
        salt,
        iterations,
    )
    return secrets.compare_digest(actual_digest, expected_digest)
