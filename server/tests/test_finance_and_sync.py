from __future__ import annotations

import contextlib
from datetime import date
from pathlib import Path
from typing import Any

import pytest
from fastapi.testclient import TestClient

from app.database import DEFAULT_FINANCE_RULES, Database
from app.finance.calculator import (
    CardGraceRanking,
    InterestSimulation,
    calculate_bddk_minimum_kurus,
    recommend_best_card_today,
    simulate_monthly_interest_kurus,
)
from app.finance.planner import PaymentPlanResult, generate_payment_plan
from app.main import create_app


def _clear_kartpilot_env(monkeypatch: pytest.MonkeyPatch) -> None:
    for key in (
        "KARTPILOT_DATA_DIR",
        "KARTPILOT_HOST",
        "KARTPILOT_PORT",
        "KARTPILOT_APP_TOKEN",
        "KARTPILOT_PUBLISH_SECRET",
        "KARTPILOT_PIN_HASH",
    ):
        monkeypatch.delenv(key, raising=False)


def test_bddk_minimum_and_interest_simulation() -> None:
    rules = dict(DEFAULT_FINANCE_RULES)

    # Low tier <= 50.000 TL (5.000.000 kurus) -> 20%
    min_low, ratio_low = calculate_bddk_minimum_kurus(
        debt_kurus=1_000_000,
        total_limit_kurus=4_000_000,
        rules=rules,
    )
    assert min_low == 200_000
    assert ratio_low == pytest.approx(0.20)

    # Exact threshold boundary (50.000 TL) -> still low tier 20%
    min_boundary, ratio_boundary = calculate_bddk_minimum_kurus(
        debt_kurus=1_000_000,
        total_limit_kurus=5_000_000,
        rules=rules,
    )
    assert min_boundary == 200_000
    assert ratio_boundary == pytest.approx(0.20)

    # High tier > 50.000 TL (80.000 TL) -> 40%
    min_high, ratio_high = calculate_bddk_minimum_kurus(
        debt_kurus=1_000_000,
        total_limit_kurus=8_000_000,
        rules=rules,
    )
    assert min_high == 400_000
    assert ratio_high == pytest.approx(0.40)

    # Custom ratio override + ROUND_HALF_UP precision + [0, debt] clamp
    min_custom, ratio_custom = calculate_bddk_minimum_kurus(
        debt_kurus=105,
        total_limit_kurus=8_000_000,
        rules=rules,
        custom_min_ratio=0.50,
    )
    assert min_custom == 53  # 52.5 rounded half-up -> 53
    assert ratio_custom == pytest.approx(0.50)

    min_clamped, _ = calculate_bddk_minimum_kurus(
        debt_kurus=50_000,
        total_limit_kurus=8_000_000,
        rules=rules,
        custom_min_ratio=1.5,
    )
    assert min_clamped == 50_000

    min_zero, _ = calculate_bddk_minimum_kurus(
        debt_kurus=0,
        total_limit_kurus=8_000_000,
        rules=rules,
    )
    assert min_zero == 0

    # Exact TR credit card interest formula:
    # 10.000 TL unpaid principal, 0 unpaid min, 4.5% contractual + 15% KKDF + 15% BSMV
    sim = simulate_monthly_interest_kurus(
        unpaid_principal_kurus=1_000_000,
        unpaid_min_kurus=0,
        monthly_contractual_rate=0.045,
        monthly_overdue_rate=0.048,
        kkdf_rate=0.15,
        bsmv_rate=0.15,
    )
    assert isinstance(sim, InterestSimulation)
    assert sim.contractual_base_kurus == 1_000_000
    assert sim.overdue_base_kurus == 0
    assert sim.base_interest_kurus == 45_000
    assert sim.kkdf_kurus == 6_750
    assert sim.bsmv_kurus == 6_750
    assert sim.total_cost_kurus == 58_500

    # Split overdue (4.8%) + contractual (4.5%)
    sim_overdue = simulate_monthly_interest_kurus(
        unpaid_principal_kurus=1_000_000,
        unpaid_min_kurus=400_000,
        monthly_contractual_rate=0.045,
        monthly_overdue_rate=0.048,
        kkdf_rate=0.15,
        bsmv_rate=0.15,
    )
    assert sim_overdue.overdue_base_kurus == 400_000
    assert sim_overdue.contractual_base_kurus == 600_000
    assert sim_overdue.base_interest_kurus == 46_200
    assert sim_overdue.kkdf_kurus == 6_930
    assert sim_overdue.bsmv_kurus == 6_930
    assert sim_overdue.total_cost_kurus == 60_060


