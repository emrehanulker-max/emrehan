from __future__ import annotations

from dataclasses import dataclass, field
from datetime import date
from decimal import Decimal, ROUND_HALF_UP
from typing import Any

from app.ocr.bank_parser import ExtractedField, ParsedCardStatement
from app.ocr.bank_profiles import CANONICAL_FIELD_KEYS, CORE_FINANCIAL_FIELDS


@dataclass
class FieldValidation:
    """Validation verdict and provenance for a single canonical statement field."""

    status: str  # "verified" | "needs_review" | "missing"
    value: int | str | None
    raw_text: str | None = None
    confidence: float = 0.0
    reasons: list[str] = field(default_factory=list)
    source_image_index: int = 0
    bbox: tuple[float, float, float, float] | None = None


@dataclass
class ValidationReport:
    """Aggregate BDDK, mathematical, and dual-engine verification report."""

    fields: dict[str, FieldValidation]
    zero_error_ready: bool
    warnings: list[str] = field(default_factory=list)


def _flag_field(
    fields: dict[str, FieldValidation],
    warnings: list[str],
    field_key: str,
    reason: str,
) -> None:
    entry = fields[field_key]
    if entry.status != "missing":
        entry.status = "needs_review"
    if reason not in entry.reasons:
        entry.reasons.append(reason)
    if reason not in warnings:
        warnings.append(reason)


def _build_initial_field(
    fkey: str,
    p_field: ExtractedField | None,
    s_field: ExtractedField | None,
    has_secondary: bool,
    warnings: list[str],
) -> FieldValidation:
    if p_field is None and s_field is None:
        return FieldValidation(status="missing", value=None)

    base = p_field if p_field is not None else s_field
    assert base is not None
    reasons: list[str] = []
    status = "verified"

    if p_field is not None and p_field.ambiguous:
        status = "needs_review"
        reasons.append(p_field.ambiguity_reason or f"Belirsiz alan biçimi: {fkey}")

    if s_field is not None and s_field.ambiguous:
        status = "needs_review"
        reason = s_field.ambiguity_reason or f"İkincil motorda belirsiz biçim: {fkey}"
        if reason not in reasons:
            reasons.append(reason)

    if has_secondary:
        if p_field is None or s_field is None:
            status = "needs_review"
            p_val = p_field.value if p_field is not None else "eksik"
            s_val = s_field.value if s_field is not None else "eksik"
            reasons.append(
                f"Çift motor uyuşmazlığı ({fkey}): birincil={p_val}, ikincil={s_val}"
            )
        elif p_field.value != s_field.value:
            status = "needs_review"
            reasons.append(
                f"Çift motor farkı ({fkey}): birincil={p_field.value}, ikincil={s_field.value}"
            )

    for r in reasons:
        if r not in warnings:
            warnings.append(r)

    return FieldValidation(
        status=status,
        value=base.value,
        raw_text=base.raw_text,
        confidence=base.confidence,
        reasons=reasons,
        source_image_index=base.source_image_index,
        bbox=base.bbox,
    )


