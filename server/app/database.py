from __future__ import annotations

import contextlib
import json
import sqlite3
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

DEFAULT_FINANCE_RULES: dict[str, int | float] = {
    "limit_threshold_kurus": 5000000,
    "low_tier_min_ratio": 0.20,
    "high_tier_min_ratio": 0.40,
    "contractual_monthly_rate": 0.045,
    "overdue_monthly_rate": 0.048,
    "kkdf_rate": 0.15,
    "bsmv_rate": 0.15,
}

_SCHEMA_STATEMENTS: tuple[str, ...] = (
    """
    CREATE TABLE IF NOT EXISTS cards (
        id TEXT PRIMARY KEY,
        bank_key TEXT NOT NULL,
        bank_name TEXT NOT NULL,
        card_alias TEXT NOT NULL,
        last4 TEXT,
        card_color TEXT,
        total_limit_kurus INTEGER NOT NULL DEFAULT 0,
        available_limit_kurus INTEGER NOT NULL DEFAULT 0,
        statement_day INTEGER NOT NULL,
        due_day_offset INTEGER NOT NULL DEFAULT 10,
        custom_min_ratio REAL,
        monthly_interest_rate REAL,
        is_active INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
    )
    """,
    """
    CREATE TABLE IF NOT EXISTS statements (
        id TEXT PRIMARY KEY,
        card_id TEXT NOT NULL REFERENCES cards(id) ON DELETE CASCADE,
        period_key TEXT NOT NULL,
        currency TEXT NOT NULL DEFAULT 'TRY',
        statement_date TEXT,
        due_date TEXT,
        statement_debt_kurus INTEGER NOT NULL DEFAULT 0,
        remaining_statement_debt_kurus INTEGER,
        min_payment_kurus INTEGER NOT NULL DEFAULT 0,
        remaining_min_payment_kurus INTEGER,
        unbilled_spending_kurus INTEGER NOT NULL DEFAULT 0,
        paid_amount_kurus INTEGER NOT NULL DEFAULT 0,
        status TEXT NOT NULL DEFAULT 'unpaid',
        verification_status TEXT NOT NULL DEFAULT 'verified',
        ocr_audit_json TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE(card_id, period_key, currency)
    )
    """,
    """
    CREATE TABLE IF NOT EXISTS payments (
        id TEXT PRIMARY KEY,
        statement_id TEXT REFERENCES statements(id) ON DELETE CASCADE,
        card_id TEXT NOT NULL REFERENCES cards(id) ON DELETE CASCADE,
        amount_kurus INTEGER NOT NULL,
        paid_at TEXT NOT NULL,
        note TEXT,
        created_at TEXT NOT NULL
    )
    """,
    """
    CREATE TABLE IF NOT EXISTS settings (
        key TEXT PRIMARY KEY,
        value_json TEXT NOT NULL,
        updated_at TEXT NOT NULL
    )
    """,
    """
    CREATE TABLE IF NOT EXISTS sync_mutations (
        client_mutation_id TEXT PRIMARY KEY,
        mutation_type TEXT NOT NULL,
        applied_at TEXT NOT NULL,
        result_json TEXT
    )
    """,
    "CREATE INDEX IF NOT EXISTS idx_cards_bank_active ON cards(bank_key, is_active)",
    "CREATE INDEX IF NOT EXISTS idx_statements_card_period ON statements(card_id, period_key)",
    "CREATE INDEX IF NOT EXISTS idx_statements_status_due ON statements(status, due_date)",
    "CREATE INDEX IF NOT EXISTS idx_payments_statement_id ON payments(statement_id)",
    "CREATE INDEX IF NOT EXISTS idx_payments_card_paid_at ON payments(card_id, paid_at)",
)


def _utc_now_iso() -> str:
    return datetime.now(timezone.utc).isoformat()


class Database:
    """SQLite WAL database manager for KartPilot persistence."""

    def __init__(self, db_path: Path) -> None:
        self.db_path = Path(db_path)

    def connect(self) -> sqlite3.Connection:
        """Open a SQLite connection configured with WAL mode and strict pragmas."""
        self.db_path.parent.mkdir(parents=True, exist_ok=True)
        conn = sqlite3.connect(
            self.db_path,
            timeout=5.0,
            check_same_thread=False,
        )
        conn.row_factory = sqlite3.Row
        current_mode = conn.execute("PRAGMA journal_mode;").fetchone()[0]
        if str(current_mode).lower() != "wal":
            conn.execute("PRAGMA journal_mode=WAL;")
        conn.execute("PRAGMA synchronous=NORMAL;")
        conn.execute("PRAGMA foreign_keys=ON;")
        conn.execute("PRAGMA busy_timeout=5000;")
        return conn

    def init_schema(self) -> None:
        """Create tables/indexes if absent and seed default finance_rules once."""
        with contextlib.closing(self.connect()) as conn, conn:
            for statement in _SCHEMA_STATEMENTS:
                conn.execute(statement)

            conn.execute(
                """
                INSERT OR IGNORE INTO settings (key, value_json, updated_at)
                VALUES (?, ?, ?)
                """,
                (
                    "finance_rules",
                    json.dumps(DEFAULT_FINANCE_RULES, ensure_ascii=False),
                    _utc_now_iso(),
                ),
            )

    def get_setting(self, key: str, default: Any = None) -> Any:
        """Retrieve a JSON-decoded setting value, or `default` when absent."""
        with contextlib.closing(self.connect()) as conn:
            row = conn.execute(
                "SELECT value_json FROM settings WHERE key = ?",
                (key,),
            ).fetchone()
        if row is None:
            return default
        return json.loads(row["value_json"])

    def set_setting(self, key: str, value: Any) -> None:
        """Persist a JSON-serializable setting value by key."""
        serialized = json.dumps(value, ensure_ascii=False)
        now = _utc_now_iso()
        with contextlib.closing(self.connect()) as conn, conn:
            conn.execute(
                """
                INSERT INTO settings (key, value_json, updated_at)
                VALUES (?, ?, ?)
                ON CONFLICT(key) DO UPDATE SET
                    value_json = excluded.value_json,
                    updated_at = excluded.updated_at
                """,
                (key, serialized, now),
            )
