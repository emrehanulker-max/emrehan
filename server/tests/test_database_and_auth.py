from __future__ import annotations

import contextlib
import sqlite3

import pytest
from fastapi import Depends, FastAPI, HTTPException
from fastapi.testclient import TestClient

from app.auth import (
    hash_pin,
    make_app_auth_dependency,
    make_publish_auth_dependency,
    require_app_auth,
    require_publish_auth,
    verify_pin,
    verify_ws_token,
)
from app.config import Settings, load_settings
from app.database import Database


def test_sqlite_wal_and_schema_initialized(tmp_path):
    db = Database(tmp_path / "kartpilot.db")
    db.init_schema()

    with contextlib.closing(db.connect()) as conn, conn:
        mode = conn.execute("PRAGMA journal_mode;").fetchone()[0]
        assert str(mode).lower() == "wal"

        assert conn.execute("PRAGMA foreign_keys;").fetchone()[0] == 1
        assert conn.execute("PRAGMA synchronous;").fetchone()[0] == 1
        assert conn.execute("PRAGMA busy_timeout;").fetchone()[0] == 5000

        tables = {
            r[0]
            for r in conn.execute(
                "SELECT name FROM sqlite_master WHERE type='table'"
            ).fetchall()
        }
        assert {"cards", "statements", "payments", "settings", "sync_mutations"}.issubset(
            tables
        )

        stmt_cols = {
            r[1] for r in conn.execute("PRAGMA table_info(statements)").fetchall()
        }
        assert {
            "currency",
            "statement_debt_kurus",
            "remaining_statement_debt_kurus",
            "min_payment_kurus",
            "remaining_min_payment_kurus",
            "unbilled_spending_kurus",
            "paid_amount_kurus",
        }.issubset(stmt_cols)

        row = conn.execute(
            "SELECT key, value_json FROM settings WHERE key = 'finance_rules'"
        ).fetchone()
        assert isinstance(row, sqlite3.Row)
        assert row["key"] == "finance_rules"

        # Verify default currency='TRY', UNIQUE(card_id, period_key, currency), and ON DELETE CASCADE
        now = "2026-12-11T17:00:00+00:00"
        conn.execute(
            """
            INSERT INTO cards (
                id, bank_key, bank_name, card_alias, statement_day, created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?)
            """,
            ("card-1", "ziraat", "Ziraat Bankası", "Bankkart", 5, now, now),
        )
        conn.execute(
            """
            INSERT INTO statements (
                id, card_id, period_key, statement_debt_kurus, min_payment_kurus, created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?)
            """,
            ("stmt-1", "card-1", "2026-12", 1245075, 498030, now, now),
        )
        stmt_row = conn.execute(
            "SELECT currency FROM statements WHERE id = ?", ("stmt-1",)
        ).fetchone()
        assert stmt_row["currency"] == "TRY"

        with pytest.raises(sqlite3.IntegrityError):
            conn.execute(
                """
                INSERT INTO statements (
                    id, card_id, period_key, currency, created_at, updated_at
                ) VALUES (?, ?, ?, ?, ?, ?)
                """,
                ("stmt-dup", "card-1", "2026-12", "TRY", now, now),
            )

        conn.execute("DELETE FROM cards WHERE id = ?", ("card-1",))
        remaining = conn.execute(
            "SELECT COUNT(*) FROM statements WHERE card_id = ?", ("card-1",)
        ).fetchone()[0]
        assert remaining == 0

    rules = db.get_setting("finance_rules")
    assert rules == {
        "limit_threshold_kurus": 5000000,
        "low_tier_min_ratio": 0.20,
        "high_tier_min_ratio": 0.40,
        "contractual_monthly_rate": 0.045,
        "overdue_monthly_rate": 0.048,
        "kkdf_rate": 0.15,
        "bsmv_rate": 0.15,
    }


def test_settings_roundtrip_and_init_schema_preserves_custom_rules(tmp_path):
    db = Database(tmp_path / "kartpilot.db")
    db.init_schema()

    assert db.get_setting("nonexistent_key", {"ok": False}) == {"ok": False}

    custom_rules = {
        "limit_threshold_kurus": 6000000,
        "low_tier_min_ratio": 0.25,
        "high_tier_min_ratio": 0.45,
        "contractual_monthly_rate": 0.05,
        "overdue_monthly_rate": 0.053,
        "kkdf_rate": 0.15,
        "bsmv_rate": 0.15,
    }
    db.set_setting("finance_rules", custom_rules)
    db.init_schema()

    assert db.get_setting("finance_rules") == custom_rules


