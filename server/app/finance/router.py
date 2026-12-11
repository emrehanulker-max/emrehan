from __future__ import annotations

import contextlib
import json
import sqlite3
import uuid
from collections.abc import Iterator
from dataclasses import asdict
from datetime import date, datetime, timezone
from typing import Any, Literal

from fastapi import APIRouter, Depends, HTTPException, Query, status
from pydantic import BaseModel, ConfigDict, Field, ValidationError, field_validator

from app.auth import make_app_auth_dependency
from app.config import Settings
from app.database import DEFAULT_FINANCE_RULES, Database
from app.finance.calculator import (
    calculate_bddk_minimum_kurus,
    recommend_best_card_today,
    simulate_monthly_interest_kurus,
)
from app.finance.planner import StrategyType, generate_payment_plan
from app.ocr.bank_profiles import BANK_PROFILES

_VALID_BANK_KEYS: frozenset[str] = frozenset(BANK_PROFILES.keys())
ReconcileMode = Literal["replace", "preserve_payments", "sync_remaining"]
MutationType = Literal["upsert_card", "upsert_statement", "record_payment"]


def _utc_now_iso() -> str:
    return datetime.now(timezone.utc).isoformat()


def _validate_iso_date(value: str | None, field_name: str) -> str | None:
    if value is None:
        return None
    cleaned = value.strip()
    if not cleaned:
        return None
    try:
        date.fromisoformat(cleaned)
    except ValueError as exc:
        raise ValueError(f"{field_name} must be YYYY-MM-DD, got {value!r}") from exc
    return cleaned


def _normalize_bank_key(value: str) -> str:
    cleaned = value.strip().lower()
    if cleaned not in _VALID_BANK_KEYS:
        raise ValueError(
            f"Unsupported bank_key {value!r}; allowed: {sorted(_VALID_BANK_KEYS)}"
        )
    return cleaned


class CardCreateRequest(BaseModel):
    model_config = ConfigDict(extra="ignore")

    id: str | None = None
    bank_key: str
    bank_name: str | None = None
    card_alias: str
    last4: str | None = None
    card_color: str | None = None
    total_limit_kurus: int = Field(default=0, ge=0)
    available_limit_kurus: int = Field(default=0, ge=0)
    statement_day: int = Field(ge=1, le=31)
    due_day_offset: int = Field(default=10, ge=0, le=31)
    custom_min_ratio: float | None = Field(default=None, ge=0.0, le=1.0)
    monthly_interest_rate: float | None = Field(default=None, ge=0.0, le=1.0)
    is_active: bool = True

    @field_validator("bank_key")
    @classmethod
    def _check_bank_key(cls, v: str) -> str:
        return _normalize_bank_key(v)

    @field_validator("card_alias")
    @classmethod
    def _check_alias(cls, v: str) -> str:
        cleaned = v.strip()
        if not cleaned:
            raise ValueError("card_alias must not be empty")
        return cleaned

    @field_validator("last4")
    @classmethod
    def _check_last4(cls, v: str | None) -> str | None:
        if v is None:
            return None
        cleaned = v.strip()
        if not cleaned:
            return None
        if len(cleaned) > 4:
            raise ValueError("last4 must be at most 4 characters")
        return cleaned


_NON_NULLABLE_CARD_PATCH_FIELDS: frozenset[str] = frozenset(
    {
        "bank_key",
        "bank_name",
        "card_alias",
        "total_limit_kurus",
        "available_limit_kurus",
        "statement_day",
        "due_day_offset",
        "is_active",
    }
)


class CardPatchRequest(BaseModel):
    model_config = ConfigDict(extra="ignore")

    bank_key: str | None = None
    bank_name: str | None = None
    card_alias: str | None = None
    last4: str | None = None
    card_color: str | None = None
    total_limit_kurus: int | None = Field(default=None, ge=0)
    available_limit_kurus: int | None = Field(default=None, ge=0)
    statement_day: int | None = Field(default=None, ge=1, le=31)
    due_day_offset: int | None = Field(default=None, ge=0, le=31)
    custom_min_ratio: float | None = Field(default=None, ge=0.0, le=1.0)
    monthly_interest_rate: float | None = Field(default=None, ge=0.0, le=1.0)
    is_active: bool | None = None

    @field_validator("bank_key")
    @classmethod
    def _check_bank_key(cls, v: str | None) -> str | None:
        return _normalize_bank_key(v) if v is not None else None

    @field_validator("bank_name")
    @classmethod
    def _check_bank_name(cls, v: str | None) -> str | None:
        if v is None:
            return None
        cleaned = v.strip()
        if not cleaned:
            raise ValueError("bank_name must not be empty")
        return cleaned

    @field_validator("card_alias")
    @classmethod
    def _check_alias(cls, v: str | None) -> str | None:
        if v is None:
            return None
        cleaned = v.strip()
        if not cleaned:
            raise ValueError("card_alias must not be empty")
        return cleaned

    @field_validator("last4")
    @classmethod
    def _check_last4(cls, v: str | None) -> str | None:
        if v is None:
            return None
        cleaned = v.strip()
        if not cleaned:
            return None
        if len(cleaned) > 4:
            raise ValueError("last4 must be at most 4 characters")
        return cleaned