def test_best_card_today_ranks_longest_grace_period_first() -> None:
    cards: list[dict[str, Any]] = [
        {
            "id": "card-yesterday",
            "bank_key": "garanti",
            "bank_name": "Garanti BBVA",
            "card_alias": "Bonus Platinum",
            "last4": "1111",
            "statement_day": 10,
            "due_day_offset": 10,
            "available_limit_kurus": 4_000_000,
            "total_limit_kurus": 10_000_000,
            "is_active": 1,
        },
        {
            "id": "card-tomorrow",
            "bank_key": "denizbank",
            "bank_name": "DenizBank",
            "card_alias": "DenizBonus",
            "last4": "2222",
            "statement_day": 12,
            "due_day_offset": 10,
            "available_limit_kurus": 5_000_000,
            "total_limit_kurus": 8_000_000,
            "is_active": 1,
        },
        {
            "id": "card-today",
            "bank_key": "ziraat",
            "bank_name": "Ziraat Bankası",
            "card_alias": "Bankkart",
            "last4": "3333",
            "statement_day": 11,
            "due_day_offset": 10,
            "available_limit_kurus": 6_000_000,
            "total_limit_kurus": 8_000_000,
            "is_active": 1,
        },
        {
            "id": "card-inactive",
            "bank_key": "isbank",
            "bank_name": "İş Bankası",
            "card_alias": "Maximum",
            "last4": "4444",
            "statement_day": 10,
            "due_day_offset": 15,
            "available_limit_kurus": 9_000_000,
            "total_limit_kurus": 9_000_000,
            "is_active": 0,
        },
    ]

    ranked = recommend_best_card_today(cards, today=date(2026, 12, 11))
    assert len(ranked) == 3
    assert all(isinstance(item, CardGraceRanking) for item in ranked)
    assert [item.card_id for item in ranked] == [
        "card-yesterday",
        "card-tomorrow",
        "card-today",
    ]
    assert ranked[0].next_statement_date == "2027-01-10"
    assert ranked[0].next_due_date == "2027-01-20"
    assert ranked[0].grace_days == 40
    assert ranked[1].next_statement_date == "2026-12-12"
    assert ranked[1].grace_days == 11
    assert ranked[2].next_statement_date == "2026-12-11"
    assert ranked[2].grace_days == 10

    # February & 30-day month clamping edge cases (leap vs non-leap)
    feb_cards = [
        {
            "id": "card-31",
            "bank_key": "garanti",
            "bank_name": "Garanti BBVA",
            "card_alias": "Day31",
            "statement_day": 31,
            "due_day_offset": 10,
            "available_limit_kurus": 1_000_000,
            "total_limit_kurus": 1_000_000,
            "is_active": 1,
        },
        {
            "id": "card-30",
            "bank_key": "ziraat",
            "bank_name": "Ziraat Bankası",
            "card_alias": "Day30",
            "statement_day": 30,
            "due_day_offset": 10,
            "available_limit_kurus": 1_000_000,
            "total_limit_kurus": 1_000_000,
            "is_active": 1,
        },
    ]

    # Non-leap Feb 2026: statement_day=31 clamps to Feb 28; Jan 31 with statement_day=30 rolls to Feb 28
    feb_non_leap = recommend_best_card_today(feb_cards, today=date(2026, 2, 1))
    assert feb_non_leap[0].next_statement_date == "2026-02-28"
    assert feb_non_leap[0].next_due_date == "2026-03-10"
    assert feb_non_leap[0].grace_days == 37

    jan31_roll = recommend_best_card_today([feb_cards[1]], today=date(2026, 1, 31))
    assert jan31_roll[0].next_statement_date == "2026-02-28"

    # Leap Feb 2024: statement_day=31 clamps to Feb 29
    feb_leap = recommend_best_card_today([feb_cards[0]], today=date(2024, 2, 1))
    assert feb_leap[0].next_statement_date == "2024-02-29"
    assert feb_leap[0].next_due_date == "2024-03-10"
    assert feb_leap[0].grace_days == 38


