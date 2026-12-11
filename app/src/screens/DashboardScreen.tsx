import React, { useMemo } from "react";
import {
  Pressable,
  RefreshControl,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from "react-native";
import {
  formatTryKurus,
  recommendBestCardToday,
} from "../domain/financeEngine";
import type {
  Card,
  CardGraceRanking,
  DashboardSummary,
  DueCountdown,
  Statement,
} from "../domain/types";
import {
  TABULAR_NUMS,
  formatIsoDateShortTr,
  getBankPalette,
  triggerHaptic,
  type ThemeTokens,
} from "../theme/tokens";

export type AppTabKey = "dashboard" | "cards" | "scan" | "plan" | "settings";

export interface DashboardScreenProps {
  theme: ThemeTokens;
  cards: readonly Card[];
  statements: readonly Statement[];
  dashboard: DashboardSummary | null;
  isOnline: boolean;
  isSyncing: boolean;
  lastSyncedAt: string | null;
  pendingMutationCount: number;
  onSyncNow: () => Promise<void>;
  onRefresh: () => Promise<void>;
  onNavigateTab: (tab: AppTabKey) => void;
}

function computeLocalTodayIso(): string {
  const now = new Date();
  const y = String(now.getFullYear()).padStart(4, "0");
  const m = String(now.getMonth() + 1).padStart(2, "0");
  const d = String(now.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

function daysBetweenIso(dueIso: string, todayIso: string): number {
  const dm = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dueIso);
  const tm = /^(\d{4})-(\d{2})-(\d{2})$/.exec(todayIso);
  if (!dm || !tm) return 999;
  const dueUtc = Date.UTC(
    parseInt(dm[1], 10),
    parseInt(dm[2], 10) - 1,
    parseInt(dm[3], 10),
  );
  const todayUtc = Date.UTC(
    parseInt(tm[1], 10),
    parseInt(tm[2], 10) - 1,
    parseInt(tm[3], 10),
  );
  return Math.round((dueUtc - todayUtc) / 86_400_000);
}

function buildFallbackMetrics(
  cards: readonly Card[],
  statements: readonly Statement[],
) {
  const cardsById = new Map(cards.map((c) => [c.id, c]));
  const activeCards = cards.filter((c) => c.is_active);
  const todayIso = computeLocalTodayIso();

  let totalUnpaidDebt = 0;
  let totalRequiredMin = 0;
  const latestUnbilled = new Map<string, number>();
  const countdowns: DueCountdown[] = [];

  const sortedStmts = [...statements].sort((a, b) =>
    a.period_key < b.period_key ? 1 : -1,
  );
  for (const stmt of sortedStmts) {
    const key = `${stmt.card_id}:${stmt.currency}`;
    if (!latestUnbilled.has(key)) {
      latestUnbilled.set(key, stmt.unbilled_spending_kurus);
    }
    if (stmt.status !== "paid" && stmt.remaining_statement_debt_kurus > 0) {
      totalUnpaidDebt += stmt.remaining_statement_debt_kurus;
      totalRequiredMin += stmt.remaining_min_payment_kurus;
      if (stmt.due_date) {
        const card = cardsById.get(stmt.card_id);
        const days = daysBetweenIso(stmt.due_date, todayIso);
        countdowns.push({
          statement_id: stmt.id,
          card_id: stmt.card_id,
          bank_key: card?.bank_key ?? "denizbank",
          bank_name: card?.bank_name ?? "Kredi Kartı",
          card_alias: card?.card_alias ?? "",
          period_key: stmt.period_key,
          due_date: stmt.due_date,
          days_remaining: days,
          is_overdue: days < 0,
          remaining_debt_kurus: stmt.remaining_statement_debt_kurus,
          remaining_min_kurus: stmt.remaining_min_payment_kurus,
          status: stmt.status,
        });
      }
    }
  }

  countdowns.sort((a, b) => a.days_remaining - b.days_remaining);
  let totalUnbilled = 0;
  for (const v of latestUnbilled.values()) totalUnbilled += v;

  const totalLimit = activeCards.reduce((s, c) => s + c.total_limit_kurus, 0);
  const totalAvail = activeCards.reduce((s, c) => s + c.available_limit_kurus, 0);
  const bestCards: CardGraceRanking[] = recommendBestCardToday(activeCards, todayIso);

  return {
    totalUnpaidDebt,
    totalRequiredMin,
    totalUnbilled,
    totalLimit,
    totalAvail,
    countdowns,
    bestCards,
  };
}

export const DashboardScreen: React.FC<DashboardScreenProps> = ({
  theme,
  cards,
  statements,
  dashboard,
  isOnline,
  isSyncing,
  lastSyncedAt,
  pendingMutationCount,
  onSyncNow,
  onRefresh,
  onNavigateTab,
}) => {
  const localFallback = useMemo(
    () => buildFallbackMetrics(cards, statements),
    [cards, statements],
  );

  const totalDebt = dashboard?.total_unpaid_debt_kurus ?? localFallback.totalUnpaidDebt;
  const totalMin = dashboard?.total_required_min_kurus ?? localFallback.totalRequiredMin;
  const totalUnbilled =
    dashboard?.total_unbilled_spending_kurus ?? localFallback.totalUnbilled;
  const totalLimit = dashboard?.total_limit_kurus ?? localFallback.totalLimit;
  const totalAvail =
    dashboard?.total_available_limit_kurus ?? localFallback.totalAvail;
  const countdowns =
    dashboard?.upcoming_due_countdowns ?? localFallback.countdowns;
  const bestCards = dashboard?.best_card_today ?? localFallback.bestCards;
  const bestCard = bestCards[0] ?? null;

  const usedLimit = Math.max(0, totalLimit - totalAvail);
  const utilPct =
    totalLimit > 0 ? Math.min(100, Math.round((usedLimit / totalLimit) * 100)) : 0;

  return (
    <ScrollView
      style={[styles.screen, { backgroundColor: theme.background }]}
      contentContainerStyle={styles.content}
      refreshControl={
        <RefreshControl
          refreshing={isSyncing}
          onRefresh={() => void onRefresh()}
          tintColor={theme.accent}
        />
      }
    >
      {/* Top Header + Pi 4 Sync Status */}
      <View style={styles.headerRow}>
        <View>
          <Text style={[styles.appTitle, { color: theme.text }]}>KartPilot</Text>
          <Text style={[styles.appSubtitle, { color: theme.textSecondary }]}>
            Kişisel Kredi Kartı Kokpiti
          </Text>
        </View>

        <View style={styles.syncCluster}>
          <Pressable
            onPress={() => {
              triggerHaptic("light");
              void onSyncNow();
            }}
            style={({ pressed }) => [
              styles.syncPill,
              {
                backgroundColor: isOnline ? theme.successSoft : theme.warningSoft,
                borderColor: isOnline ? theme.success : theme.warning,
                opacity: pressed ? 0.78 : 1,
              },
            ]}
          >
            <View
              style={[
                styles.statusDot,
                { backgroundColor: isOnline ? theme.success : theme.warning },
              ]}
            />
            <Text
              style={[
                styles.syncPillText,
                { color: isOnline ? theme.success : theme.warning },
              ]}
            >
              {isSyncing
                ? "Senkronize..."
                : isOnline
                  ? "Pi 4 Çevrimiçi"
                  : "Çevrimdışı"}
            </Text>
          </Pressable>

          {pendingMutationCount > 0 && (
            <Pressable
              onPress={() => {
                triggerHaptic("medium");
                void onSyncNow();
              }}
              style={[styles.queueBadge, { backgroundColor: theme.accentSoft }]}
            >
              <Text style={[styles.queueBadgeText, TABULAR_NUMS, { color: theme.accent }]}>
                {pendingMutationCount} Bekleyen • Gönder
              </Text>
            </Pressable>
          )}
        </View>
      </View>

      {/* Hero Balance Summary Card */}
      <View
        style={[
          styles.heroCard,
          {
            backgroundColor: theme.surface,
            borderColor: theme.borderStrong,
            shadowColor: theme.shadowColor,
          },
        ]}
      >
        <Text style={[styles.heroOverline, { color: theme.textSecondary }]}>
          TOPLAM KALAN EKSTRE BORCU
        </Text>
        <Text style={[styles.heroAmount, TABULAR_NUMS, { color: theme.text }]}>
          {formatTryKurus(totalDebt)}
        </Text>

        <View style={styles.subMetricsRow}>
          <View
            style={[
              styles.subMetricBox,
              { backgroundColor: theme.surfaceElevated, borderColor: theme.border },
            ]}
          >
            <Text style={[styles.subMetricLabel, { color: theme.textSecondary }]}>
              Kalan Asgari
            </Text>
            <Text style={[styles.subMetricValue, TABULAR_NUMS, { color: theme.warning }]}>
              {formatTryKurus(totalMin)}
            </Text>
          </View>

          <View
            style={[
              styles.subMetricBox,
              { backgroundColor: theme.surfaceElevated, borderColor: theme.border },
            ]}
          >
            <Text style={[styles.subMetricLabel, { color: theme.textSecondary }]}>
              Dönem İçi Harcama
            </Text>
            <Text style={[styles.subMetricValue, TABULAR_NUMS, { color: theme.accent }]}>
              {formatTryKurus(totalUnbilled)}
            </Text>
          </View>
        </View>

        <View style={styles.limitOverview}>
          <View style={styles.limitLabelsRow}>
            <Text style={[styles.limitSmall, TABULAR_NUMS, { color: theme.textSecondary }]}>
              Kullanılabilir: {formatTryKurus(totalAvail)}
            </Text>
            <Text style={[styles.limitSmall, TABULAR_NUMS, { color: theme.textMuted }]}>
              Limit Kullanımı %{utilPct}
            </Text>
          </View>
          <View style={[styles.limitTrack, { backgroundColor: theme.surfaceMuted }]}>
            <View
              style={[
                styles.limitFill,
                {
                  width: `${utilPct}%`,
                  backgroundColor: utilPct > 80 ? theme.warning : theme.accent,
                },
              ]}
            />
          </View>
        </View>

        <Pressable
          onPress={() => {
            triggerHaptic("medium");
            onNavigateTab("scan");
          }}
          style={({ pressed }) => [
            styles.primaryCta,
            {
              backgroundColor: theme.accent,
              opacity: pressed ? 0.86 : 1,
            },
          ]}
        >
          <Text style={styles.primaryCtaText}>Ekran Görüntüsü Oku (0-Hata)</Text>
        </Pressable>
      </View>

      {/* Urgent Due-Date Countdown Chips */}
      <View style={styles.sectionHeader}>
        <Text style={[styles.sectionTitle, { color: theme.text }]}>
          Son Ödeme Takvimi
        </Text>
        {lastSyncedAt && (
          <Text style={[styles.sectionMeta, TABULAR_NUMS, { color: theme.textMuted }]}>
            Son senkron: {lastSyncedAt.slice(11, 16)}
          </Text>
        )}
      </View>

      {countdowns.length === 0 ? (
        <View
          style={[
            styles.emptyCard,
            { backgroundColor: theme.surface, borderColor: theme.border },
          ]}
        >
          <Text style={[styles.emptyTitle, { color: theme.text }]}>
            {cards.length === 0
              ? "Henüz kart eklenmedi"
              : "Yaklaşan ödenmemiş ekstre borcu yok"}
          </Text>
          <Text style={[styles.emptyBody, { color: theme.textSecondary }]}>
            {cards.length === 0
              ? "DenizBank, Ziraat, İş Bankası veya Garanti BBVA kartınızı ekleyin ya da ekran görüntüsü tarayın."
              : "Tüm ekstreleriniz güncel ve ödenmiş görünüyor."}
          </Text>
          {cards.length === 0 && (
            <Pressable
              onPress={() => {
                triggerHaptic("light");
                onNavigateTab("cards");
              }}
              style={[styles.secondaryBtn, { backgroundColor: theme.accentSoft }]}
            >
              <Text style={[styles.secondaryBtnText, { color: theme.accent }]}>
                İlk Kartını Ekle
              </Text>
            </Pressable>
          )}
        </View>
      ) : (
        <View style={styles.countdownList}>
          {countdowns.map((item) => {
            const palette = getBankPalette(item.bank_key);
            const urgent = item.is_overdue || item.days_remaining <= 3;
            const chipBg = item.is_overdue
              ? theme.dangerSoft
              : urgent
                ? theme.warningSoft
                : theme.surfaceMuted;
            const chipColor = item.is_overdue
              ? theme.danger
              : urgent
                ? theme.warning
                : theme.textSecondary;
            const countdownLabel = item.is_overdue
              ? `GECİKTİ (${Math.abs(item.days_remaining)} gün)`
              : item.days_remaining === 0
                ? "BUGÜN SON GÜN"
                : `Son ${item.days_remaining} gün`;

            return (
              <Pressable
                key={item.statement_id}
                onPress={() => {
                  triggerHaptic("light");
                  onNavigateTab("plan");
                }}
                style={({ pressed }) => [
                  styles.countdownRow,
                  {
                    backgroundColor: theme.surface,
                    borderColor: urgent ? chipColor : theme.border,
                    opacity: pressed ? 0.85 : 1,
                  },
                ]}
              >
                <View style={[styles.bankColorStrip, { backgroundColor: palette.startColor }]} />
                <View style={styles.countdownBody}>
                  <View style={styles.countdownTop}>
                    <Text style={[styles.countdownTitle, { color: theme.text }]}>
                      {item.bank_name} • {item.card_alias}
                    </Text>
                    <View style={[styles.countdownChip, { backgroundColor: chipBg }]}>
                      <Text style={[styles.countdownChipText, TABULAR_NUMS, { color: chipColor }]}>
                        {countdownLabel}
                      </Text>
                    </View>
                  </View>

                  <View style={styles.countdownBottom}>
                    <Text style={[styles.countdownMeta, TABULAR_NUMS, { color: theme.textSecondary }]}>
                      Son Ödeme: {formatIsoDateShortTr(item.due_date)}
                    </Text>
                    <Text style={[styles.countdownAmount, TABULAR_NUMS, { color: theme.text }]}>
                      {formatTryKurus(item.remaining_debt_kurus)}
                    </Text>
                  </View>
                  <Text style={[styles.countdownMin, TABULAR_NUMS, { color: theme.textMuted }]}>
                    Kalan Asgari: {formatTryKurus(item.remaining_min_kurus)}
                  </Text>
                </View>
              </Pressable>
            );
          })}
        </View>
      )}

      {/* "Bugün En Avantajlı Kart" Spotlight Card */}
      <View style={styles.sectionHeader}>
        <Text style={[styles.sectionTitle, { color: theme.text }]}>
          Bugün En Avantajlı Kart
        </Text>
      </View>

      {bestCard ? (
        <View
          style={[
            styles.spotlightCard,
            {
              backgroundColor: theme.surface,
              borderColor: getBankPalette(bestCard.bank_key).accentColor,
            },
          ]}
        >
          <View style={styles.spotlightHeader}>
            <View
              style={[
                styles.spotlightBankPill,
                { backgroundColor: getBankPalette(bestCard.bank_key).startColor },
              ]}
            >
              <Text style={styles.spotlightBankPillText}>
                {bestCard.bank_name}
              </Text>
            </View>
            <View style={[styles.graceBadge, { backgroundColor: theme.successSoft }]}>
              <Text style={[styles.graceBadgeText, TABULAR_NUMS, { color: theme.success }]}>
                {bestCard.grace_days} gün faizsiz vade
              </Text>
            </View>
          </View>

          <Text style={[styles.spotlightAlias, { color: theme.text }]}>
            {bestCard.card_alias}
            {bestCard.last4 ? ` •••• ${bestCard.last4}` : ""}
          </Text>

          <Text style={[styles.spotlightReason, { color: theme.textSecondary }]}>
            {bestCard.reason}
          </Text>

          <View style={styles.spotlightGrid}>
            <View style={styles.spotlightStat}>
              <Text style={[styles.spotlightStatLabel, { color: theme.textMuted }]}>
                Hesap Kesim
              </Text>
              <Text style={[styles.spotlightStatVal, TABULAR_NUMS, { color: theme.text }]}>
                {formatIsoDateShortTr(bestCard.next_statement_date)}
              </Text>
            </View>
            <View style={styles.spotlightStat}>
              <Text style={[styles.spotlightStatLabel, { color: theme.textMuted }]}>
                Son Ödeme
              </Text>
              <Text style={[styles.spotlightStatVal, TABULAR_NUMS, { color: theme.text }]}>
                {formatIsoDateShortTr(bestCard.next_due_date)}
              </Text>
            </View>
            <View style={styles.spotlightStat}>
              <Text style={[styles.spotlightStatLabel, { color: theme.textMuted }]}>
                Kullanılabilir
              </Text>
              <Text style={[styles.spotlightStatVal, TABULAR_NUMS, { color: theme.success }]}>
                {formatTryKurus(bestCard.available_limit_kurus)}
              </Text>
            </View>
          </View>

          {bestCards.length > 1 && (
            <View style={[styles.runnerUpWrap, { borderTopColor: theme.border }]}>
              {bestCards.slice(1, 4).map((alt, idx) => (
                <View key={alt.card_id} style={styles.runnerUpRow}>
                  <Text style={[styles.runnerUpName, { color: theme.textSecondary }]}>
                    {idx + 2}. {alt.bank_name} {alt.card_alias}
                  </Text>
                  <Text style={[styles.runnerUpDays, TABULAR_NUMS, { color: theme.textMuted }]}>
                    {alt.grace_days} gün (Kesim: {formatIsoDateShortTr(alt.next_statement_date)})
                  </Text>
                </View>
              ))}
            </View>
          )}
        </View>
      ) : (
        <View
          style={[
            styles.emptyCard,
            { backgroundColor: theme.surface, borderColor: theme.border },
          ]}
        >
          <Text style={[styles.emptyBody, { color: theme.textSecondary }]}>
            Hesap kesim optimizasyonu için en az bir aktif kart tanımlayın.
          </Text>
        </View>
      )}
    </ScrollView>
  );
};

const styles = StyleSheet.create({
  screen: {
    flex: 1,
  },
  content: {
    padding: 18,
    paddingBottom: 118,
    gap: 14,
  },
  headerRow: {
    flexDirection: "row",
    justifyContent: "space-between",
    alignItems: "flex-start",
    gap: 12,
    marginBottom: 4,
  },
  appTitle: {
    fontSize: 28,
    fontWeight: "800",
    letterSpacing: -0.6,
  },
  appSubtitle: {
    fontSize: 13,
    fontWeight: "500",
    marginTop: 2,
  },
  syncCluster: {
    alignItems: "flex-end",
    gap: 6,
  },
  syncPill: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    borderRadius: 999,
    borderWidth: 1,
    paddingHorizontal: 10,
    paddingVertical: 5,
  },
  statusDot: {
    width: 7,
    height: 7,
    borderRadius: 4,
  },
  syncPillText: {
    fontSize: 12,
    fontWeight: "700",
  },
  queueBadge: {
    borderRadius: 999,
    paddingHorizontal: 10,
    paddingVertical: 4,
  },
  queueBadgeText: {
    fontSize: 11,
    fontWeight: "700",
  },
  heroCard: {
    borderRadius: 24,
    borderWidth: 1,
    padding: 18,
    gap: 14,
    shadowOpacity: 0.18,
    shadowRadius: 16,
    shadowOffset: { width: 0, height: 8 },
    elevation: 4,
  },
  heroOverline: {
    fontSize: 11,
    fontWeight: "700",
    letterSpacing: 0.7,
  },
  heroAmount: {
    fontSize: 32,
    fontWeight: "800",
    letterSpacing: -0.8,
  },
  subMetricsRow: {
    flexDirection: "row",
    gap: 10,
  },
  subMetricBox: {
    flex: 1,
    borderRadius: 16,
    borderWidth: 1,
    padding: 12,
    gap: 4,
  },
  subMetricLabel: {
    fontSize: 11,
    fontWeight: "600",
  },
  subMetricValue: {
    fontSize: 16,
    fontWeight: "800",
  },
  limitOverview: {
    gap: 6,
  },
  limitLabelsRow: {
    flexDirection: "row",
    justifyContent: "space-between",
  },
  limitSmall: {
    fontSize: 12,
    fontWeight: "600",
  },
  limitTrack: {
    height: 7,
    borderRadius: 999,
    overflow: "hidden",
  },
  limitFill: {
    height: "100%",
    borderRadius: 999,
  },
  primaryCta: {
    borderRadius: 16,
    paddingVertical: 14,
    alignItems: "center",
    justifyContent: "center",
  },
  primaryCtaText: {
    color: "#FFFFFF",
    fontSize: 15,
    fontWeight: "700",
  },
  sectionHeader: {
    flexDirection: "row",
    justifyContent: "space-between",
    alignItems: "baseline",
    marginTop: 6,
  },
  sectionTitle: {
    fontSize: 18,
    fontWeight: "700",
    letterSpacing: -0.3,
  },
  sectionMeta: {
    fontSize: 12,
    fontWeight: "500",
  },
  emptyCard: {
    borderRadius: 18,
    borderWidth: 1,
    padding: 18,
    gap: 10,
  },
  emptyTitle: {
    fontSize: 15,
    fontWeight: "700",
  },
  emptyBody: {
    fontSize: 13,
    lineHeight: 19,
  },
  secondaryBtn: {
    alignSelf: "flex-start",
    borderRadius: 12,
    paddingHorizontal: 14,
    paddingVertical: 9,
  },
  secondaryBtnText: {
    fontSize: 13,
    fontWeight: "700",
  },
  countdownList: {
    gap: 10,
  },
  countdownRow: {
    flexDirection: "row",
    borderRadius: 18,
    borderWidth: 1,
    overflow: "hidden",
  },
  bankColorStrip: {
    width: 6,
  },
  countdownBody: {
    flex: 1,
    padding: 14,
    gap: 6,
  },
  countdownTop: {
    flexDirection: "row",
    justifyContent: "space-between",
    alignItems: "center",
    gap: 8,
  },
  countdownTitle: {
    fontSize: 14,
    fontWeight: "700",
    flex: 1,
  },
  countdownChip: {
    borderRadius: 999,
    paddingHorizontal: 9,
    paddingVertical: 4,
  },
  countdownChipText: {
    fontSize: 11,
    fontWeight: "700",
  },
  countdownBottom: {
    flexDirection: "row",
    justifyContent: "space-between",
    alignItems: "baseline",
  },
  countdownMeta: {
    fontSize: 12,
    fontWeight: "500",
  },
  countdownAmount: {
    fontSize: 16,
    fontWeight: "800",
  },
  countdownMin: {
    fontSize: 11,
    fontWeight: "600",
  },
  spotlightCard: {
    borderRadius: 22,
    borderWidth: 1.4,
    padding: 18,
    gap: 10,
  },
  spotlightHeader: {
    flexDirection: "row",
    justifyContent: "space-between",
    alignItems: "center",
    gap: 8,
  },
  spotlightBankPill: {
    borderRadius: 999,
    paddingHorizontal: 12,
    paddingVertical: 5,
  },
  spotlightBankPillText: {
    color: "#FFFFFF",
    fontSize: 12,
    fontWeight: "700",
  },
  graceBadge: {
    borderRadius: 999,
    paddingHorizontal: 10,
    paddingVertical: 5,
  },
  graceBadgeText: {
    fontSize: 12,
    fontWeight: "700",
  },
  spotlightAlias: {
    fontSize: 19,
    fontWeight: "800",
    letterSpacing: -0.3,
  },
  spotlightReason: {
    fontSize: 13,
    lineHeight: 18,
  },
  spotlightGrid: {
    flexDirection: "row",
    gap: 10,
    marginTop: 4,
  },
  spotlightStat: {
    flex: 1,
    gap: 2,
  },
  spotlightStatLabel: {
    fontSize: 11,
    fontWeight: "600",
  },
  spotlightStatVal: {
    fontSize: 13,
    fontWeight: "700",
  },
  runnerUpWrap: {
    borderTopWidth: 1,
    paddingTop: 10,
    marginTop: 4,
    gap: 6,
  },
  runnerUpRow: {
    flexDirection: "row",
    justifyContent: "space-between",
    gap: 8,
  },
  runnerUpName: {
    fontSize: 12,
    fontWeight: "600",
  },
  runnerUpDays: {
    fontSize: 11,
    fontWeight: "500",
  },
});
