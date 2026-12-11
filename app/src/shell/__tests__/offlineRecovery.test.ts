import { describe, expect, it, vi } from "vitest";
import {
  DEFAULT_FINANCE_RULES,
  buildOptimisticStatementReconciliation,
} from "../../domain/financeEngine";
import type { FinanceRules, Statement, StatementUpsertInput } from "../../domain/types";
import {
  ApiError,
  isNetworkLikeError,
  KartPilotApiClient,
} from "../../services/apiClient";
import { MemoryStorage, OfflineSyncStore } from "../../services/offlineStore";
import {
  executeWithConnectivityProbe,
  saveFinanceRulesWithStatus,
} from "../../services/connectivity";

function makeExistingStatement(overrides: Partial<Statement> = {}): Statement {
  return {
    id: "stmt-db-123",
    card_id: "card-garanti-1",
    period_key: "2026-12",
    currency: "TRY",
    statement_date: "2026-12-05",
    due_date: "2026-12-15",
    statement_debt_kurus: 1_000_000,
    remaining_statement_debt_kurus: 700_000,
    min_payment_kurus: 400_000,
    remaining_min_payment_kurus: 100_000,
    unbilled_spending_kurus: 120_000,
    paid_amount_kurus: 300_000,
    status: "unpaid",
    verification_status: "verified",
    ocr_audit_json: null,
    created_at: "2026-12-05T10:00:00Z",
    updated_at: "2026-12-08T12:00:00Z",
    ...overrides,
  };
}

