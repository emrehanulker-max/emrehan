from __future__ import annotations

from dataclasses import dataclass
from typing import Any, Literal

from app.finance.calculator import simulate_monthly_interest_kurus

StrategyType = Literal["avalanche", "snowball", "nearest_due"]
_VALID_STRATEGIES: frozenset[str] = frozenset({"avalanche", "snowball", "nearest_due"})


@dataclass(frozen=True)
class CardAllocation:
    """Planned payment allocation and monthly interest impact for one statement."""

    statement_id: str
    card_id: str
    bank_key: str
    bank_name: str
    card_alias: str
    due_date: str | None
    remaining_debt_kurus: int
    remaining_min_kurus: int
    allocated_min_kurus: int
    allocated_extra_kurus: int
    allocated_total_kurus: int
    post_plan_unpaid_kurus: int
    monthly_interest_rate: float
    projected_monthly_interest_kurus: int
    baseline_min_only_interest_kurus: int
    interest_saved_kurus: int
    min_covered: bool


@dataclass(frozen=True)
class PaymentPlanResult:
    """Aggregate payment distribution across cards for a given monthly budget."""

    strategy: StrategyType
    budget_kurus: int
    total_remaining_debt_kurus: int
    total_required_min_kurus: int
    total_allocated_kurus: int
    unallocated_budget_kurus: int
    shortfall_kurus: int
    total_projected_monthly_interest_kurus: int
    total_baseline_min_only_interest_kurus: int
    total_interest_saved_kurus: int
    allocations: list[CardAllocation]


@dataclass
class _WorkingStatement:
    statement_id: str
    card_id: str
    bank_key: str
    bank_name: str
    card_alias: str
    due_date: str | None
    due_sort_key: str
    remaining_debt_kurus: int
    remaining_min_kurus: int
    contractual_rate: float
    overdue_rate: float
    allocated_min_kurus: int = 0
    allocated_extra_kurus: int = 0

    @property
    def above_min_kurus(self) -> int:
        return max(0, self.remaining_debt_kurus - self.allocated_min_kurus)

    @property
    def allocated_total_kurus(self) -> int:
        return self.allocated_min_kurus + self.allocated_extra_kurus


def _resolve_remaining_amounts(stmt: dict[str, Any]) -> tuple[int, int]:
    stmt_debt = max(0, int(stmt.get("statement_debt_kurus") or 0))
    paid = max(0, int(stmt.get("paid_amount_kurus") or 0))

    raw_rem_debt = stmt.get("remaining_statement_debt_kurus")
    if raw_rem_debt is not None:
        rem_debt = max(0, int(raw_rem_debt))
    else:
        rem_debt = max(0, stmt_debt - paid)

    min_payment = max(0, int(stmt.get("min_payment_kurus") or 0))
    raw_rem_min = stmt.get("remaining_min_payment_kurus")
    if raw_rem_min is not None:
        rem_min = min(rem_debt, max(0, int(raw_rem_min)))
    else:
        rem_min = min(rem_debt, max(0, min_payment - paid))

    return rem_debt, rem_min


def _surplus_sort_key(
    item: _WorkingStatement,
    strategy: StrategyType,
) -> tuple[Any, ...]:
    if strategy == "avalanche":
        return (
            -item.contractual_rate,
            -item.remaining_debt_kurus,
            item.due_sort_key,
            item.statement_id,
        )
    if strategy == "snowball":
        return (
            item.above_min_kurus,
            item.remaining_debt_kurus,
            -item.contractual_rate,
            item.statement_id,
        )
    return (
        item.due_sort_key,
        -item.contractual_rate,
        -item.remaining_debt_kurus,
        item.statement_id,
    )