class StatementUpsertRequest(BaseModel):
    model_config = ConfigDict(extra="ignore")

    id: str | None = None
    card_id: str
    period_key: str | None = None
    currency: str = "TRY"
    statement_date: str | None = None
    due_date: str | None = None
    statement_debt_kurus: int | None = Field(default=None, ge=0)
    remaining_statement_debt_kurus: int | None = Field(default=None, ge=0)
    min_payment_kurus: int | None = Field(default=None, ge=0)
    remaining_min_payment_kurus: int | None = Field(default=None, ge=0)
    unbilled_spending_kurus: int | None = Field(default=None, ge=0)
    paid_amount_kurus: int | None = Field(default=None, ge=0)
    verification_status: str = "verified"
    ocr_audit_json: str | dict[str, Any] | None = None
    reconcile_mode: ReconcileMode = "preserve_payments"

    @field_validator("card_id")
    @classmethod
    def _check_card_id(cls, v: str) -> str:
        cleaned = v.strip()
        if not cleaned:
            raise ValueError("card_id must not be empty")
        return cleaned

    @field_validator("currency")
    @classmethod
    def _check_currency(cls, v: str) -> str:
        cleaned = v.strip().upper()
        if not cleaned:
            raise ValueError("currency must not be empty")
        return cleaned

    @field_validator("statement_date")
    @classmethod
    def _check_statement_date(cls, v: str | None) -> str | None:
        return _validate_iso_date(v, "statement_date")

    @field_validator("due_date")
    @classmethod
    def _check_due_date(cls, v: str | None) -> str | None:
        return _validate_iso_date(v, "due_date")

    @field_validator("verification_status")
    @classmethod
    def _check_verification_status(cls, v: str) -> str:
        cleaned = v.strip()
        if not cleaned:
            raise ValueError("verification_status must not be empty")
        return cleaned


class PaymentCreateRequest(BaseModel):
    model_config = ConfigDict(extra="ignore")

    id: str | None = None
    card_id: str
    statement_id: str | None = None
    amount_kurus: int = Field(gt=0)
    paid_at: str | None = None
    note: str | None = None

    @field_validator("card_id")
    @classmethod
    def _check_card_id(cls, v: str) -> str:
        cleaned = v.strip()
        if not cleaned:
            raise ValueError("card_id must not be empty")
        return cleaned


class PlanGenerateRequest(BaseModel):
    model_config = ConfigDict(extra="ignore")

    budget_kurus: int = Field(ge=0)
    strategy: StrategyType = "avalanche"
    statement_ids: list[str] | None = None


class InterestSimulateRequest(BaseModel):
    model_config = ConfigDict(extra="ignore")

    unpaid_principal_kurus: int = Field(ge=0)
    unpaid_min_kurus: int = Field(default=0, ge=0)
    monthly_contractual_rate: float | None = Field(default=None, ge=0.0, le=1.0)
    monthly_overdue_rate: float | None = Field(default=None, ge=0.0, le=1.0)
    kkdf_rate: float | None = Field(default=None, ge=0.0, le=1.0)
    bsmv_rate: float | None = Field(default=None, ge=0.0, le=1.0)


class FinanceRulesUpdateRequest(BaseModel):
    model_config = ConfigDict(extra="ignore")

    limit_threshold_kurus: int | None = Field(default=None, ge=0)
    low_tier_min_ratio: float | None = Field(default=None, ge=0.0, le=1.0)
    high_tier_min_ratio: float | None = Field(default=None, ge=0.0, le=1.0)
    contractual_monthly_rate: float | None = Field(default=None, ge=0.0, le=1.0)
    overdue_monthly_rate: float | None = Field(default=None, ge=0.0, le=1.0)
    kkdf_rate: float | None = Field(default=None, ge=0.0, le=1.0)
    bsmv_rate: float | None = Field(default=None, ge=0.0, le=1.0)


class SyncMutationItem(BaseModel):
    model_config = ConfigDict(extra="ignore")

    client_mutation_id: str
    mutation_type: MutationType
    payload: dict[str, Any]

    @field_validator("client_mutation_id")
    @classmethod
    def _check_mutation_id(cls, v: str) -> str:
        cleaned = v.strip()
        if not cleaned:
            raise ValueError("client_mutation_id must not be empty")
        return cleaned


class SyncBatchRequest(BaseModel):
    model_config = ConfigDict(extra="ignore")

    mutations: list[SyncMutationItem] = Field(default_factory=list)


@contextlib.contextmanager
def _write_tx(db: Database) -> Iterator[sqlite3.Connection]:
    """Open an exclusive BEGIN IMMEDIATE SQLite write transaction."""
    conn = db.connect()
    conn.isolation_level = None
    try:
        conn.execute("BEGIN IMMEDIATE")
        yield conn
        conn.execute("COMMIT")
    except Exception:
        with contextlib.suppress(sqlite3.Error):
            if conn.in_transaction:
                conn.execute("ROLLBACK")
        raise
    finally:
        conn.close()


def _serialize_card(row: sqlite3.Row) -> dict[str, Any]:
    return {
        "id": row["id"],
        "bank_key": row["bank_key"],
        "bank_name": row["bank_name"],
        "card_alias": row["card_alias"],
        "last4": row["last4"],
        "card_color": row["card_color"],
        "total_limit_kurus": int(row["total_limit_kurus"]),
        "available_limit_kurus": int(row["available_limit_kurus"]),
        "statement_day": int(row["statement_day"]),
        "due_day_offset": int(row["due_day_offset"]),
        "custom_min_ratio": (
            float(row["custom_min_ratio"]) if row["custom_min_ratio"] is not None else None
        ),
        "monthly_interest_rate": (
            float(row["monthly_interest_rate"])
            if row["monthly_interest_rate"] is not None
            else None
        ),
        "is_active": bool(row["is_active"]),
        "created_at": row["created_at"],
        "updated_at": row["updated_at"],
    }