def test_bootstrap_tokens_persisted_and_constant_time_verified(tmp_path, monkeypatch):
    for key in (
        "KARTPILOT_DATA_DIR",
        "KARTPILOT_HOST",
        "KARTPILOT_PORT",
        "KARTPILOT_APP_TOKEN",
        "KARTPILOT_PUBLISH_SECRET",
        "KARTPILOT_PIN_HASH",
    ):
        monkeypatch.delenv(key, raising=False)

    s1 = load_settings(data_dir=tmp_path)
    s2 = load_settings(data_dir=tmp_path)

    assert isinstance(s1, Settings)
    assert s1.host == "0.0.0.0"
    assert s1.port == 8420
    assert s1.data_dir == tmp_path.resolve()
    assert s1.db_path == tmp_path.resolve() / "kartpilot.db"
    assert s1.updates_dir == tmp_path.resolve() / "updates"
    assert s1.pin_hash is None
    assert (tmp_path / "secrets.json").is_file()

    assert len(s1.app_token) >= 32
    assert len(s1.publish_secret) >= 32
    assert s1.app_token != s1.publish_secret
    assert s1.app_token == s2.app_token
    assert s1.publish_secret == s2.publish_secret

    assert verify_ws_token(s1.app_token, s1) is True
    assert verify_ws_token("wrong", s1) is False
    assert verify_ws_token("", s1) is False
    assert verify_ws_token(None, s1) is False
    assert verify_ws_token("geçersiz-şifre", s1) is False


def test_env_overrides_settings(tmp_path, monkeypatch):
    env_dir = tmp_path / "custom_data"
    monkeypatch.setenv("KARTPILOT_DATA_DIR", str(env_dir))
    monkeypatch.setenv("KARTPILOT_HOST", "127.0.0.1")
    monkeypatch.setenv("KARTPILOT_PORT", "9001")
    monkeypatch.setenv("KARTPILOT_APP_TOKEN", "env-app-token-" + ("a" * 32))
    monkeypatch.setenv("KARTPILOT_PUBLISH_SECRET", "env-pub-secret-" + ("b" * 32))
    monkeypatch.setenv("KARTPILOT_PIN_HASH", "pbkdf2_sha256$salt$digest")

    settings = load_settings()

    assert settings.data_dir == env_dir.resolve()
    assert settings.host == "127.0.0.1"
    assert settings.port == 9001
    assert settings.app_token == "env-app-token-" + ("a" * 32)
    assert settings.publish_secret == "env-pub-secret-" + ("b" * 32)
    assert settings.pin_hash == "pbkdf2_sha256$salt$digest"


def test_fastapi_auth_dependencies_enforce_tokens(tmp_path, monkeypatch):
    for key in (
        "KARTPILOT_DATA_DIR",
        "KARTPILOT_HOST",
        "KARTPILOT_PORT",
        "KARTPILOT_APP_TOKEN",
        "KARTPILOT_PUBLISH_SECRET",
        "KARTPILOT_PIN_HASH",
    ):
        monkeypatch.delenv(key, raising=False)

    settings = load_settings(data_dir=tmp_path)

    app = FastAPI()
    app_auth = make_app_auth_dependency(settings)
    publish_auth = make_publish_auth_dependency(settings)

    @app.get("/app-only", dependencies=[Depends(app_auth)])
    def app_only():
        return {"ok": True}

    @app.post("/publish-only", dependencies=[Depends(publish_auth)])
    def publish_only():
        return {"published": True}

    with TestClient(app) as client:
        assert client.get("/app-only").status_code == 401
        assert client.get("/app-only", headers={"X-Auth-Token": "wrong"}).status_code == 401
        assert (
            client.get("/app-only", headers={"Authorization": "Basic dXNlcjpwYXNz"}).status_code
            == 401
        )
        assert (
            client.get("/app-only", headers={"Authorization": "Bearer wrong"}).status_code
            == 401
        )
        assert (
            client.get(
                "/app-only",
                headers={
                    "X-Auth-Token": "wrong",
                    "Authorization": f"Bearer {settings.app_token}",
                },
            ).status_code
            == 401
        )

        r_header = client.get(
            "/app-only", headers={"X-Auth-Token": settings.app_token}
        )
        assert r_header.status_code == 200
        assert r_header.json() == {"ok": True}

        r_bearer = client.get(
            "/app-only", headers={"Authorization": f"Bearer {settings.app_token}"}
        )
        assert r_bearer.status_code == 200

        r_bearer_lower = client.get(
            "/app-only", headers={"Authorization": f"bearer {settings.app_token}"}
        )
        assert r_bearer_lower.status_code == 200

        assert client.post("/publish-only").status_code == 401
        assert (
            client.post("/publish-only", headers={"X-Publish-Secret": "wrong"}).status_code
            == 401
        )
        assert (
            client.post(
                "/publish-only", headers={"X-Publish-Secret": settings.app_token}
            ).status_code
            == 401
        )
        r_pub = client.post(
            "/publish-only", headers={"X-Publish-Secret": settings.publish_secret}
        )
        assert r_pub.status_code == 200
        assert r_pub.json() == {"published": True}

    assert require_app_auth(settings, x_auth_token=settings.app_token) == settings.app_token
    with pytest.raises(HTTPException) as app_exc:
        require_app_auth(settings, authorization="Bearer invalid")
    assert app_exc.value.status_code == 401

    assert (
        require_publish_auth(settings, x_publish_secret=settings.publish_secret)
        == settings.publish_secret
    )
    with pytest.raises(HTTPException) as pub_exc:
        require_publish_auth(settings, x_publish_secret="invalid")
    assert pub_exc.value.status_code == 401


def test_pin_hashing_and_verification():
    hashed = hash_pin("4829")
    assert "4829" not in hashed
    assert verify_pin("4829", hashed) is True
    assert verify_pin("0000", hashed) is False
    assert verify_pin("4829", None) is False
    assert verify_pin("", hashed) is False
