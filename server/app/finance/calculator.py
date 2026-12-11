from __future__ import annotations

import calendar
from dataclasses import dataclass
from datetime import date, timedelta
from decimal import Decimal, ROUND_HALF_UP
from typing import Any


@dataclass(frozen=True)
class InterestSimulation:
    """Exact monthly credit-card interest + KKDF + BSMV breakdown in integer kuruş."""

    unpaid_principal_kurus: int
    unpaid_min_kurus: int
    contractual_base_kurus: int
    overdue_base_kurus: int
    base_interest_kurus: int
    kkdf_kurus: int
    bsmv_kurus: int
    total_cost_kurus: int
    monthly_contractual_rate: float
    monthly_overdue_rate: float
    kkdf_rate: float
    bsmv_rate: float


@dataclass(frozen=True)
class CardGraceRanking:
    """Best-card-today ranking entry ordered by longest interest-free grace period."""

    card_id: str
    bank_key: str
    bank_name: str
    card_alias: str
    last4: str | None
    statement_day: int
    due_day_offset: int
    next_statement_date: str
    next_due_date: str
    grace_days: int
    available_limit_kurus: int
    total_limit_kurus: int
    reason: str


def round_kurus(value: Decimal) -> int:
    """Round a Decimal kuruş value to nearest integer using ROUND_HALF_UP."""
    return int(value.quantize(Decimal("1"), rounding=ROUND_HALF_UP))


def _to_decimal(value: int | float | Decimal | str) -> Decimal:
    if isinstance(value, Decimal):
        return value
    if isinstance(value, int):
        return Decimal(value)
    return Decimal(str(value))


def calculate_bddk_minimum_kurus(
    debt_kurus: int,
    total_limit_kurus: int,
    rules: dict[str, Any],
    custom_min_ratio: float | None = None,
) -> tuple[int, float]:
    """Calculate BDDK minimum payment in integer kuruş and the applied ratio."""
    threshold = int(rules.get("limit_threshold_kurus", 5_000_000))
    low_ratio = _to_decimal(rules.get("low_tier_min_ratio", 0.20))
    high_ratio = _to_decimal(rules.get("high_tier_min_ratio", 0.40))

    if custom_min_ratio is not None:
        ratio_dec = _to_decimal(custom_min_ratio)
    elif int(total_limit_kurus) <= threshold:
        ratio_dec = low_ratio
    else:
        ratio_dec = high_ratio

    debt = int(debt_kurus)
    if debt <= 0:
        return 0, float(ratio_dec)

    raw_min = round_kurus(Decimal(debt) * ratio_dec)
    clamped = max(0, min(debt, raw_min))
    return clamped, float(ratio_dec)


def simulate_monthly_interest_kurus(
    unpaid_principal_kurus: int,
    unpaid_min_kurus: int,
    monthly_contractual_rate: float,
    monthly_overdue_rate: float,
    kkdf_rate: float = 0.15,
    bsmv_rate: float = 0.15,
) -> InterestSimulation:
    """Simulate 1-month Turkish credit card interest + 15% KKDF + 15% BSMV in kuruş."""
    principal = max(0, int(unpaid_principal_kurus))
    min_unpaid = max(0, int(unpaid_min_kurus))

    overdue_base = max(0, min(min_unpaid, principal))
    contractual_base = max(0, principal - overdue_base)

    c_rate_dec = _to_decimal(monthly_contractual_rate)
    o_rate_dec = _to_decimal(monthly_overdue_rate)
    k_rate_dec = _to_decimal(kkdf_rate)
    b_rate_dec = _to_decimal(bsmv_rate)

    raw_base_interest = (
        Decimal(contractual_base) * c_rate_dec + Decimal(overdue_base) * o_rate_dec
    )
    base_interest_kurus = round_kurus(raw_base_interest)
    kkdf_kurus = round_kurus(Decimal(base_interest_kurus) * k_rate_dec)
    bsmv_kurus = round_kurus(Decimal(base_interest_kurus) * b_rate_dec)
    total_cost_kurus = base_interest_kurus + kkdf_kurus + bsmv_kurus

    return InterestSimulation(
        unpaid_principal_kurus=principal,
        unpaid_min_kurus=min_unpaid,
        contractual_base_kurus=contractual_base,
        overdue_base_kurus=overdue_base,
        base_interest_kurus=base_interest_kurus,
        kkdf_kurus=kkdf_kurus,
        bsmv_kurus=bsmv_kurus,
        total_cost_kurus=total_cost_kurus,
        monthly_contractual_rate=float(monthly_contractual_rate),
        monthly_overdue_rate=float(monthly_overdue_rate),
        kkdf_rate=float(kkdf_rate),
        bsmv_rate=float(bsmv_rate),
    )


def _clamped_month_date(year: int, month: int, target_day: int) -> date:
    max_day = calendar.monthrange(year, month)[1]
    return date(year, month, min(max(1, target_day), max_day))


def _next_statement_date(statement_day: int, today: date) -> date:
    clamped_day = max(1, min(31, int(statement_day)))
    current_cutoff = _clamped_month_date(today.year, today.month, clamped_day)
    if today.day <= clamped_day and today <= current_cutoff:
        return current_cutoff

    if today.month == 12:
        next_year, next_month = today.year + 1, 1
    else:
        next_year, next_month = today.year, today.month + 1
    return _clamped_month_date(next_year, next_month, clamped_day)


def recommend_best_card_today(
    cards: list[dict[str, Any]],
    today: date | None = None,
) -> list[CardGraceRanking]:
    """Rank active cards by longest interest-free grace period for a purchase made today."""
    ref_today = today if today is not None else date.today()
    rankings: list[CardGraceRanking] = []

    for card in cards:
        if not bool(card.get("is_active", 1)):
            continue

        stmt_day = max(1, min(31, int(card["statement_day"])))
        due_offset = max(0, int(card.get("due_day_offset", 10)))
        next_stmt = _next_statement_date(stmt_day, ref_today)
        next_due = next_stmt + timedelta(days=due_offset)
        grace_days = (next_due - ref_today).days

        card_id = str(card["id"])
        bank_key = str(card.get("bank_key", ""))
        bank_name = str(card.get("bank_name", bank_key))
        card_alias = str(card.get("card_alias", ""))
        last4_raw = card.get("last4")
        last4 = str(last4_raw) if last4_raw is not None else None
        avail_limit = max(0, int(card.get("available_limit_kurus") or 0))
        total_limit = max(0, int(card.get("total_limit_kurus") or 0))

        reason = (
            f"Hesap kesim {next_stmt.isoformat()}, son ödeme {next_due.isoformat()} "
            f"({grace_days} gün faizsiz vade)"
        )
        rankings.append(
            CardGraceRanking(
                card_id=card_id,
                bank_key=bank_key,
                bank_name=bank_name,
                card_alias=card_alias,
                last4=last4,
                statement_day=stmt_day,
                due_day_offset=due_offset,
                next_statement_date=next_stmt.isoformat(),
                next_due_date=next_due.isoformat(),
                grace_days=grace_days,
                available_limit_kurus=avail_limit,
                total_limit_kurus=total_limit,
                reason=reason,
            )
        )

    rankings.sort(
        key=lambda item: (
            -item.grace_days,
            -item.available_limit_kurus,
            item.card_id,
        )
    )
    return rankings