def test_payment_planner_covers_all_minimums_first_then_strategy() -> None:
    rules = dict(DEFAULT_FINANCE_RULES)
    statements = [
        {
            "id": "stmt-deniz",
            "card_id": "card-deniz",
            "bank_key": "denizbank",
            "bank_name": "DenizBank",
            "card_alias": "DenizBonus",
            "due_date": "2026-12-20",
            "statement_debt_kurus": 1_500_000,
            "min_payment_kurus": 300_000,
            "paid_amount_kurus": 0,
            "monthly_interest_rate": 0.045,
        },
        {
            "id": "stmt-ziraat",
            "card_id": "card-ziraat",
            "bank_key": "ziraat",
            "bank_name": "Ziraat Bankası",
            "card_alias": "Bankkart",
            "due_date": "2026-12-15",
            "statement_debt_kurus": 600_000,
            "min_payment_kurus": 200_000,
            "paid_amount_kurus": 0,
            "monthly_interest_rate": 0.040,
        },
        {
            "id": "stmt-garanti",
            "card_id": "card-garanti",
            "bank_key": "garanti",
            "bank_name": "Garanti BBVA",
            "card_alias": "Bonus",
            "due_date": "2026-12-25",
            "statement_debt_kurus": 2_000_000,
            "min_payment_kurus": 500_000,
            "paid_amount_kurus": 0,
            "monthly_interest_rate": 0.055,
        },
    ]

    # Total minimums = 300k + 200k + 500k = 1_000_000; surplus = 400_000
    avalanche_plan = generate_payment_plan(
        statements, budget_kurus=1_400_000, strategy="avalanche", rules=rules
    )
    assert isinstance(avalanche_plan, PaymentPlanResult)
    assert avalanche_plan.shortfall_kurus == 0
    assert avalanche_plan.total_required_min_kurus == 1_000_000
    assert avalanche_plan.total_allocated_kurus == 1_400_000
    av_by_card = {a.card_id: a for a in avalanche_plan.allocations}
    assert all(a.min_covered is True for a in avalanche_plan.allocations)
    assert av_by_card["card-garanti"].allocated_min_kurus == 500_000
    assert av_by_card["card-garanti"].allocated_extra_kurus == 400_000
    assert av_by_card["card-deniz"].allocated_extra_kurus == 0
    assert av_by_card["card-ziraat"].allocated_extra_kurus == 0
    assert avalanche_plan.total_interest_saved_kurus > 0
    assert (
        avalanche_plan.total_projected_monthly_interest_kurus
        < avalanche_plan.total_baseline_min_only_interest_kurus
    )

    # Snowball clears smallest above-min card (Ziraat: 600k - 200k = 400k -> paid in full!)
    snowball_plan = generate_payment_plan(
        statements, budget_kurus=1_400_000, strategy="snowball", rules=rules
    )
    sb_by_card = {a.card_id: a for a in snowball_plan.allocations}
    assert sb_by_card["card-ziraat"].allocated_extra_kurus == 400_000
    assert sb_by_card["card-ziraat"].post_plan_unpaid_kurus == 0
    assert sb_by_card["card-garanti"].allocated_extra_kurus == 0

    # Nearest due puts surplus into earliest due date (Ziraat 2026-12-15)
    nearest_plan = generate_payment_plan(
        statements, budget_kurus=1_400_000, strategy="nearest_due", rules=rules
    )
    nd_by_card = {a.card_id: a for a in nearest_plan.allocations}
    assert nd_by_card["card-ziraat"].allocated_extra_kurus == 400_000

    # Tight budget < total minimums: allocates greedily by earliest due date and flags shortfall
    tight_plan = generate_payment_plan(
        statements, budget_kurus=600_000, strategy="avalanche", rules=rules
    )
    assert tight_plan.shortfall_kurus == 400_000
    assert tight_plan.total_allocated_kurus == 600_000
    tight_by_card = {a.card_id: a for a in tight_plan.allocations}
    # Earliest due Ziraat (2026-12-15, min 200k) covered first, then DenizBank (2026-12-20, min 300k),
    # then remaining 100k goes to Garanti (2026-12-25, min 500k)
    assert tight_by_card["card-ziraat"].allocated_min_kurus == 200_000
    assert tight_by_card["card-ziraat"].min_covered is True
    assert tight_by_card["card-deniz"].allocated_min_kurus == 300_000
    assert tight_by_card["card-deniz"].min_covered is True
    assert tight_by_card["card-garanti"].allocated_min_kurus == 100_000
    assert tight_by_card["card-garanti"].min_covered is False