def _serialize_statement(row: sqlite3.Row) -> dict[str, Any]:
    stmt_debt = int(row["statement_debt_kurus"])
    paid = int(row["paid_amount_kurus"])
    rem_debt = (
        int(row["remaining_statement_debt_kurus"])
        if row["remaining_statement_debt_kurus"] is not None
        else max(0, stmt_debt - paid)
    )
    min_pay = int(row["min_payment_kurus"])
    rem_min = (
        int(row["remaining_min_payment_kurus"])
        if row["remaining_min_payment_kurus"] is not None
        else min(rem_debt, max(0, min_pay - paid))
    )
    return {
        "id": row["id"],
        "card_id": row["card_id"],
        "period_key": row["period_key"],
        "currency": row["currency"],
        "statement_date": row["statement_date"],
        "due_date": row["due_date"],
        "statement_debt_kurus": stmt_debt,
        "remaining_statement_debt_kurus": rem_debt,
        "min_payment_kurus": min_pay,
        "remaining_min_payment_kurus": rem_min,
        "unbilled_spending_kurus": int(row["unbilled_spending_kurus"]),
        "paid_amount_kurus": paid,
        "status": row["status"],
        "verification_status": row["verification_status"],
        "ocr_audit_json": row["ocr_audit_json"],
        "created_at": row["created_at"],
        "updated_at": row["updated_at"],
    }


def _serialize_payment(row: sqlite3.Row) -> dict[str, Any]:
    return {
        "id": row["id"],
        "statement_id": row["statement_id"],
        "card_id": row["card_id"],
        "amount_kurus": int(row["amount_kurus"]),
        "paid_at": row["paid_at"],
        "note": row["note"],
        "created_at": row["created_at"],
    }


def _load_finance_rules(conn: sqlite3.Connection) -> dict[str, Any]:
    row = conn.execute(
        "SELECT value_json FROM settings WHERE key = 'finance_rules'"
    ).fetchone()
    if row is None:
        return dict(DEFAULT_FINANCE_RULES)
    try:
        parsed = json.loads(row["value_json"])
    except json.JSONDecodeError:
        return dict(DEFAULT_FINANCE_RULES)
    if not isinstance(parsed, dict):
        return dict(DEFAULT_FINANCE_RULES)
    merged = dict(DEFAULT_FINANCE_RULES)
    merged.update(parsed)
    return merged


def _compute_statement_status(
    remaining_debt_kurus: int,
    min_payment_kurus: int,
    remaining_min_kurus: int,
    paid_amount_kurus: int,
) -> str:
    if remaining_debt_kurus <= 0:
        return "paid"
    if (min_payment_kurus > 0 and remaining_min_kurus <= 0) or (
        min_payment_kurus == 0 and paid_amount_kurus > 0
    ):
        return "min_paid"
    return "unpaid"


def _resolve_period_key(payload: StatementUpsertRequest) -> str:
    if payload.period_key is not None and payload.period_key.strip():
        return payload.period_key.strip()
    if payload.statement_date:
        return payload.statement_date[:7]
    raise HTTPException(
        status_code=status.HTTP_400_BAD_REQUEST,
        detail="Either period_key or statement_date is required",
    )


def _serialize_audit_json(raw: str | dict[str, Any] | None) -> str | None:
    if raw is None:
        return None
    if isinstance(raw, dict):
        return json.dumps(raw, ensure_ascii=False)
    return raw


def _insert_card_in_conn(
    conn: sqlite3.Connection,
    payload: CardCreateRequest,
    *,
    allow_upsert: bool = False,
) -> dict[str, Any]:
    now = _utc_now_iso()
    profile = BANK_PROFILES[payload.bank_key]
    bank_name = (
        payload.bank_name.strip()
        if payload.bank_name and payload.bank_name.strip()
        else profile.display_name
    )
    card_color = (
        payload.card_color.strip()
        if payload.card_color and payload.card_color.strip()
        else profile.theme_primary_hex
    )
    card_id = payload.id.strip() if payload.id and payload.id.strip() else str(uuid.uuid4())

    existing = conn.execute("SELECT * FROM cards WHERE id = ?", (card_id,)).fetchone()
    if existing is not None:
        if not allow_upsert:
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail=f"Card with id {card_id!r} already exists",
            )
        conn.execute(
            """
            UPDATE cards
            SET bank_key = ?, bank_name = ?, card_alias = ?, last4 = ?, card_color = ?,
                total_limit_kurus = ?, available_limit_kurus = ?, statement_day = ?,
                due_day_offset = ?, custom_min_ratio = ?, monthly_interest_rate = ?,
                is_active = ?, updated_at = ?
            WHERE id = ?
            """,
            (
                payload.bank_key,
                bank_name,
                payload.card_alias,
                payload.last4,
                card_color,
                payload.total_limit_kurus,
                payload.available_limit_kurus,
                payload.statement_day,
                payload.due_day_offset,
                payload.custom_min_ratio,
                payload.monthly_interest_rate,
                1 if payload.is_active else 0,
                now,
                card_id,
            ),
        )
    else:
        conn.execute(
            """
            INSERT INTO cards (
                id, bank_key, bank_name, card_alias, last4, card_color,
                total_limit_kurus, available_limit_kurus, statement_day, due_day_offset,
                custom_min_ratio, monthly_interest_rate, is_active, created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            """,
            (
                card_id,
                payload.bank_key,
                bank_name,
                payload.card_alias,
                payload.last4,
                card_color,
                payload.total_limit_kurus,
                payload.available_limit_kurus,
                payload.statement_day,
                payload.due_day_offset,
                payload.custom_min_ratio,
                payload.monthly_interest_rate,
                1 if payload.is_active else 0,
                now,
                now,
            ),
        )

    row = conn.execute("SELECT * FROM cards WHERE id = ?", (card_id,)).fetchone()
    assert row is not None
    return _serialize_card(row)