describe("Fix Round 1 Regressions: Offline Reconciliation & Connectivity Recovery", () => {
  it("test_offline_statement_reconciliation_preserves_id_and_payments", async () => {
    const existing = makeExistingStatement();
    const cardMeta = {
      total_limit_kurus: 6_000_000,
      custom_min_ratio: null,
    };

    // 1. sync_remaining when bank screenshot shows remaining 700.000 kr as Dönem Borcu
    const syncRemainingInput: StatementUpsertInput = {
      card_id: existing.card_id,
      period_key: "2026-12",
      statement_date: "2026-12-05",
      due_date: "2026-12-15",
      statement_debt_kurus: 700_000,
      remaining_statement_debt_kurus: 700_000,
      min_payment_kurus: 400_000,
      remaining_min_payment_kurus: 100_000,
      unbilled_spending_kurus: 150_000,
      reconcile_mode: "sync_remaining",
    };

    const resSync = buildOptimisticStatementReconciliation({
      existing,
      input: syncRemainingInput,
      card: cardMeta,
      rules: DEFAULT_FINANCE_RULES,
      fallbackId: "should-not-use-fresh-uuid",
      nowIso: "2026-12-11T19:15:00Z",
    });

    expect(resSync.id).toBe("stmt-db-123");
    expect(resSync.statement_debt_kurus).toBe(1_000_000);
    expect(resSync.paid_amount_kurus).toBe(300_000);
    expect(resSync.remaining_statement_debt_kurus).toBe(700_000);
    expect(resSync.remaining_min_payment_kurus).toBe(100_000);
    expect(resSync.unbilled_spending_kurus).toBe(150_000);
    expect(resSync.status).toBe("unpaid");

    // 2. preserve_payments when bank screenshot shows original 1.000.000 kr statement debt
    const preserveInput: StatementUpsertInput = {
      card_id: existing.card_id,
      period_key: "2026-12",
      statement_date: "2026-12-05",
      due_date: "2026-12-15",
      statement_debt_kurus: 1_000_000,
      remaining_statement_debt_kurus: 700_000,
      min_payment_kurus: 400_000,
      reconcile_mode: "preserve_payments",
    };

    const resPreserve = buildOptimisticStatementReconciliation({
      existing,
      input: preserveInput,
      card: cardMeta,
      rules: DEFAULT_FINANCE_RULES,
      fallbackId: "should-not-use-fresh-uuid",
      nowIso: "2026-12-11T19:15:00Z",
    });

    expect(resPreserve.id).toBe("stmt-db-123");
    expect(resPreserve.statement_debt_kurus).toBe(1_000_000);
    expect(resPreserve.paid_amount_kurus).toBe(300_000);
    expect(resPreserve.remaining_statement_debt_kurus).toBe(700_000);

    // 3. replace mode still preserves existing DB statement ID while overwriting amounts
    const replaceInput: StatementUpsertInput = {
      card_id: existing.card_id,
      period_key: "2026-12",
      statement_date: "2026-12-05",
      due_date: "2026-12-15",
      statement_debt_kurus: 850_000,
      remaining_statement_debt_kurus: 850_000,
      min_payment_kurus: 340_000,
      remaining_min_payment_kurus: 340_000,
      reconcile_mode: "replace",
    };

    const resReplace = buildOptimisticStatementReconciliation({
      existing,
      input: replaceInput,
      card: cardMeta,
      rules: DEFAULT_FINANCE_RULES,
      fallbackId: "should-not-use-fresh-uuid",
      nowIso: "2026-12-11T19:15:00Z",
    });

    expect(resReplace.id).toBe("stmt-db-123");
    expect(resReplace.statement_debt_kurus).toBe(850_000);
    expect(resReplace.paid_amount_kurus).toBe(0);
    expect(resReplace.remaining_statement_debt_kurus).toBe(850_000);

    // 4. New statement offline scan + subsequent offline payment share the exact same ID
    const store = new OfflineSyncStore(new MemoryStorage());
    const newReconciled = buildOptimisticStatementReconciliation({
      existing: null,
      input: {
        card_id: "card-ziraat-1",
        period_key: "2026-12",
        statement_date: "2026-12-02",
        due_date: "2026-12-12",
        statement_debt_kurus: 500_000,
        remaining_statement_debt_kurus: 500_000,
        min_payment_kurus: null,
      },
      card: { total_limit_kurus: 4_000_000, custom_min_ratio: null },
      rules: DEFAULT_FINANCE_RULES,
      fallbackId: "stmt-new-uuid-1",
      nowIso: "2026-12-11T19:15:00Z",
    });

    expect(newReconciled.id).toBe("stmt-new-uuid-1");
    expect(newReconciled.min_payment_kurus).toBe(100_000); // 20% BDDK for <= 50k TL limit
    await store.enqueueMutation("upsert_statement", {
      id: newReconciled.id,
      card_id: newReconciled.card_id,
      period_key: newReconciled.period_key,
    });
    await store.enqueueMutation("record_payment", {
      id: "pay-1",
      card_id: newReconciled.card_id,
      statement_id: newReconciled.id,
      amount_kurus: 100_000,
    });

    const queued = await store.getPendingMutations();
    expect(queued).toHaveLength(2);
    expect(queued[0].payload.id).toBe("stmt-new-uuid-1");
    expect(queued[1].payload.statement_id).toBe("stmt-new-uuid-1");
  });

  it("test_connectivity_probe_recovers_from_offline_and_finance_rules_warn_when_unreachable", async () => {
    let onlineState = false;
    const onConnectivityChange = vi.fn((next: boolean) => {
      onlineState = next;
    });

    // Even when onlineState starts false, probe ALWAYS tries the server first and recovers!
    const recoveredResult = await executeWithConnectivityProbe({
      serverUrl: "http://192.168.1.44:8420",
      onConnectivityChange,
      runOnline: async () => ({ ok: true, source: "pi4" }),
      runOfflineFallback: async () => ({ ok: true, source: "offline" }),
    });

    expect(recoveredResult).toEqual({ ok: true, source: "pi4" });
    expect(onlineState).toBe(true);
    expect(onConnectivityChange).toHaveBeenCalledWith(true);

    // Network failure flips onlineState back to false and triggers offline fallback
    const fallbackResult = await executeWithConnectivityProbe({
      serverUrl: "http://192.168.1.44:8420",
      onConnectivityChange,
      runOnline: async () => {
        throw new ApiError(0, "Bağlantı zaman aşımı", { isNetworkError: true });
      },
      runOfflineFallback: async () => ({ ok: true, source: "offline" }),
    });

    expect(fallbackResult).toEqual({ ok: true, source: "offline" });
    expect(onlineState).toBe(false);

    // Non-network HTTP error (e.g. 422) means server IS online and must NOT fall back silently
    await expect(
      executeWithConnectivityProbe({
        serverUrl: "http://192.168.1.44:8420",
        onConnectivityChange,
        runOnline: async () => {
          throw new ApiError(422, "Geçersiz tarih");
        },
        runOfflineFallback: async () => ({ ok: true, source: "offline" }),
      }),
    ).rejects.toThrow("Geçersiz tarih");
    expect(onlineState).toBe(true);
    expect(isNetworkLikeError(new TypeError("Failed to fetch"))).toBe(true);

    // Finance rules update while Pi 4 is unreachable must NOT silently claim synced success
    const offlineClient = new KartPilotApiClient({
      serverUrl: "http://192.168.1.44:8420",
      authToken: "secret",
      fetchImpl: async () => {
        throw new TypeError("NetworkError when attempting to fetch resource.");
      },
    });
    const store = new OfflineSyncStore(new MemoryStorage());
    const patch: Partial<FinanceRules> = { contractual_monthly_rate: 0.049 };
    const offlineSaveRes = await saveFinanceRulesWithStatus({
      apiClient: offlineClient,
      offlineStore: store,
      currentRules: DEFAULT_FINANCE_RULES,
      patch,
      onConnectivityChange,
    });

    expect(offlineSaveRes.synced).toBe(false);
    expect(offlineSaveRes.warning).toMatch(/yerel önizleme|Pi 4/i);
    expect(onlineState).toBe(false);
    // Does not overwrite durable cached server rules while unsynced
    const persisted = await store.loadSnapshot();
    expect(persisted.financeRules.contractual_monthly_rate).toBe(
      DEFAULT_FINANCE_RULES.contractual_monthly_rate,
    );

    // When Pi 4 IS reachable, saves to server and updates snapshot cleanly
    const onlineClient = new KartPilotApiClient({
      serverUrl: "http://192.168.1.44:8420",
      authToken: "secret",
      fetchImpl: async () =>
        new Response(
          JSON.stringify({
            finance_rules: { ...DEFAULT_FINANCE_RULES, ...patch },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        ),
    });

    const onlineSaveRes = await saveFinanceRulesWithStatus({
      apiClient: onlineClient,
      offlineStore: store,
      currentRules: DEFAULT_FINANCE_RULES,
      patch,
      onConnectivityChange,
    });

    expect(onlineSaveRes.synced).toBe(true);
    expect(onlineSaveRes.rules.contractual_monthly_rate).toBe(0.049);
    expect(onlineState).toBe(true);
    expect((await store.loadSnapshot()).financeRules.contractual_monthly_rate).toBe(
      0.049,
    );
  });
});