def test_rescan_remaining_debt_does_not_double_count_payments(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _clear_kartpilot_env(monkeypatch)
    app = create_app(data_dir=tmp_path)
    headers = {"X-Auth-Token": app.state.settings.app_token}

    with TestClient(app) as client:
        card_resp = client.post(
            "/api/v1/cards",
            headers=headers,
            json={
                "bank_key": "garanti",
                "card_alias": "Bonus Platinum",
                "last4": "4567",
                "total_limit_kurus": 10_000_000,
                "available_limit_kurus": 8_000_000,
                "statement_day": 5,
                "due_day_offset": 10,
            },
        )
        assert card_resp.status_code == 200
        card_id = card_resp.json()["id"]

        stmt_resp = client.post(
            "/api/v1/statements",
            headers=headers,
            json={
                "card_id": card_id,
                "period_key": "2026-12",
                "statement_date": "2026-12-05",
                "due_date": "2026-12-15",
                "statement_debt_kurus": 2_000_000,
                "min_payment_kurus": 800_000,
                "unbilled_spending_kurus": 250_000,
            },
        )
        assert stmt_resp.status_code == 200
        stmt_body = stmt_resp.json()
        assert stmt_body["statement_debt_kurus"] == 2_000_000
        assert stmt_body["remaining_statement_debt_kurus"] == 2_000_000
        assert stmt_body["remaining_min_payment_kurus"] == 800_000
        assert stmt_body["paid_amount_kurus"] == 0
        assert stmt_body["status"] == "unpaid"
        stmt_id = stmt_body["id"]

        # Record partial payment of 500.000 kurus (5.000 TL)
        pay_resp = client.post(
            "/api/v1/payments",
            headers=headers,
            json={
                "card_id": card_id,
                "statement_id": stmt_id,
                "amount_kurus": 500_000,
                "note": "İlk kısmi ödeme",
            },
        )
        assert pay_resp.status_code == 200
        after_pay = pay_resp.json()["statement"]
        assert after_pay["paid_amount_kurus"] == 500_000
        assert after_pay["remaining_statement_debt_kurus"] == 1_500_000
        assert after_pay["remaining_min_payment_kurus"] == 300_000
        assert after_pay["status"] == "unpaid"

        # Re-scan statement submitting remaining_statement_debt_kurus=1_500_000 WITHOUT statement_debt_kurus
        rescan_1 = client.post(
            "/api/v1/statements",
            headers=headers,
            json={
                "card_id": card_id,
                "period_key": "2026-12",
                "remaining_statement_debt_kurus": 1_500_000,
                "reconcile_mode": "sync_remaining",
            },
        )
        assert rescan_1.status_code == 200
        b1 = rescan_1.json()
        assert b1["id"] == stmt_id
        assert b1["statement_debt_kurus"] == 2_000_000
        assert b1["paid_amount_kurus"] == 500_000
        assert b1["remaining_statement_debt_kurus"] == 1_500_000
        assert b1["remaining_min_payment_kurus"] == 300_000
        assert b1["status"] == "unpaid"

        # Re-scan submitting BOTH statement_debt_kurus=2_000_000 AND remaining_statement_debt_kurus=1_500_000
        rescan_2 = client.post(
            "/api/v1/statements",
            headers=headers,
            json={
                "card_id": card_id,
                "period_key": "2026-12",
                "statement_debt_kurus": 2_000_000,
                "remaining_statement_debt_kurus": 1_500_000,
                "reconcile_mode": "sync_remaining",
            },
        )
        assert rescan_2.status_code == 200
        b2 = rescan_2.json()
        assert b2["statement_debt_kurus"] == 2_000_000
        assert b2["paid_amount_kurus"] == 500_000
        assert b2["remaining_statement_debt_kurus"] == 1_500_000

        # Re-scan when another 400.000 kurus was paid externally in bank app (remaining=1_100_000)
        rescan_3 = client.post(
            "/api/v1/statements",
            headers=headers,
            json={
                "card_id": card_id,
                "period_key": "2026-12",
                "remaining_statement_debt_kurus": 1_100_000,
                "reconcile_mode": "sync_remaining",
            },
        )
        assert rescan_3.status_code == 200
        b3 = rescan_3.json()
        assert b3["statement_debt_kurus"] == 2_000_000
        assert b3["paid_amount_kurus"] == 900_000
        assert b3["remaining_statement_debt_kurus"] == 1_100_000
        assert b3["remaining_min_payment_kurus"] == 0
        assert b3["status"] == "min_paid"

        # Final re-scan when remaining reaches 0 -> paid
        rescan_4 = client.post(
            "/api/v1/statements",
            headers=headers,
            json={
                "card_id": card_id,
                "period_key": "2026-12",
                "remaining_statement_debt_kurus": 0,
                "reconcile_mode": "sync_remaining",
            },
        )
        assert rescan_4.status_code == 200
        b4 = rescan_4.json()
        assert b4["statement_debt_kurus"] == 2_000_000
        assert b4["paid_amount_kurus"] == 2_000_000
        assert b4["remaining_statement_debt_kurus"] == 0
        assert b4["status"] == "paid"


def test_idempotent_offline_sync_replays_once(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _clear_kartpilot_env(monkeypatch)
    app = create_app(data_dir=tmp_path)
    headers = {"X-Auth-Token": app.state.settings.app_token}
    db: Database = app.state.db

    with TestClient(app) as client:
        seed_resp = client.post(
            "/api/v1/sync",
            headers=headers,
            json={
                "mutations": [
                    {
                        "client_mutation_id": "mut-card-1",
                        "mutation_type": "upsert_card",
                        "payload": {
                            "id": "card-sync-1",
                            "bank_key": "ziraat",
                            "card_alias": "Bankkart Combo",
                            "total_limit_kurus": 8_000_000,
                            "available_limit_kurus": 6_000_000,
                            "statement_day": 5,
                            "due_day_offset": 10,
                        },
                    },
                    {
                        "client_mutation_id": "mut-stmt-1",
                        "mutation_type": "upsert_statement",
                        "payload": {
                            "id": "stmt-sync-1",
                            "card_id": "card-sync-1",
                            "period_key": "2026-12",
                            "statement_date": "2026-12-05",
                            "due_date": "2026-12-15",
                            "statement_debt_kurus": 1_200_000,
                            "min_payment_kurus": 480_000,
                        },
                    },
                ]
            },
        )
        assert seed_resp.status_code == 200
        seed_body = seed_resp.json()
        assert [r["already_applied"] for r in seed_body["results"]] == [False, False]

        payment_batch = {
            "mutations": [
                {
                    "client_mutation_id": "mut-pay-unique-1",
                    "mutation_type": "record_payment",
                    "payload": {
                        "card_id": "card-sync-1",
                        "statement_id": "stmt-sync-1",
                        "amount_kurus": 300_000,
                        "note": "Çevrimdışı ödeme",
                    },
                }
            ]
        }

        first = client.post("/api/v1/sync", headers=headers, json=payment_batch)
        assert first.status_code == 200
        first_body = first.json()
        assert len(first_body["results"]) == 1
        assert first_body["results"][0]["already_applied"] is False
        assert first_body["results"][0]["result"]["statement"]["paid_amount_kurus"] == 300_000
        assert first_body["snapshot"]["statements"][0]["remaining_statement_debt_kurus"] == 900_000

        # Replay exact same mutation ID a second time AND test intra-batch dup + error isolation
        second = client.post(
            "/api/v1/sync",
            headers=headers,
            json={
                "mutations": [
                    *payment_batch["mutations"],
                    *payment_batch["mutations"],
                    {
                        "client_mutation_id": "mut-bad-card-ref",
                        "mutation_type": "record_payment",
                        "payload": {
                            "card_id": "nonexistent-card",
                            "amount_kurus": 10_000,
                        },
                    },
                ]
            },
        )
        assert second.status_code == 200
        second_body = second.json()
        assert len(second_body["results"]) == 3
        assert second_body["results"][0]["already_applied"] is True
        assert second_body["results"][1]["already_applied"] is True
        assert second_body["results"][2]["status"] == "error"
        assert second_body["results"][2]["already_applied"] is False
        assert second_body["results"][0]["result"]["statement"]["paid_amount_kurus"] == 300_000
        assert second_body["snapshot"]["statements"][0]["paid_amount_kurus"] == 300_000
        assert second_body["snapshot"]["statements"][0]["remaining_statement_debt_kurus"] == 900_000
        assert len(second_body["snapshot"]["payments"]) == 1

    with contextlib.closing(db.connect()) as conn:
        payment_count = conn.execute(
            "SELECT COUNT(*) FROM payments WHERE statement_id = ?",
            ("stmt-sync-1",),
        ).fetchone()[0]
        assert payment_count == 1
        failed_recorded = conn.execute(
            "SELECT COUNT(*) FROM sync_mutations WHERE client_mutation_id = ?",
            ("mut-bad-card-ref",),
        ).fetchone()[0]
        assert failed_recorded == 0


def test_create_app_wires_all_routers_and_health(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _clear_kartpilot_env(monkeypatch)
    app = create_app(data_dir=tmp_path)
    token = app.state.settings.app_token
    headers = {"X-Auth-Token": token}

    with TestClient(app) as client:
        # Unauthenticated /health works
        health = client.get("/health")
        assert health.status_code == 200
        assert health.json() == {
            "status": "ok",
            "service": "kartpilot-server",
            "version": "1.0.0",
        }

        # Auth enforcement across all wired routers
        assert client.get("/api/v1/dashboard").status_code == 401
        assert client.get("/updates/manifest.json").status_code == 401
        assert client.post("/api/v1/ocr/analyze").status_code == 401
        assert client.get("/api/v1/cards").status_code == 401
        assert client.get("/api/v1/settings").status_code == 401

        # Authenticated router checks
        assert client.get("/updates/manifest.json", headers=headers).status_code == 404
        assert client.post("/api/v1/ocr/analyze", headers=headers).status_code == 400

        # CORS preflight exposes Range & update headers
        preflight = client.options(
            "/updates/packages/sha256/abc/main.ios.jsbundle",
            headers={
                "Origin": "http://localhost:5173",
                "Access-Control-Request-Method": "GET",
                "Access-Control-Request-Headers": "X-Auth-Token, Range",
            },
        )
        assert preflight.status_code in (200, 204)
        allow_headers = preflight.headers.get("access-control-allow-headers", "").lower()
        assert "x-auth-token" in allow_headers or "*" in allow_headers

        # Cards CRUD & invalid bank_key rejection
        bad_bank = client.post(
            "/api/v1/cards",
            headers=headers,
            json={"bank_key": "unknown_bank", "card_alias": "Bad", "statement_day": 10},
        )
        assert bad_bank.status_code in (400, 422)

        c1 = client.post(
            "/api/v1/cards",
            headers=headers,
            json={
                "bank_key": "denizbank",
                "card_alias": "DenizBonus",
                "last4": "9012",
                "total_limit_kurus": 4_000_000,
                "available_limit_kurus": 2_500_000,
                "statement_day": 10,
                "due_day_offset": 10,
            },
        )
        assert c1.status_code == 200
        card_id = c1.json()["id"]

        patched = client.patch(
            f"/api/v1/cards/{card_id}",
            headers=headers,
            json={"available_limit_kurus": 3_000_000, "last4": None},
        )
        assert patched.status_code == 200
        assert patched.json()["available_limit_kurus"] == 3_000_000
        assert patched.json()["last4"] is None

        bad_patch = client.patch(
            f"/api/v1/cards/{card_id}",
            headers=headers,
            json={"statement_day": None},
        )
        assert bad_patch.status_code == 400

        # Statement + Dashboard + Plans + Settings
        s1 = client.post(
            "/api/v1/statements",
            headers=headers,
            json={
                "card_id": card_id,
                "period_key": "2026-12",
                "statement_date": "2026-12-10",
                "due_date": "2026-12-20",
                "statement_debt_kurus": 1_000_000,
                "min_payment_kurus": 200_000,
                "unbilled_spending_kurus": 150_000,
            },
        )
        assert s1.status_code == 200

        dash = client.get("/api/v1/dashboard?today=2026-12-11", headers=headers)
        assert dash.status_code == 200
        dash_body = dash.json()
        assert dash_body["total_unpaid_debt_kurus"] == 1_000_000
        assert dash_body["total_required_min_kurus"] == 200_000
        assert dash_body["total_unbilled_spending_kurus"] == 150_000
        assert dash_body["best_card_today"][0]["card_id"] == card_id
        assert dash_body["upcoming_due_countdowns"][0]["days_remaining"] == 9

        plan = client.post(
            "/api/v1/plans/generate",
            headers=headers,
            json={"budget_kurus": 600_000, "strategy": "avalanche"},
        )
        assert plan.status_code == 200
        assert plan.json()["total_allocated_kurus"] == 600_000

        sim = client.post(
            "/api/v1/plans/simulate-interest",
            headers=headers,
            json={"unpaid_principal_kurus": 1_000_000, "unpaid_min_kurus": 0},
        )
        assert sim.status_code == 200
        assert sim.json()["total_cost_kurus"] == 58_500

        rules_put = client.put(
            "/api/v1/settings/finance-rules",
            headers=headers,
            json={"contractual_monthly_rate": 0.042},
        )
        assert rules_put.status_code == 200
        assert rules_put.json()["finance_rules"]["contractual_monthly_rate"] == pytest.approx(0.042)

        settings_get = client.get("/api/v1/settings", headers=headers)
        assert settings_get.status_code == 200
        assert settings_get.json()["finance_rules"]["contractual_monthly_rate"] == pytest.approx(0.042)

        # Delete statement and card
        assert client.delete(f"/api/v1/statements/{s1.json()['id']}", headers=headers).status_code == 200
        assert client.delete(f"/api/v1/cards/{card_id}", headers=headers).status_code == 200
        assert client.get("/api/v1/cards", headers=headers).json()["cards"] == []

    # Verify Pi 4 packaging files exist strictly under server/ with LF line endings and zero android refs
    server_root = Path(__file__).resolve().parent.parent
    dockerfile = server_root / "Dockerfile"
    start_pi = server_root / "start-pi.sh"
    service_example = server_root / "docs" / "kartpilot.service.example"
    for p in (dockerfile, start_pi, service_example):
        assert p.is_file()
        raw_bytes = p.read_bytes()
        assert b"\r\n" not in raw_bytes, f"{p.name} must use LF line endings for Linux/Pi 4"
        text = raw_bytes.decode("utf-8")
        assert "android" not in text.lower()
        assert ".apk" not in text.lower()

    docker_text = dockerfile.read_text(encoding="utf-8")
    assert "python:3.12-slim" in docker_text
    assert "libgl1" in docker_text
    assert "libglib2.0-0" in docker_text
    assert "--factory" in docker_text

    start_pi_text = start_pi.read_text(encoding="utf-8")
    assert "app.main:create_app" in start_pi_text
    assert "--factory" in start_pi_text
    assert "8420" in start_pi_text
