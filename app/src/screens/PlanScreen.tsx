import React, { useEffect, useMemo, useState } from "react";
import {
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from "react-native";
import {
  formatTryKurus,
  generatePaymentPlan,
  simulateMonthlyInterestKurus,
} from "../domain/financeEngine";
import type {
  Card,
  FinanceRules,
  PaymentCreateInput,
  PaymentPlanResult,
  PaymentStrategy,
  Statement,
} from "../domain/types";
import { isNetworkLikeError, type KartPilotApiClient } from "../services/apiClient";
import { executeWithConnectivityProbe } from "../services/connectivity";
import type { OfflineSnapshot, OfflineSyncStore } from "../services/offlineStore";
import {
  TABULAR_NUMS,
  formatIsoDateShortTr,
  formatKurusForInput,
  getBankPalette,
  parseManualMoneyToKurus,
  triggerHaptic,
  type ThemeTokens,
} from "../theme/tokens";

export interface PlanScreenProps {
  theme: ThemeTokens;
  cards: readonly Card[];
  statements: readonly Statement[];
  financeRules: FinanceRules;
  apiClient: KartPilotApiClient;
  offlineStore: OfflineSyncStore;
  onRefresh: () => Promise<void>;
  onConnectivityChange: (online: boolean) => void;
  onUpsertLocalSnapshot: (
    updater: (prev: OfflineSnapshot) => OfflineSnapshot,
  ) => Promise<void>;
}

const STRATEGIES: ReadonlyArray<{ key: PaymentStrategy; label: string; hint: string }> = [
  { key: "avalanche", label: "En Az Faiz", hint: "Yüksek faizli kartlara öncelik" },
  { key: "snowball", label: "Küçük Kartı Kapat", hint: "En düşük kalan bakiyeyi bitir" },
  { key: "nearest_due", label: "En Yakın Vade", hint: "Son ödeme tarihine göre dağıt" },
];

export const PlanScreen: React.FC<PlanScreenProps> = ({
  theme,
  cards,
  statements,
  financeRules,
  apiClient,
  offlineStore,
  onRefresh,
  onConnectivityChange,
  onUpsertLocalSnapshot,
}) => {
  const unpaidStatements = useMemo(() => {
    const cardsById = new Map(cards.map((c) => [c.id, c]));
    return statements
      .filter((s) => s.status !== "paid" && s.remaining_statement_debt_kurus > 0)
      .map((s) => {
        const card = cardsById.get(s.card_id);
        return {
          ...s,
          bank_key: card?.bank_key ?? "denizbank",
          bank_name: card?.bank_name ?? "Kredi Kartı",
          card_alias: card?.card_alias ?? "",
          monthly_interest_rate: card?.monthly_interest_rate ?? null,
        };
      });
  }, [cards, statements]);

  const totalDebtKurus = useMemo(
    () =>
      unpaidStatements.reduce((s, st) => s + st.remaining_statement_debt_kurus, 0),
    [unpaidStatements],
  );
  const totalMinKurus = useMemo(
    () => unpaidStatements.reduce((s, st) => s + st.remaining_min_payment_kurus, 0),
    [unpaidStatements],
  );

  const [budgetText, setBudgetText] = useState<string>(() =>
    formatKurusForInput(Math.max(totalMinKurus, 35_000_00)),
  );
  const [strategy, setStrategy] = useState<PaymentStrategy>("avalanche");
  const [serverPlan, setServerPlan] = useState<PaymentPlanResult | null>(null);
  const [payingStmtId, setPayingStmtId] = useState<string | null>(null);
  const [paidFeedback, setPaidFeedback] = useState<string | null>(null);

  // Interest simulator inputs
  const [simPrincipalText, setSimPrincipalText] = useState<string>(() =>
    formatKurusForInput(Math.max(0, totalDebtKurus - totalMinKurus)),
  );
  const [simUnpaidMinText, setSimUnpaidMinText] = useState<string>("0,00");

  useEffect(() => {
    if (totalDebtKurus > 0 && simPrincipalText === "0,00") {
      setSimPrincipalText(
        formatKurusForInput(Math.max(0, totalDebtKurus - totalMinKurus)),
      );
    }
  }, [totalDebtKurus, totalMinKurus, simPrincipalText]);

  const budgetKurus = useMemo(
    () => parseManualMoneyToKurus(budgetText) ?? 0,
    [budgetText],
  );

  const localPlan = useMemo(
    () =>
      generatePaymentPlan(
        unpaidStatements,
        Math.max(0, budgetKurus),
        strategy,
        financeRules,
      ),
    [unpaidStatements, budgetKurus, strategy, financeRules],
  );

  useEffect(() => {
    if (unpaidStatements.length === 0 || !apiClient.serverUrl.trim()) {
      setServerPlan(null);
      return;
    }
    let cancelled = false;
    const timer = setTimeout(() => {
      void apiClient
        .generatePlan({ budget_kurus: Math.max(0, budgetKurus), strategy })
        .then((res) => {
          if (!cancelled) {
            onConnectivityChange(true);
            setServerPlan(res);
          }
        })
        .catch((err) => {
          if (!cancelled) {
            if (isNetworkLikeError(err)) {
              onConnectivityChange(false);
            }
            setServerPlan(null);
          }
        });
    }, 220);

    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [
    apiClient,
    budgetKurus,
    onConnectivityChange,
    strategy,
    totalDebtKurus,
    totalMinKurus,
    unpaidStatements.length,
  ]);

  const plan = serverPlan ?? localPlan;

  const simPrincipalKurus = parseManualMoneyToKurus(simPrincipalText) ?? 0;
  const simUnpaidMinKurus = parseManualMoneyToKurus(simUnpaidMinText) ?? 0;
  const interestSim = useMemo(
    () =>
      simulateMonthlyInterestKurus(
        simPrincipalKurus,
        simUnpaidMinKurus,
        financeRules.contractual_monthly_rate,
        financeRules.overdue_monthly_rate,
        financeRules.kkdf_rate,
        financeRules.bsmv_rate,
      ),
    [simPrincipalKurus, simUnpaidMinKurus, financeRules],
  );

  const handleMarkPaid = async (
    cardId: string,
    statementId: string,
    amountKurus: number,
    cardLabel: string,
  ) => {
    if (amountKurus <= 0) return;
    setPayingStmtId(statementId);
    setPaidFeedback(null);

    const paymentId =
      globalThis.crypto && typeof globalThis.crypto.randomUUID === "function"
        ? globalThis.crypto.randomUUID()
        : `pay-${Date.now().toString(36)}`;
    const input: PaymentCreateInput = {
      id: paymentId,
      card_id: cardId,
      statement_id: statementId,
      amount_kurus: amountKurus,
      paid_at: new Date().toISOString(),
      note: `Ödeme Planı (${strategy})`,
    };

    try {
      const savedOnline = await executeWithConnectivityProbe({
        serverUrl: apiClient.serverUrl,
        onConnectivityChange,
        runOnline: async () => {
          await apiClient.recordPayment(input);
          await onRefresh();
          return true;
        },
        runOfflineFallback: async () => {
          await offlineStore.enqueueMutation(
            "record_payment",
            input as unknown as Record<string, unknown>,
          );
          const nowIso = new Date().toISOString();
          await onUpsertLocalSnapshot((prev) => ({
            ...prev,
            statements: prev.statements.map((stmt) => {
              if (stmt.id !== statementId) return stmt;
              const newPaid = stmt.paid_amount_kurus + amountKurus;
              const newRem = Math.max(
                0,
                stmt.remaining_statement_debt_kurus - amountKurus,
              );
              const newRemMin = Math.min(
                newRem,
                Math.max(0, stmt.remaining_min_payment_kurus - amountKurus),
              );
              const newStatus =
                newRem <= 0 ? "paid" : newRemMin <= 0 ? "min_paid" : "unpaid";
              return {
                ...stmt,
                paid_amount_kurus: newPaid,
                remaining_statement_debt_kurus: newRem,
                remaining_min_payment_kurus: newRemMin,
                status: newStatus,
                updated_at: nowIso,
              };
            }),
            payments: [
              {
                id: paymentId,
                statement_id: statementId,
                card_id: cardId,
                amount_kurus: amountKurus,
                paid_at: input.paid_at ?? nowIso,
                note: input.note ?? null,
                created_at: nowIso,
              },
              ...prev.payments,
            ],
          }));
          return false;
        },
      });

      triggerHaptic("success");
      setPaidFeedback(
        savedOnline
          ? `${cardLabel} için ${formatTryKurus(amountKurus)} ödeme kaydedildi.`
          : `${cardLabel} için ${formatTryKurus(amountKurus)} ödeme çevrimdışı kuyruğa kaydedildi.`,
      );
    } catch (err) {
      triggerHaptic("error");
      setPaidFeedback(
        err instanceof Error ? err.message : "Ödeme kaydedilemedi.",
      );
    } finally {
      setPayingStmtId(null);
    }
  };

  return (
    <ScrollView
      style={[styles.screen, { backgroundColor: theme.background }]}
      contentContainerStyle={styles.content}
    >
      <Text style={[styles.title, { color: theme.text }]}>Ödeme Planı</Text>
      <Text style={[styles.subtitle, { color: theme.textSecondary }]}>
        Önce tüm asgari ödemeler güvenceye alınır; artan bütçe seçtiğiniz stratejiye göre dağıtılır.
      </Text>

      {/* Budget Input Card */}
      <View
        style={[
          styles.panel,
          { backgroundColor: theme.surface, borderColor: theme.borderStrong },
        ]}
      >
        <Text style={[styles.label, { color: theme.textSecondary }]}>
          Bu Ay Ayıracağınız Nakit Bütçe
        </Text>
        <View
          style={[
            styles.budgetBox,
            { backgroundColor: theme.surfaceElevated, borderColor: theme.borderStrong },
          ]}
        >
          <TextInput
            value={budgetText}
            onChangeText={setBudgetText}
            placeholder="35.000,00"
            placeholderTextColor={theme.textMuted}
            keyboardType="decimal-pad"
            style={[styles.budgetInput, TABULAR_NUMS, { color: theme.text }]}
          />
          <Text style={[styles.currencyTag, { color: theme.accent }]}>TL</Text>
        </View>

        <View style={styles.quickFillRow}>
          <Pressable
            onPress={() => {
              triggerHaptic("selection");
              setBudgetText(formatKurusForInput(totalMinKurus));
            }}
            style={[styles.quickBtn, { backgroundColor: theme.surfaceElevated }]}
          >
            <Text style={[styles.quickBtnText, TABULAR_NUMS, { color: theme.textSecondary }]}>
              Asgari ({formatTryKurus(totalMinKurus)})
            </Text>
          </Pressable>

          <Pressable
            onPress={() => {
              triggerHaptic("selection");
              setBudgetText(formatKurusForInput(totalDebtKurus));
            }}
            style={[styles.quickBtn, { backgroundColor: theme.surfaceElevated }]}
          >
            <Text style={[styles.quickBtnText, TABULAR_NUMS, { color: theme.textSecondary }]}>
              Tam Borç ({formatTryKurus(totalDebtKurus)})
            </Text>
          </Pressable>
        </View>

        {/* Segmented Strategy Selector */}
        <Text style={[styles.label, { color: theme.textSecondary, marginTop: 6 }]}>
          Dağıtım Stratejisi
        </Text>
        <View
          style={[
            styles.segmentedControl,
            { backgroundColor: theme.surfaceElevated, borderColor: theme.border },
          ]}
        >
          {STRATEGIES.map((item) => {
            const active = strategy === item.key;
            return (
              <Pressable
                key={item.key}
                onPress={() => {
                  triggerHaptic("selection");
                  setStrategy(item.key);
                }}
                style={[
                  styles.segmentBtn,
                  active && { backgroundColor: theme.accent },
                ]}
              >
                <Text
                  style={[
                    styles.segmentText,
                    { color: active ? "#FFFFFF" : theme.textSecondary },
                  ]}
                  numberOfLines={1}
                >
                  {item.label}
                </Text>
              </Pressable>
            );
          })}
        </View>
      </View>

      {/* Shortfall Warning */}
      {plan.shortfall_kurus > 0 && (
        <View
          style={[
            styles.alertCard,
            { backgroundColor: theme.dangerSoft, borderColor: theme.danger },
          ]}
        >
          <Text style={[styles.alertTitle, { color: theme.danger }]}>
            ⚠ Bütçe Asgari Toplamın Altında
          </Text>
          <Text style={[styles.alertBody, TABULAR_NUMS, { color: theme.text }]}>
            Tüm kartların asgari ödemelerini karşılamak için{" "}
            {formatTryKurus(plan.shortfall_kurus)} ek bütçe gerekiyor.
          </Text>
        </View>
      )}

      {paidFeedback && (
        <View style={[styles.feedbackCard, { backgroundColor: theme.successSoft }]}>
          <Text style={[styles.feedbackText, { color: theme.success }]}>
            {paidFeedback}
          </Text>
        </View>
      )}

      {/* Summary KPIs */}
      <View style={styles.kpiRow}>
        <View
          style={[
            styles.kpiCard,
            { backgroundColor: theme.surface, borderColor: theme.border },
          ]}
        >
          <Text style={[styles.kpiLabel, { color: theme.textSecondary }]}>
            Aylık Faiz Tasarrufu
          </Text>
          <Text style={[styles.kpiValue, TABULAR_NUMS, { color: theme.success }]}>
            {formatTryKurus(plan.total_interest_saved_kurus)}
          </Text>
        </View>

        <View
          style={[
            styles.kpiCard,
            { backgroundColor: theme.surface, borderColor: theme.border },
          ]}
        >
          <Text style={[styles.kpiLabel, { color: theme.textSecondary }]}>
            Plan Sonrası Faiz
          </Text>
          <Text style={[styles.kpiValue, TABULAR_NUMS, { color: theme.warning }]}>
            {formatTryKurus(plan.total_projected_monthly_interest_kurus)}
          </Text>
        </View>
      </View>

      {/* Card-by-Card Breakdown */}
      {plan.allocations.length === 0 ? (
        <View
          style={[
            styles.panel,
            { backgroundColor: theme.surface, borderColor: theme.border },
          ]}
        >
          <Text style={[styles.emptyPlanText, { color: theme.textSecondary }]}>
            Ödeme planı oluşturulacak ödenmemiş ekstre bulunmuyor.
          </Text>
        </View>
      ) : (
        plan.allocations.map((alloc) => {
          const pal = getBankPalette(alloc.bank_key);
          const isPaying = payingStmtId === alloc.statement_id;

          return (
            <View
              key={alloc.statement_id}
              style={[
                styles.allocCard,
                { backgroundColor: theme.surface, borderColor: theme.border },
              ]}
            >
              <View style={styles.allocHeader}>
                <View style={styles.allocTitleWrap}>
                  <View style={[styles.dot, { backgroundColor: pal.startColor }]} />
                  <Text style={[styles.allocTitle, { color: theme.text }]}>
                    {alloc.bank_name} • {alloc.card_alias}
                  </Text>
                </View>
                <Text style={[styles.allocDue, TABULAR_NUMS, { color: theme.textMuted }]}>
                  Son: {formatIsoDateShortTr(alloc.due_date)}
                </Text>
              </View>

              <View style={styles.allocTotalRow}>
                <Text style={[styles.allocTotalLabel, { color: theme.textSecondary }]}>
                  Önerilen Ödeme
                </Text>
                <Text style={[styles.allocTotalAmount, TABULAR_NUMS, { color: theme.accent }]}>
                  {formatTryKurus(alloc.allocated_total_kurus)}
                </Text>
              </View>

              <View style={[styles.splitBar, { backgroundColor: theme.surfaceElevated }]}>
                <View style={styles.splitCol}>
                  <Text style={[styles.splitLabel, { color: theme.textMuted }]}>
                    Zorunlu Asgari
                  </Text>
                  <Text style={[styles.splitVal, TABULAR_NUMS, { color: theme.text }]}>
                    {formatTryKurus(alloc.allocated_min_kurus)}
                  </Text>
                </View>
                <View style={styles.splitCol}>
                  <Text style={[styles.splitLabel, { color: theme.textMuted }]}>
                    Ekstra Anapara
                  </Text>
                  <Text style={[styles.splitVal, TABULAR_NUMS, { color: theme.success }]}>
                    {formatTryKurus(alloc.allocated_extra_kurus)}
                  </Text>
                </View>
                <View style={styles.splitCol}>
                  <Text style={[styles.splitLabel, { color: theme.textMuted }]}>
                    Kalan Borç
                  </Text>
                  <Text style={[styles.splitVal, TABULAR_NUMS, { color: theme.textSecondary }]}>
                    {formatTryKurus(alloc.post_plan_unpaid_kurus)}
                  </Text>
                </View>
              </View>

              <View style={styles.allocFooter}>
                <Text style={[styles.savedNote, TABULAR_NUMS, { color: theme.success }]}>
                  Tasarruf: {formatTryKurus(alloc.interest_saved_kurus)}/ay
                </Text>
                <Pressable
                  disabled={isPaying || alloc.allocated_total_kurus <= 0}
                  onPress={() =>
                    void handleMarkPaid(
                      alloc.card_id,
                      alloc.statement_id,
                      alloc.allocated_total_kurus,
                      `${alloc.bank_name} ${alloc.card_alias}`,
                    )
                  }
                  style={({ pressed }) => [
                    styles.markPaidBtn,
                    {
                      backgroundColor:
                        alloc.allocated_total_kurus > 0
                          ? theme.successSoft
                          : theme.surfaceMuted,
                      borderColor:
                        alloc.allocated_total_kurus > 0
                          ? theme.success
                          : theme.border,
                      opacity: isPaying ? 0.55 : pressed ? 0.8 : 1,
                    },
                  ]}
                >
                  <Text
                    style={[
                      styles.markPaidText,
                      {
                        color:
                          alloc.allocated_total_kurus > 0
                            ? theme.success
                            : theme.textMuted,
                      },
                    ]}
                  >
                    {isPaying ? "Kaydediliyor..." : "✓ Ödendi İşaretle"}
                  </Text>
                </Pressable>
              </View>
            </View>
          );
        })
      )}

      {/* Interactive Interest + KKDF + BSMV Simulator */}
      <View
        style={[
          styles.panel,
          { backgroundColor: theme.surface, borderColor: theme.borderStrong },
        ]}
      >
        <Text style={[styles.simTitle, { color: theme.text }]}>
          Asgari Ödersem Ne Kadar Faiz Biner?
        </Text>
        <Text style={[styles.simSubtitle, { color: theme.textSecondary }]}>
          Akdi Faiz + Gecikme + %15 KKDF + %15 BSMV aylık maliyet simülatörü
        </Text>

        <View style={styles.simInputsRow}>
          <View style={styles.simInputCol}>
            <Text style={[styles.label, { color: theme.textSecondary }]}>
              Devreden Anapara (TL)
            </Text>
            <TextInput
              value={simPrincipalText}
              onChangeText={setSimPrincipalText}
              keyboardType="decimal-pad"
              style={[
                styles.simInput,
                TABULAR_NUMS,
                {
                  backgroundColor: theme.surfaceElevated,
                  borderColor: theme.borderStrong,
                  color: theme.text,
                },
              ]}
            />
          </View>
          <View style={styles.simInputCol}>
            <Text style={[styles.label, { color: theme.textSecondary }]}>
              Eksik Asgari (TL)
            </Text>
            <TextInput
              value={simUnpaidMinText}
              onChangeText={setSimUnpaidMinText}
              keyboardType="decimal-pad"
              style={[
                styles.simInput,
                TABULAR_NUMS,
                {
                  backgroundColor: theme.surfaceElevated,
                  borderColor: theme.borderStrong,
                  color: theme.text,
                },
              ]}
            />
          </View>
        </View>

        <View style={[styles.simResultBox, { backgroundColor: theme.surfaceElevated }]}>
          <View style={styles.simLine}>
            <Text style={[styles.simKey, { color: theme.textSecondary }]}>
              Baz Faiz (Akdi %{(financeRules.contractual_monthly_rate * 100).toFixed(2)} / Gecikme %{(financeRules.overdue_monthly_rate * 100).toFixed(2)})
            </Text>
            <Text style={[styles.simVal, TABULAR_NUMS, { color: theme.text }]}>
              {formatTryKurus(interestSim.base_interest_kurus)}
            </Text>
          </View>
          <View style={styles.simLine}>
            <Text style={[styles.simKey, { color: theme.textSecondary }]}>
              KKDF (%{Math.round(financeRules.kkdf_rate * 100)})
            </Text>
            <Text style={[styles.simVal, TABULAR_NUMS, { color: theme.text }]}>
              {formatTryKurus(interestSim.kkdf_kurus)}
            </Text>
          </View>
          <View style={styles.simLine}>
            <Text style={[styles.simKey, { color: theme.textSecondary }]}>
              BSMV (%{Math.round(financeRules.bsmv_rate * 100)})
            </Text>
            <Text style={[styles.simVal, TABULAR_NUMS, { color: theme.text }]}>
              {formatTryKurus(interestSim.bsmv_kurus)}
            </Text>
          </View>
          <View style={[styles.simDivider, { backgroundColor: theme.border }]} />
          <View style={styles.simLine}>
            <Text style={[styles.simTotalKey, { color: theme.text }]}>
              Toplam 1 Aylık Faiz + Vergi
            </Text>
            <Text style={[styles.simTotalVal, TABULAR_NUMS, { color: theme.danger }]}>
              {formatTryKurus(interestSim.total_cost_kurus)}
            </Text>
          </View>
        </View>
      </View>
    </ScrollView>
  );
};

const styles = StyleSheet.create({
  screen: { flex: 1 },
  content: { padding: 18, paddingBottom: 118, gap: 14 },
  title: { fontSize: 28, fontWeight: "800", letterSpacing: -0.6 },
  subtitle: { fontSize: 13, lineHeight: 18 },
  panel: { borderRadius: 20, borderWidth: 1, padding: 16, gap: 10 },
  label: { fontSize: 12, fontWeight: "600" },
  budgetBox: {
    flexDirection: "row",
    alignItems: "center",
    borderRadius: 14,
    borderWidth: 1,
    paddingHorizontal: 14,
    paddingVertical: 10,
  },
  budgetInput: { flex: 1, fontSize: 22, fontWeight: "800", padding: 0 },
  currencyTag: { fontSize: 16, fontWeight: "800", marginLeft: 8 },
  quickFillRow: { flexDirection: "row", gap: 8 },
  quickBtn: { flex: 1, borderRadius: 10, paddingVertical: 8, paddingHorizontal: 10, alignItems: "center" },
  quickBtnText: { fontSize: 11, fontWeight: "700" },
  segmentedControl: {
    flexDirection: "row",
    borderRadius: 12,
    borderWidth: 1,
    padding: 3,
    gap: 4,
  },
  segmentBtn: {
    flex: 1,
    borderRadius: 9,
    paddingVertical: 9,
    alignItems: "center",
  },
  segmentText: { fontSize: 12, fontWeight: "700" },
  alertCard: { borderRadius: 16, borderWidth: 1, padding: 14, gap: 4 },
  alertTitle: { fontSize: 14, fontWeight: "800" },
  alertBody: { fontSize: 13, lineHeight: 18 },
  feedbackCard: { borderRadius: 14, padding: 12 },
  feedbackText: { fontSize: 13, fontWeight: "700" },
  kpiRow: { flexDirection: "row", gap: 10 },
  kpiCard: { flex: 1, borderRadius: 18, borderWidth: 1, padding: 14, gap: 4 },
  kpiLabel: { fontSize: 12, fontWeight: "600" },
  kpiValue: { fontSize: 18, fontWeight: "800" },
  emptyPlanText: { fontSize: 14, textAlign: "center", paddingVertical: 10 },
  allocCard: { borderRadius: 18, borderWidth: 1, padding: 15, gap: 10 },
  allocHeader: { flexDirection: "row", justifyContent: "space-between", alignItems: "center" },
  allocTitleWrap: { flexDirection: "row", alignItems: "center", gap: 8, flex: 1 },
  dot: { width: 10, height: 10, borderRadius: 5 },
  allocTitle: { fontSize: 15, fontWeight: "700" },
  allocDue: { fontSize: 12, fontWeight: "600" },
  allocTotalRow: { flexDirection: "row", justifyContent: "space-between", alignItems: "baseline" },
  allocTotalLabel: { fontSize: 13, fontWeight: "600" },
  allocTotalAmount: { fontSize: 20, fontWeight: "800" },
  splitBar: { flexDirection: "row", borderRadius: 12, padding: 10, gap: 8 },
  splitCol: { flex: 1, gap: 2 },
  splitLabel: { fontSize: 11, fontWeight: "600" },
  splitVal: { fontSize: 13, fontWeight: "700" },
  allocFooter: { flexDirection: "row", justifyContent: "space-between", alignItems: "center" },
  savedNote: { fontSize: 12, fontWeight: "700" },
  markPaidBtn: { borderRadius: 12, borderWidth: 1, paddingHorizontal: 12, paddingVertical: 8 },
  markPaidText: { fontSize: 12, fontWeight: "700" },
  simTitle: { fontSize: 17, fontWeight: "800" },
  simSubtitle: { fontSize: 12 },
  simInputsRow: { flexDirection: "row", gap: 10 },
  simInputCol: { flex: 1, gap: 4 },
  simInput: { borderRadius: 12, borderWidth: 1, paddingHorizontal: 12, paddingVertical: 9, fontSize: 15, fontWeight: "700" },
  simResultBox: { borderRadius: 14, padding: 12, gap: 8 },
  simLine: { flexDirection: "row", justifyContent: "space-between", alignItems: "center", gap: 8 },
  simKey: { fontSize: 12, fontWeight: "600", flex: 1 },
  simVal: { fontSize: 13, fontWeight: "700" },
  simDivider: { height: 1 },
  simTotalKey: { fontSize: 13, fontWeight: "800" },
  simTotalVal: { fontSize: 17, fontWeight: "800" },
});