def _upsert_statement_in_conn(
    conn: sqlite3.Connection,
    payload: StatementUpsertRequest,
    rules: dict[str, Any],
) -> dict[str, Any]:
    card_row = conn.execute(
        "SELECT * FROM cards WHERE id = ?", (payload.card_id,)
    ).fetchone()
    if card_row is None:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail=f"Card {payload.card_id!r} not found",
        )

    period_key = _resolve_period_key(payload)
    now = _utc_now_iso()
    existing = conn.execute(
        """
        SELECT * FROM statements
        WHERE card_id = ? AND period_key = ? AND currency = ?
        """,
        (payload.card_id, period_key, payload.currency),
    ).fetchone()

    total_limit_kurus = int(card_row["total_limit_kurus"])
    custom_min_ratio = (
        float(card_row["custom_min_ratio"])
        if card_row["custom_min_ratio"] is not None
        else None
    )

    if existing is None:
        stmt_debt = (
            payload.statement_debt_kurus
            if payload.statement_debt_kurus is not None
            else (payload.remaining_statement_debt_kurus or 0)
        )
        paid = payload.paid_amount_kurus if payload.paid_amount_kurus is not None else 0
        if payload.remaining_statement_debt_kurus is not None:
            rem_debt = payload.remaining_statement_debt_kurus
            if payload.paid_amount_kurus is None and stmt_debt > rem_debt:
                paid = stmt_debt - rem_debt
        else:
            rem_debt = max(0, stmt_debt - paid)

        if payload.min_payment_kurus is not None:
            min_pay = payload.min_payment_kurus
        else:
            min_pay, _ = calculate_bddk_minimum_kurus(
                stmt_debt, total_limit_kurus, rules, custom_min_ratio
            )

        if payload.remaining_min_payment_kurus is not None:
            rem_min = min(rem_debt, payload.remaining_min_payment_kurus)
        else:
            rem_min = min(rem_debt, max(0, min_pay - paid))

        unbilled = payload.unbilled_spending_kurus or 0
        stmt_status = _compute_statement_status(rem_debt, min_pay, rem_min, paid)
        stmt_id = payload.id.strip() if payload.id and payload.id.strip() else str(uuid.uuid4())
        if conn.execute("SELECT 1 FROM statements WHERE id = ?", (stmt_id,)).fetchone():
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail=f"Statement id {stmt_id!r} already exists for another period",
            )

        conn.execute(
            """
            INSERT INTO statements (
                id, card_id, period_key, currency, statement_date, due_date,
                statement_debt_kurus, remaining_statement_debt_kurus,
                min_payment_kurus, remaining_min_payment_kurus,
                unbilled_spending_kurus, paid_amount_kurus,
                status, verification_status, ocr_audit_json,
                created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            """,
            (
                stmt_id,
                payload.card_id,
                period_key,
                payload.currency,
                payload.statement_date,
                payload.due_date,
                stmt_debt,
                rem_debt,
                min_pay,
                rem_min,
                unbilled,
                paid,
                stmt_status,
                payload.verification_status,
                _serialize_audit_json(payload.ocr_audit_json),
                now,
                now,
            ),
        )
    else:
        stmt_id = str(existing["id"])
        prev_stmt_debt = int(existing["statement_debt_kurus"])
        prev_min_pay = int(existing["min_payment_kurus"])
        prev_paid = int(existing["paid_amount_kurus"])
        mode = payload.reconcile_mode

        if mode == "replace":
            stmt_debt = (
                payload.statement_debt_kurus
                if payload.statement_debt_kurus is not None
                else prev_stmt_debt
            )
            paid = payload.paid_amount_kurus if payload.paid_amount_kurus is not None else 0
            if payload.remaining_statement_debt_kurus is not None:
                rem_debt = payload.remaining_statement_debt_kurus
                if payload.paid_amount_kurus is None and stmt_debt > rem_debt:
                    paid = stmt_debt - rem_debt
            else:
                rem_debt = max(0, stmt_debt - paid)
            min_pay = (
                payload.min_payment_kurus
                if payload.min_payment_kurus is not None
                else prev_min_pay
            )
            if payload.remaining_min_payment_kurus is not None:
                rem_min = min(rem_debt, payload.remaining_min_payment_kurus)
            else:
                rem_min = min(rem_debt, max(0, min_pay - paid))
        else:
            # preserve_payments or sync_remaining: never double-count prior payments
            if mode == "sync_remaining":
                if payload.statement_debt_kurus is None:
                    stmt_debt = prev_stmt_debt
                elif (
                    payload.remaining_statement_debt_kurus is not None
                    and payload.statement_debt_kurus == payload.remaining_statement_debt_kurus
                    and prev_paid > 0
                    and prev_stmt_debt > payload.remaining_statement_debt_kurus
                ):
                    stmt_debt = prev_stmt_debt
                else:
                    stmt_debt = payload.statement_debt_kurus
            else:
                stmt_debt = (
                    payload.statement_debt_kurus
                    if payload.statement_debt_kurus is not None
                    else prev_stmt_debt
                )

            paid = prev_paid
            expected_rem = max(0, stmt_debt - paid)
            if payload.remaining_statement_debt_kurus is not None:
                scanned_rem = payload.remaining_statement_debt_kurus
                rem_debt = min(scanned_rem, expected_rem)
                paid = max(prev_paid, stmt_debt - rem_debt)
            else:
                rem_debt = expected_rem

            min_pay = (
                payload.min_payment_kurus
                if payload.min_payment_kurus is not None
                else prev_min_pay
            )
            expected_rem_min = min(rem_debt, max(0, min_pay - paid))
            if payload.remaining_min_payment_kurus is not None and mode == "sync_remaining":
                rem_min = min(payload.remaining_min_payment_kurus, expected_rem_min)
            else:
                rem_min = expected_rem_min

        statement_date = (
            payload.statement_date
            if payload.statement_date is not None
            else existing["statement_date"]
        )
        due_date = payload.due_date if payload.due_date is not None else existing["due_date"]
        unbilled = (
            payload.unbilled_spending_kurus
            if payload.unbilled_spending_kurus is not None
            else int(existing["unbilled_spending_kurus"])
        )
        audit_json = (
            _serialize_audit_json(payload.ocr_audit_json)
            if payload.ocr_audit_json is not None
            else existing["ocr_audit_json"]
        )
        stmt_status = _compute_statement_status(rem_debt, min_pay, rem_min, paid)

        conn.execute(
            """
            UPDATE statements
            SET statement_date = ?, due_date = ?,
                statement_debt_kurus = ?, remaining_statement_debt_kurus = ?,
                min_payment_kurus = ?, remaining_min_payment_kurus = ?,
                unbilled_spending_kurus = ?, paid_amount_kurus = ?,
                status = ?, verification_status = ?, ocr_audit_json = ?,
                updated_at = ?
            WHERE id = ?
            """,
            (
                statement_date,
                due_date,
                stmt_debt,
                rem_debt,
                min_pay,
                rem_min,
                unbilled,
                paid,
                stmt_status,
                payload.verification_status,
                audit_json,
                now,
                stmt_id,
            ),
        )

    row = conn.execute("SELECT * FROM statements WHERE id = ?", (stmt_id,)).fetchone()
    assert row is not None
    return _serialize_statement(row)


