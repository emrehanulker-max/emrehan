from __future__ import annotations

import json
import os
import secrets
from dataclasses import dataclass
from pathlib import Path
from typing import Any

DEFAULT_HOST = "0.0.0.0"
DEFAULT_PORT = 8420
_SECRETS_FILENAME = "secrets.json"


@dataclass
class Settings:
    """Runtime configuration for the KartPilot FastAPI server."""

    host: str = DEFAULT_HOST
    port: int = DEFAULT_PORT
    data_dir: Path = Path("data")
    db_path: Path = Path("data/kartpilot.db")
    updates_dir: Path = Path("data/updates")
    app_token: str = ""
    publish_secret: str = ""
    pin_hash: str | None = None


def _parse_port(raw_port: str | None) -> int:
    if raw_port is None or not raw_port.strip():
        return DEFAULT_PORT
    try:
        port = int(raw_port.strip())
    except ValueError as exc:
        raise ValueError(f"Invalid KARTPILOT_PORT value: {raw_port!r}") from exc
    if not (1 <= port <= 65535):
        raise ValueError(f"KARTPILOT_PORT must be between 1 and 65535, got {port}")
    return port


def _load_secrets_file(secrets_path: Path) -> dict[str, Any]:
    if not secrets_path.exists():
        return {}
    raw_text = secrets_path.read_text(encoding="utf-8")
    if not raw_text.strip():
        return {}
    try:
        data = json.loads(raw_text)
    except json.JSONDecodeError as exc:
        raise ValueError(f"Corrupted secrets file at {secrets_path}") from exc
    if not isinstance(data, dict):
        raise ValueError(f"Secrets file at {secrets_path} must contain a JSON object")
    return data


def _save_secrets_file(secrets_path: Path, payload: dict[str, Any]) -> None:
    tmp_path = secrets_path.with_name(f".{secrets_path.name}.{os.getpid()}.tmp")
    serialized = json.dumps(payload, indent=2, ensure_ascii=False) + "\n"
    tmp_path.write_text(serialized, encoding="utf-8")
    if os.name == "posix":
        os.chmod(tmp_path, 0o600)
    os.replace(tmp_path, secrets_path)
    if os.name == "posix":
        os.chmod(secrets_path, 0o600)


def _resolve_secret(
    key: str,
    env_var: str,
    stored: dict[str, Any],
) -> tuple[str, bool]:
    """Return secret value and whether `stored` was mutated with a generated value."""
    env_value = os.environ.get(env_var, "").strip()
    stored_value = stored.get(key)
    if isinstance(stored_value, str) and stored_value.strip():
        return (env_value or stored_value.strip()), False

    if env_value:
        return env_value, False

    generated = secrets.token_urlsafe(32)
    stored[key] = generated
    return generated, True


def load_settings(data_dir: Path | None = None) -> Settings:
    """Load runtime configuration, auto-bootstrapping persistent secrets on first run."""
    if data_dir is not None:
        resolved_data_dir = Path(data_dir).expanduser().resolve()
    else:
        env_data_dir = os.environ.get("KARTPILOT_DATA_DIR", "").strip()
        if env_data_dir:
            resolved_data_dir = Path(env_data_dir).expanduser().resolve()
        else:
            resolved_data_dir = (Path(__file__).resolve().parent.parent / "data").resolve()

    resolved_data_dir.mkdir(parents=True, exist_ok=True)
    updates_dir = resolved_data_dir / "updates"
    updates_dir.mkdir(parents=True, exist_ok=True)
    db_path = resolved_data_dir / "kartpilot.db"

    host = os.environ.get("KARTPILOT_HOST", "").strip() or DEFAULT_HOST
    port = _parse_port(os.environ.get("KARTPILOT_PORT"))

    secrets_path = resolved_data_dir / _SECRETS_FILENAME
    stored_secrets = _load_secrets_file(secrets_path)

    app_token, mutated_app = _resolve_secret(
        "app_token", "KARTPILOT_APP_TOKEN", stored_secrets
    )
    publish_secret, mutated_pub = _resolve_secret(
        "publish_secret", "KARTPILOT_PUBLISH_SECRET", stored_secrets
    )

    if mutated_app or mutated_pub:
        _save_secrets_file(secrets_path, stored_secrets)

    env_pin_hash = os.environ.get("KARTPILOT_PIN_HASH", "").strip() or None
    stored_pin_raw = stored_secrets.get("pin_hash")
    stored_pin_hash = (
        stored_pin_raw.strip()
        if isinstance(stored_pin_raw, str) and stored_pin_raw.strip()
        else None
    )
    pin_hash = env_pin_hash or stored_pin_hash

    return Settings(
        host=host,
        port=port,
        data_dir=resolved_data_dir,
        db_path=db_path,
        updates_dir=updates_dir,
        app_token=app_token,
        publish_secret=publish_secret,
        pin_hash=pin_hash,
    )