def generate_payment_plan(
    statements: list[dict[str, Any]],
    budget_kurus: int,
    strategy: StrategyType,
    rules: dict[str, Any],
) -> PaymentPlanResult:
    """Allocate budget across unpaid statements: minimums first, then surplus by strategy."""
    if strategy not in _VALID_STRATEGIES:
        raise ValueError(
            f"Unsupported strategy {strategy!r}; expected one of {sorted(_VALID_STRATEGIES)}"
        )
    if budget_kurus < 0:
        raise ValueError("budget_kurus must be non-negative")

    default_contractual = float(rules.get("contractual_monthly_rate", 0.045))
    default_overdue = float(rules.get("overdue_monthly_rate", 0.048))
    kkdf_rate = float(rules.get("kkdf_rate", 0.15))
    bsmv_rate = float(rules.get("bsmv_rate", 0.15))

    working: list[_WorkingStatement] = []
    for stmt in statements:
        rem_debt, rem_min = _resolve_remaining_amounts(stmt)
        if rem_debt <= 0:
            continue

        raw_rate = stmt.get("monthly_interest_rate")
        c_rate = float(raw_rate) if raw_rate is not None else default_contractual
        raw_overdue = stmt.get("overdue_monthly_rate")
        o_rate = (
            float(raw_overdue)
            if raw_overdue is not None
            else max(c_rate, default_overdue)
        )
        due_raw = stmt.get("due_date")
        due_str = str(due_raw).strip() if isinstance(due_raw, str) and due_raw.strip() else None

        working.append(
            _WorkingStatement(
                statement_id=str(stmt.get("id") or stmt.get("statement_id") or ""),
                card_id=str(stmt["card_id"]),
                bank_key=str(stmt.get("bank_key") or ""),
                bank_name=str(stmt.get("bank_name") or stmt.get("bank_key") or ""),
                card_alias=str(stmt.get("card_alias") or ""),
                due_date=due_str,
                due_sort_key=due_str if due_str is not None else "9999-12-31",
                remaining_debt_kurus=rem_debt,
                remaining_min_kurus=rem_min,
                contractual_rate=c_rate,
                overdue_rate=o_rate,
            )
        )

    budget = int(budget_kurus)
    total_remaining_debt = sum(w.remaining_debt_kurus for w in working)
    total_required_min = sum(w.remaining_min_kurus for w in working)
    shortfall_kurus = max(0, total_required_min - budget)
    remaining_budget = budget

    # Step 1: Mandatory Minimum Protection (earliest due date, tie-break highest interest)
    min_order = sorted(
        working,
        key=lambda w: (
            w.due_sort_key,
            -w.contractual_rate,
            -w.remaining_debt_kurus,
            w.statement_id,
        ),
    )
    for item in min_order:
        if remaining_budget <= 0:
            break
        alloc_min = min(item.remaining_min_kurus, remaining_budget)
        item.allocated_min_kurus = alloc_min
        remaining_budget -= alloc_min

    # Step 2: Surplus Allocation by strategy
    surplus_order = sorted(working, key=lambda w: _surplus_sort_key(w, strategy))
    for item in surplus_order:
        if remaining_budget <= 0:
            break
        headroom = item.above_min_kurus
        if headroom <= 0:
            continue
        extra = min(headroom, remaining_budget)
        item.allocated_extra_kurus = extra
        remaining_budget -= extra

    # Step 3: Interest Impact
    display_order = min_order if shortfall_kurus > 0 else surplus_order
    allocations: list[CardAllocation] = []
    total_projected = 0
    total_baseline = 0

    for item in display_order:
        alloc_total = item.allocated_total_kurus
        post_unpaid = max(0, item.remaining_debt_kurus - alloc_total)
        post_unpaid_min = max(0, item.remaining_min_kurus - item.allocated_min_kurus)

        projected_sim = simulate_monthly_interest_kurus(
            unpaid_principal_kurus=post_unpaid,
            unpaid_min_kurus=post_unpaid_min,
            monthly_contractual_rate=item.contractual_rate,
            monthly_overdue_rate=item.overdue_rate,
            kkdf_rate=kkdf_rate,
            bsmv_rate=bsmv_rate,
        )
        baseline_unpaid = max(0, item.remaining_debt_kurus - item.remaining_min_kurus)
        baseline_sim = simulate_monthly_interest_kurus(
            unpaid_principal_kurus=baseline_unpaid,
            unpaid_min_kurus=0,
            monthly_contractual_rate=item.contractual_rate,
            monthly_overdue_rate=item.overdue_rate,
            kkdf_rate=kkdf_rate,
            bsmv_rate=bsmv_rate,
        )

        saved = baseline_sim.total_cost_kurus - projected_sim.total_cost_kurus
        total_projected += projected_sim.total_cost_kurus
        total_baseline += baseline_sim.total_cost_kurus

        allocations.append(
            CardAllocation(
                statement_id=item.statement_id,
                card_id=item.card_id,
                bank_key=item.bank_key,
                bank_name=item.bank_name,
                card_alias=item.card_alias,
                due_date=item.due_date,
                remaining_debt_kurus=item.remaining_debt_kurus,
                remaining_min_kurus=item.remaining_min_kurus,
                allocated_min_kurus=item.allocated_min_kurus,
                allocated_extra_kurus=item.allocated_extra_kurus,
                allocated_total_kurus=alloc_total,
                post_plan_unpaid_kurus=post_unpaid,
                monthly_interest_rate=item.contractual_rate,
                projected_monthly_interest_kurus=projected_sim.total_cost_kurus,
                baseline_min_only_interest_kurus=baseline_sim.total_cost_kurus,
                interest_saved_kurus=saved,
                min_covered=(item.allocated_min_kurus >= item.remaining_min_kurus),
            )
        )

    total_allocated = budget - remaining_budget
    return PaymentPlanResult(
        strategy=strategy,
        budget_kurus=budget,
        total_remaining_debt_kurus=total_remaining_debt,
        total_required_min_kurus=total_required_min,
        total_allocated_kurus=total_allocated,
        unallocated_budget_kurus=remaining_budget,
        shortfall_kurus=shortfall_kurus,
        total_projected_monthly_interest_kurus=total_projected,
        total_baseline_min_only_interest_kurus=total_baseline,
        total_interest_saved_kurus=total_baseline - total_projected,
        allocations=allocations,
    )