def _record_payment_in_conn(
    conn: sqlite3.Connection,
    payload: PaymentCreateRequest,
) -> dict[str, Any]:
    card_row = conn.execute(
        "SELECT id FROM cards WHERE id = ?", (payload.card_id,)
    ).fetchone()
    if card_row is None:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail=f"Card {payload.card_id!r} not found",
        )

    target_stmt: sqlite3.Row | None = None
    if payload.statement_id is not None and payload.statement_id.strip():
        target_stmt = conn.execute(
            "SELECT * FROM statements WHERE id = ?",
            (payload.statement_id.strip(),),
        ).fetchone()
        if target_stmt is None:
            raise HTTPException(
                status_code=status.HTTP_404_NOT_FOUND,
                detail=f"Statement {payload.statement_id!r} not found",
            )
        if target_stmt["card_id"] != payload.card_id:
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail="statement_id does not belong to card_id",
            )
    else:
        target_stmt = conn.execute(
            """
            SELECT * FROM statements
            WHERE card_id = ? AND status != 'paid'
            ORDER BY COALESCE(due_date, '9999-12-31') ASC, period_key ASC
            LIMIT 1
            """,
            (payload.card_id,),
        ).fetchone()

    now = _utc_now_iso()
    paid_at = payload.paid_at.strip() if payload.paid_at and payload.paid_at.strip() else now
    payment_id = payload.id.strip() if payload.id and payload.id.strip() else str(uuid.uuid4())
    if conn.execute("SELECT 1 FROM payments WHERE id = ?", (payment_id,)).fetchone():
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail=f"Payment id {payment_id!r} already exists",
        )

    stmt_id = str(target_stmt["id"]) if target_stmt is not None else None
    conn.execute(
        """
        INSERT INTO payments (
            id, statement_id, card_id, amount_kurus, paid_at, note, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?)
        """,
        (
            payment_id,
            stmt_id,
            payload.card_id,
            payload.amount_kurus,
            paid_at,
            payload.note,
            now,
        ),
    )

    updated_statement: dict[str, Any] | None = None
    if target_stmt is not None:
        stmt_debt = int(target_stmt["statement_debt_kurus"])
        prev_paid = int(target_stmt["paid_amount_kurus"])
        new_paid = prev_paid + payload.amount_kurus
        prev_rem = (
            int(target_stmt["remaining_statement_debt_kurus"])
            if target_stmt["remaining_statement_debt_kurus"] is not None
            else max(0, stmt_debt - prev_paid)
        )
        new_rem = max(0, prev_rem - payload.amount_kurus)

        min_pay = int(target_stmt["min_payment_kurus"])
        prev_rem_min = (
            int(target_stmt["remaining_min_payment_kurus"])
            if target_stmt["remaining_min_payment_kurus"] is not None
            else min(prev_rem, max(0, min_pay - prev_paid))
        )
        new_rem_min = min(new_rem, max(0, prev_rem_min - payload.amount_kurus))
        new_status = _compute_statement_status(new_rem, min_pay, new_rem_min, new_paid)

        conn.execute(
            """
            UPDATE statements
            SET paid_amount_kurus = ?,
                remaining_statement_debt_kurus = ?,
                remaining_min_payment_kurus = ?,
                status = ?,
                updated_at = ?
            WHERE id = ?
            """,
            (new_paid, new_rem, new_rem_min, new_status, now, stmt_id),
        )
        refreshed = conn.execute(
            "SELECT * FROM statements WHERE id = ?", (stmt_id,)
        ).fetchone()
        assert refreshed is not None
        updated_statement = _serialize_statement(refreshed)

    payment_row = conn.execute(
        "SELECT * FROM payments WHERE id = ?", (payment_id,)
    ).fetchone()
    assert payment_row is not None
    return {
        "payment": _serialize_payment(payment_row),
        "statement": updated_statement,
    }