def validate_extraction(
    primary: ParsedCardStatement,
    secondary: ParsedCardStatement | None,
    card_limit_kurus: int | None,
    finance_rules: dict[str, Any],
) -> ValidationReport:
    """Validate extracted card fields against dual-engine, BDDK, date, and limit invariants."""
    warnings: list[str] = []
    fields: dict[str, FieldValidation] = {}
    has_secondary = secondary is not None

    for fkey in CANONICAL_FIELD_KEYS:
        p_field = primary.fields.get(fkey)
        s_field = secondary.fields.get(fkey) if secondary is not None else None
        fields[fkey] = _build_initial_field(
            fkey, p_field, s_field, has_secondary, warnings
        )

    # Check multi-screenshot conflicts explicitly if present
    for fkey, conflict_items in primary.conflicts.items():
        if fkey in fields:
            vals = ", ".join(f"görsel#{c.source_image_index}={c.value}" for c in conflict_items)
            _flag_field(fields, warnings, fkey, f"Çoklu ekran çakışması ({fkey}): {vals}")

    # Rule 3: 0 <= min_payment <= statement_debt
    stmt_debt = fields["statement_debt_kurus"].value
    min_pay = fields["min_payment_kurus"].value
    if isinstance(min_pay, int) and min_pay < 0:
        _flag_field(
            fields,
            warnings,
            "min_payment_kurus",
            f"Asgari ödeme tutarı negatif olamaz ({min_pay} kuruş)",
        )
    if isinstance(stmt_debt, int) and stmt_debt < 0:
        _flag_field(
            fields,
            warnings,
            "statement_debt_kurus",
            f"Dönem borcu negatif olamaz ({stmt_debt} kuruş)",
        )
    if isinstance(stmt_debt, int) and isinstance(min_pay, int):
        if min_pay > stmt_debt:
            msg = f"Asgari ödeme ({min_pay} kr) dönem borcundan ({stmt_debt} kr) büyük olamaz"
            _flag_field(fields, warnings, "min_payment_kurus", msg)
            _flag_field(fields, warnings, "statement_debt_kurus", msg)

    rem_debt = fields["remaining_statement_debt_kurus"].value
    rem_min = fields["remaining_min_payment_kurus"].value
    if isinstance(rem_debt, int) and isinstance(rem_min, int):
        if rem_min < 0 or rem_min > rem_debt:
            msg = (
                f"Kalan asgari ödeme ({rem_min} kr) kalan dönem borcunu "
                f"({rem_debt} kr) aşamaz ve negatif olamaz"
            )
            _flag_field(fields, warnings, "remaining_min_payment_kurus", msg)
            _flag_field(fields, warnings, "remaining_statement_debt_kurus", msg)

    # Rule 4: BDDK minimum ratio check
    extracted_limit = fields["total_limit_kurus"].value
    effective_limit: int | None = None
    if isinstance(extracted_limit, int) and extracted_limit > 0:
        effective_limit = extracted_limit
    elif isinstance(card_limit_kurus, int) and card_limit_kurus > 0:
        effective_limit = card_limit_kurus

    if (
        effective_limit is not None
        and isinstance(stmt_debt, int)
        and stmt_debt > 0
        and isinstance(min_pay, int)
        and min_pay >= 0
    ):
        threshold = int(finance_rules.get("limit_threshold_kurus", 5_000_000))
        low_ratio = float(finance_rules.get("low_tier_min_ratio", 0.20))
        high_ratio = float(finance_rules.get("high_tier_min_ratio", 0.40))
        expected_ratio = low_ratio if effective_limit <= threshold else high_ratio

        actual_ratio = min_pay / stmt_debt
        expected_min = int(
            (Decimal(stmt_debt) * Decimal(str(expected_ratio))).quantize(
                Decimal("1"), rounding=ROUND_HALF_UP
            )
        )
        within_ratio = abs(actual_ratio - expected_ratio) <= 0.02 + 1e-9
        within_kurus = abs(min_pay - expected_min) <= 100
        if not (within_ratio or within_kurus):
            msg = (
                f"BDDK asgari ödeme oranı uyuşmazlığı: limit {effective_limit} kr için "
                f"beklenen %{int(round(expected_ratio * 100))} ({expected_min} kr), "
                f"okunan %{actual_ratio * 100:.1f} ({min_pay} kr)"
            )
            _flag_field(fields, warnings, "min_payment_kurus", msg)

    # Rule 5: Date window check (7 <= due - statement <= 15 days)
    stmt_date_str = fields["statement_date"].value
    due_date_str = fields["due_date"].value
    if isinstance(stmt_date_str, str) and isinstance(due_date_str, str):
        try:
            delta_days = (
                date.fromisoformat(due_date_str) - date.fromisoformat(stmt_date_str)
            ).days
            if not (7 <= delta_days <= 15):
                msg = (
                    f"Tarih penceresi uyuşmazlığı: hesap kesim ({stmt_date_str}) ile "
                    f"son ödeme ({due_date_str}) arası {delta_days} gün (7-15 gün olmalı)"
                )
                _flag_field(fields, warnings, "statement_date", msg)
                _flag_field(fields, warnings, "due_date", msg)
        except ValueError:
            msg = f"Geçersiz tarih formatı: {stmt_date_str} / {due_date_str}"
            _flag_field(fields, warnings, "statement_date", msg)
            _flag_field(fields, warnings, "due_date", msg)

    # Rule 6: Limit bound check (0 <= available <= total)
    avail_limit = fields["available_limit_kurus"].value
    if isinstance(avail_limit, int) and isinstance(extracted_limit, int):
        if avail_limit < 0 or extracted_limit < 0 or avail_limit > extracted_limit:
            msg = (
                f"Limit tutarsızlığı: kullanılabilir limit ({avail_limit} kr) "
                f"toplam limiti ({extracted_limit} kr) aşamaz"
            )
            _flag_field(fields, warnings, "available_limit_kurus", msg)
            _flag_field(fields, warnings, "total_limit_kurus", msg)

    has_needs_review = any(
        f.status == "needs_review" for f in fields.values()
    )
    has_core_field = any(
        fields[k].status == "verified" and fields[k].value is not None
        for k in CORE_FINANCIAL_FIELDS
    )
    zero_error_ready = (not has_needs_review) and has_core_field

    return ValidationReport(
        fields=fields,
        zero_error_ready=zero_error_ready,
        warnings=warnings,
    )