def _build_snapshot(conn: sqlite3.Connection) -> dict[str, Any]:
    card_rows = conn.execute(
        "SELECT * FROM cards ORDER BY is_active DESC, bank_key ASC, card_alias ASC"
    ).fetchall()
    stmt_rows = conn.execute(
        "SELECT * FROM statements ORDER BY COALESCE(due_date, '9999-12-31') ASC, period_key DESC"
    ).fetchall()
    pay_rows = conn.execute(
        "SELECT * FROM payments ORDER BY paid_at DESC, created_at DESC"
    ).fetchall()
    return {
        "cards": [_serialize_card(r) for r in card_rows],
        "statements": [_serialize_statement(r) for r in stmt_rows],
        "payments": [_serialize_payment(r) for r in pay_rows],
        "finance_rules": _load_finance_rules(conn),
        "server_time": _utc_now_iso(),
    }


def create_finance_router(db: Database, settings: Settings) -> APIRouter:
    """Create authenticated REST router for cards, statements, payments, plans, settings, and sync."""
    app_auth = make_app_auth_dependency(settings)
    router = APIRouter(dependencies=[Depends(app_auth)])

    @router.get("/api/v1/cards")
    def list_cards(active_only: bool = Query(default=False)) -> dict[str, Any]:
        with contextlib.closing(db.connect()) as conn:
            if active_only:
                rows = conn.execute(
                    "SELECT * FROM cards WHERE is_active = 1 ORDER BY bank_key, card_alias"
                ).fetchall()
            else:
                rows = conn.execute(
                    "SELECT * FROM cards ORDER BY is_active DESC, bank_key, card_alias"
                ).fetchall()
        return {"cards": [_serialize_card(r) for r in rows]}

    @router.post("/api/v1/cards")
    def create_card(payload: CardCreateRequest) -> dict[str, Any]:
        with _write_tx(db) as conn:
            return _insert_card_in_conn(conn, payload, allow_upsert=False)

    @router.patch("/api/v1/cards/{card_id}")
    def patch_card(card_id: str, payload: CardPatchRequest) -> dict[str, Any]:
        with _write_tx(db) as conn:
            existing = conn.execute(
                "SELECT * FROM cards WHERE id = ?", (card_id,)
            ).fetchone()
            if existing is None:
                raise HTTPException(
                    status_code=status.HTTP_404_NOT_FOUND,
                    detail=f"Card {card_id!r} not found",
                )

            updates: dict[str, Any] = {}
            fields_set = payload.model_fields_set
            for col in _NON_NULLABLE_CARD_PATCH_FIELDS:
                if col in fields_set and getattr(payload, col) is None:
                    raise HTTPException(
                        status_code=status.HTTP_400_BAD_REQUEST,
                        detail=f"Field {col!r} cannot be null",
                    )

            for col in (
                "bank_key",
                "bank_name",
                "card_alias",
                "last4",
                "card_color",
                "total_limit_kurus",
                "available_limit_kurus",
                "statement_day",
                "due_day_offset",
                "custom_min_ratio",
                "monthly_interest_rate",
            ):
                if col in fields_set:
                    updates[col] = getattr(payload, col)

            if "is_active" in fields_set and payload.is_active is not None:
                updates["is_active"] = 1 if payload.is_active else 0

            if "bank_key" in updates and "bank_name" not in updates and updates["bank_key"]:
                updates["bank_name"] = BANK_PROFILES[updates["bank_key"]].display_name

            if updates:
                updates["updated_at"] = _utc_now_iso()
                set_clause = ", ".join(f"{k} = ?" for k in updates)
                params = [*updates.values(), card_id]
                conn.execute(f"UPDATE cards SET {set_clause} WHERE id = ?", params)

            refreshed = conn.execute(
                "SELECT * FROM cards WHERE id = ?", (card_id,)
            ).fetchone()
            assert refreshed is not None
            return _serialize_card(refreshed)

    @router.delete("/api/v1/cards/{card_id}")
    def delete_card(card_id: str) -> dict[str, Any]:
        with _write_tx(db) as conn:
            cur = conn.execute("DELETE FROM cards WHERE id = ?", (card_id,))
            if cur.rowcount == 0:
                raise HTTPException(
                    status_code=status.HTTP_404_NOT_FOUND,
                    detail=f"Card {card_id!r} not found",
                )
        return {"deleted": True, "id": card_id}

    @router.get("/api/v1/statements")
    def list_statements(
        card_id: str | None = Query(default=None),
        period_key: str | None = Query(default=None),
    ) -> dict[str, Any]:
        clauses: list[str] = []
        params: list[Any] = []
        if card_id is not None and card_id.strip():
            clauses.append("card_id = ?")
            params.append(card_id.strip())
        if period_key is not None and period_key.strip():
            clauses.append("period_key = ?")
            params.append(period_key.strip())

        where_sql = f"WHERE {' AND '.join(clauses)}" if clauses else ""
        with contextlib.closing(db.connect()) as conn:
            rows = conn.execute(
                f"""
                SELECT * FROM statements
                {where_sql}
                ORDER BY COALESCE(due_date, '9999-12-31') ASC, period_key DESC
                """,
                params,
            ).fetchall()
        return {"statements": [_serialize_statement(r) for r in rows]}

    @router.post("/api/v1/statements")
    def upsert_statement(payload: StatementUpsertRequest) -> dict[str, Any]:
        with _write_tx(db) as conn:
            rules = _load_finance_rules(conn)
            return _upsert_statement_in_conn(conn, payload, rules)

    @router.delete("/api/v1/statements/{statement_id}")
    def delete_statement(statement_id: str) -> dict[str, Any]:
        with _write_tx(db) as conn:
            cur = conn.execute(
                "DELETE FROM statements WHERE id = ?", (statement_id,)
            )
            if cur.rowcount == 0:
                raise HTTPException(
                    status_code=status.HTTP_404_NOT_FOUND,
                    detail=f"Statement {statement_id!r} not found",
                )
        return {"deleted": True, "id": statement_id}

    @router.get("/api/v1/payments")
    def list_payments(
        card_id: str | None = Query(default=None),
        statement_id: str | None = Query(default=None),
    ) -> dict[str, Any]:
        clauses: list[str] = []
        params: list[Any] = []
        if card_id is not None and card_id.strip():
            clauses.append("card_id = ?")
            params.append(card_id.strip())
        if statement_id is not None and statement_id.strip():
            clauses.append("statement_id = ?")
            params.append(statement_id.strip())

        where_sql = f"WHERE {' AND '.join(clauses)}" if clauses else ""
        with contextlib.closing(db.connect()) as conn:
            rows = conn.execute(
                f"""
                SELECT * FROM payments
                {where_sql}
                ORDER BY paid_at DESC, created_at DESC
                """,
                params,
            ).fetchall()
        return {"payments": [_serialize_payment(r) for r in rows]}

    @router.post("/api/v1/payments")
    def record_payment(payload: PaymentCreateRequest) -> dict[str, Any]:
        with _write_tx(db) as conn:
            return _record_payment_in_conn(conn, payload)

    @router.get("/api/v1/dashboard")
    def get_dashboard(today: str | None = Query(default=None)) -> dict[str, Any]:
        try:
            ref_today = date.fromisoformat(today.strip()) if today else date.today()
        except ValueError as exc:
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail=f"Invalid today date {today!r}; expected YYYY-MM-DD",
            ) from exc

        with contextlib.closing(db.connect()) as conn:
            card_rows = conn.execute(
                "SELECT * FROM cards ORDER BY is_active DESC, bank_key, card_alias"
            ).fetchall()
            stmt_rows = conn.execute(
                """
                SELECT * FROM statements
                ORDER BY period_key DESC, updated_at DESC
                """
            ).fetchall()
            rules = _load_finance_rules(conn)

        cards = [_serialize_card(r) for r in card_rows]
        cards_by_id = {c["id"]: c for c in cards}
        active_cards = [c for c in cards if c["is_active"]]

        statements = [_serialize_statement(r) for r in stmt_rows]
        total_unpaid_debt = 0
        total_required_min = 0
        total_paid = 0
        unpaid_count = 0
        countdowns: list[dict[str, Any]] = []
        latest_unbilled_by_card_currency: dict[tuple[str, str], int] = {}

        for stmt in statements:
            key = (stmt["card_id"], stmt["currency"])
            if key not in latest_unbilled_by_card_currency:
                latest_unbilled_by_card_currency[key] = stmt["unbilled_spending_kurus"]

            total_paid += stmt["paid_amount_kurus"]
            rem_debt = stmt["remaining_statement_debt_kurus"]
            rem_min = stmt["remaining_min_payment_kurus"]

            if rem_debt > 0 and stmt["status"] != "paid":
                unpaid_count += 1
                total_unpaid_debt += rem_debt
                total_required_min += rem_min

                card_meta = cards_by_id.get(stmt["card_id"], {})
                due_str = stmt["due_date"]
                if due_str:
                    days_remaining = (date.fromisoformat(due_str) - ref_today).days
                    countdowns.append(
                        {
                            "statement_id": stmt["id"],
                            "card_id": stmt["card_id"],
                            "bank_key": card_meta.get("bank_key", ""),
                            "bank_name": card_meta.get("bank_name", ""),
                            "card_alias": card_meta.get("card_alias", ""),
                            "period_key": stmt["period_key"],
                            "due_date": due_str,
                            "days_remaining": days_remaining,
                            "is_overdue": days_remaining < 0,
                            "remaining_debt_kurus": rem_debt,
                            "remaining_min_kurus": rem_min,
                            "status": stmt["status"],
                        }
                    )

        countdowns.sort(key=lambda c: (c["days_remaining"], -c["remaining_min_kurus"]))
        best_cards = [asdict(r) for r in recommend_best_card_today(active_cards, ref_today)]
        total_unbilled = sum(latest_unbilled_by_card_currency.values())
        total_limit = sum(c["total_limit_kurus"] for c in active_cards)
        total_available = sum(c["available_limit_kurus"] for c in active_cards)

        return {
            "reference_date": ref_today.isoformat(),
            "total_unpaid_debt_kurus": total_unpaid_debt,
            "total_required_min_kurus": total_required_min,
            "total_unbilled_spending_kurus": total_unbilled,
            "total_paid_kurus": total_paid,
            "total_limit_kurus": total_limit,
            "total_available_limit_kurus": total_available,
            "card_count": len(cards),
            "active_card_count": len(active_cards),
            "unpaid_statement_count": unpaid_count,
            "upcoming_due_countdowns": countdowns,
            "best_card_today": best_cards,
            "finance_rules": rules,
        }

    @router.post("/api/v1/plans/generate")
    def generate_plan_endpoint(payload: PlanGenerateRequest) -> dict[str, Any]:
        with contextlib.closing(db.connect()) as conn:
            rules = _load_finance_rules(conn)
            rows = conn.execute(
                """
                SELECT s.*, c.bank_key, c.bank_name, c.card_alias, c.monthly_interest_rate
                FROM statements s
                JOIN cards c ON c.id = s.card_id
                WHERE s.status != 'paid'
                ORDER BY COALESCE(s.due_date, '9999-12-31') ASC
                """
            ).fetchall()

        statement_dicts = [dict(r) for r in rows]
        if payload.statement_ids is not None:
            allowed_ids = set(payload.statement_ids)
            statement_dicts = [s for s in statement_dicts if s["id"] in allowed_ids]

        result = generate_payment_plan(
            statements=statement_dicts,
            budget_kurus=payload.budget_kurus,
            strategy=payload.strategy,
            rules=rules,
        )
        return asdict(result)

    @router.post("/api/v1/plans/simulate-interest")
    def simulate_interest_endpoint(payload: InterestSimulateRequest) -> dict[str, Any]:
        with contextlib.closing(db.connect()) as conn:
            rules = _load_finance_rules(conn)

        c_rate = (
            payload.monthly_contractual_rate
            if payload.monthly_contractual_rate is not None
            else float(rules.get("contractual_monthly_rate", 0.045))
        )
        o_rate = (
            payload.monthly_overdue_rate
            if payload.monthly_overdue_rate is not None
            else float(rules.get("overdue_monthly_rate", 0.048))
        )
        kkdf = (
            payload.kkdf_rate
            if payload.kkdf_rate is not None
            else float(rules.get("kkdf_rate", 0.15))
        )
        bsmv = (
            payload.bsmv_rate
            if payload.bsmv_rate is not None
            else float(rules.get("bsmv_rate", 0.15))
        )
        sim = simulate_monthly_interest_kurus(
            unpaid_principal_kurus=payload.unpaid_principal_kurus,
            unpaid_min_kurus=payload.unpaid_min_kurus,
            monthly_contractual_rate=c_rate,
            monthly_overdue_rate=o_rate,
            kkdf_rate=kkdf,
            bsmv_rate=bsmv,
        )
        return asdict(sim)

    @router.get("/api/v1/settings")
    def get_settings() -> dict[str, Any]:
        with contextlib.closing(db.connect()) as conn:
            rules = _load_finance_rules(conn)
        supported_banks = [
            {
                "key": profile.key,
                "display_name": profile.display_name,
                "theme_primary_hex": profile.theme_primary_hex,
                "theme_secondary_hex": profile.theme_secondary_hex,
            }
            for profile in BANK_PROFILES.values()
        ]
        return {
            "finance_rules": rules,
            "supported_banks": supported_banks,
        }

    @router.put("/api/v1/settings/finance-rules")
    def update_finance_rules(payload: FinanceRulesUpdateRequest) -> dict[str, Any]:
        with _write_tx(db) as conn:
            current = _load_finance_rules(conn)
            for key in payload.model_fields_set:
                val = getattr(payload, key)
                if val is not None:
                    current[key] = val
            now = _utc_now_iso()
            conn.execute(
                """
                INSERT INTO settings (key, value_json, updated_at)
                VALUES ('finance_rules', ?, ?)
                ON CONFLICT(key) DO UPDATE SET
                    value_json = excluded.value_json,
                    updated_at = excluded.updated_at
                """,
                (json.dumps(current, ensure_ascii=False), now),
            )
        return {"finance_rules": current}

    @router.post("/api/v1/sync")
    def sync_batch(payload: SyncBatchRequest) -> dict[str, Any]:
        results: list[dict[str, Any]] = []

        for item in payload.mutations:
            try:
                with _write_tx(db) as conn:
                    existing_mut = conn.execute(
                        """
                        SELECT mutation_type, applied_at, result_json
                        FROM sync_mutations
                        WHERE client_mutation_id = ?
                        """,
                        (item.client_mutation_id,),
                    ).fetchone()
                    if existing_mut is not None:
                        cached_raw = existing_mut["result_json"]
                        cached_result = json.loads(cached_raw) if cached_raw else None
                        results.append(
                            {
                                "client_mutation_id": item.client_mutation_id,
                                "mutation_type": existing_mut["mutation_type"],
                                "status": "already_applied",
                                "already_applied": True,
                                "result": cached_result,
                            }
                        )
                        continue

                    rules = _load_finance_rules(conn)
                    if item.mutation_type == "upsert_card":
                        card_req = CardCreateRequest.model_validate(item.payload)
                        applied_result = _insert_card_in_conn(
                            conn, card_req, allow_upsert=True
                        )
                    elif item.mutation_type == "upsert_statement":
                        stmt_req = StatementUpsertRequest.model_validate(item.payload)
                        applied_result = _upsert_statement_in_conn(
                            conn, stmt_req, rules
                        )
                    else:
                        pay_req = PaymentCreateRequest.model_validate(item.payload)
                        applied_result = _record_payment_in_conn(conn, pay_req)

                    conn.execute(
                        """
                        INSERT INTO sync_mutations (
                            client_mutation_id, mutation_type, applied_at, result_json
                        ) VALUES (?, ?, ?, ?)
                        """,
                        (
                            item.client_mutation_id,
                            item.mutation_type,
                            _utc_now_iso(),
                            json.dumps(applied_result, ensure_ascii=False),
                        ),
                    )
                    results.append(
                        {
                            "client_mutation_id": item.client_mutation_id,
                            "mutation_type": item.mutation_type,
                            "status": "applied",
                            "already_applied": False,
                            "result": applied_result,
                        }
                    )
            except HTTPException as exc:
                results.append(
                    {
                        "client_mutation_id": item.client_mutation_id,
                        "mutation_type": item.mutation_type,
                        "status": "error",
                        "already_applied": False,
                        "result": None,
                        "error": str(exc.detail),
                    }
                )
            except ValidationError as exc:
                results.append(
                    {
                        "client_mutation_id": item.client_mutation_id,
                        "mutation_type": item.mutation_type,
                        "status": "error",
                        "already_applied": False,
                        "result": None,
                        "error": str(exc),
                    }
                )

        with contextlib.closing(db.connect()) as conn:
            snapshot = _build_snapshot(conn)

        return {
            "results": results,
            "snapshot": snapshot,
        }

    return router
