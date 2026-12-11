import React, { useMemo, useState } from "react";
import {
  Modal,
  Pressable,
  ScrollView,
  StyleSheet,
  Switch,
  Text,
  TextInput,
  View,
} from "react-native";
import { BankCardView } from "../components/BankCardView";
import { BANK_PROFILES } from "../domain/bankProfiles";
import { formatTryKurus } from "../domain/financeEngine";
import type {
  BankKey,
  Card,
  CardCreateInput,
  CardPatchInput,
  Payment,
  Statement,
} from "../domain/types";
import { isNetworkLikeError, type KartPilotApiClient } from "../services/apiClient";
import { executeWithConnectivityProbe } from "../services/connectivity";
import type { OfflineSnapshot, OfflineSyncStore } from "../services/offlineStore";
import {
  BANK_CARD_PALETTES,
  TABULAR_NUMS,
  formatIsoDateShortTr,
  formatKurusForInput,
  parseManualMoneyToKurus,
  triggerHaptic,
  type ThemeTokens,
} from "../theme/tokens";
import type { AppTabKey } from "./DashboardScreen";

export interface CardsScreenProps {
  theme: ThemeTokens;
  cards: readonly Card[];
  statements: readonly Statement[];
  payments: readonly Payment[];
  apiClient: KartPilotApiClient;
  offlineStore: OfflineSyncStore;
  onRefresh: () => Promise<void>;
  onConnectivityChange: (online: boolean) => void;
  onUpsertLocalSnapshot: (
    updater: (prev: OfflineSnapshot) => OfflineSnapshot,
  ) => Promise<void>;
  onNavigateToScanCard: (cardId: string) => void;
  onNavigateTab: (tab: AppTabKey) => void;
}

const BANK_ORDER: readonly BankKey[] = ["denizbank", "ziraat", "isbank", "garanti"];

function generateClientUuid(): string {
  const c = globalThis.crypto;
  if (c && typeof c.randomUUID === "function") {
    return c.randomUUID();
  }
  return `card-${Date.now().toString(36)}-${Math.floor(Math.random() * 1e6).toString(36)}`;
}

interface CardFormState {
  editingCardId: string | null;
  bankKey: BankKey;
  cardAlias: string;
  last4: string;
  totalLimitText: string;
  availableLimitText: string;
  statementDayText: string;
  dueOffsetText: string;
  customMinRatioText: string;
  monthlyRateText: string;
  isActive: boolean;
}

function createEmptyForm(): CardFormState {
  return {
    editingCardId: null,
    bankKey: "denizbank",
    cardAlias: "",
    last4: "",
    totalLimitText: "50.000,00",
    availableLimitText: "50.000,00",
    statementDayText: "15",
    dueOffsetText: "10",
    customMinRatioText: "",
    monthlyRateText: "",
    isActive: true,
  };
}

function formFromCard(card: Card): CardFormState {
  return {
    editingCardId: card.id,
    bankKey: card.bank_key,
    cardAlias: card.card_alias,
    last4: card.last4 ?? "",
    totalLimitText: formatKurusForInput(card.total_limit_kurus),
    availableLimitText: formatKurusForInput(card.available_limit_kurus),
    statementDayText: String(card.statement_day),
    dueOffsetText: String(card.due_day_offset),
    customMinRatioText:
      card.custom_min_ratio !== null
        ? String(Math.round(card.custom_min_ratio * 10000) / 100)
        : "",
    monthlyRateText:
      card.monthly_interest_rate !== null
        ? String(Math.round(card.monthly_interest_rate * 10000) / 100)
        : "",
    isActive: card.is_active,
  };
}

export const CardsScreen: React.FC<CardsScreenProps> = ({
  theme,
  cards,
  statements,
  payments,
  apiClient,
  offlineStore,
  onRefresh,
  onConnectivityChange,
  onUpsertLocalSnapshot,
  onNavigateToScanCard,
  onNavigateTab,
}) => {
  const [expandedCardId, setExpandedCardId] = useState<string | null>(null);
  const [modalVisible, setModalVisible] = useState(false);
  const [form, setForm] = useState<CardFormState>(createEmptyForm);
  const [formError, setFormError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [feedbackBanner, setFeedbackBanner] = useState<string | null>(null);

  const statementsByCard = useMemo(() => {
    const map = new Map<string, Statement[]>();
    for (const stmt of statements) {
      let bucket = map.get(stmt.card_id);
      if (!bucket) {
        bucket = [];
        map.set(stmt.card_id, bucket);
      }
      bucket.push(stmt);
    }
    for (const bucket of map.values()) {
      bucket.sort((a, b) => (a.period_key < b.period_key ? 1 : -1));
    }
    return map;
  }, [statements]);

  const paymentsByCard = useMemo(() => {
    const map = new Map<string, Payment[]>();
    for (const pay of payments) {
      let bucket = map.get(pay.card_id);
      if (!bucket) {
        bucket = [];
        map.set(pay.card_id, bucket);
      }
      bucket.push(pay);
    }
    return map;
  }, [payments]);

  const openAddModal = () => {
    triggerHaptic("light");
    setForm(createEmptyForm());
    setFormError(null);
    setConfirmDeleteId(null);
    setModalVisible(true);
  };

  const openEditModal = (card: Card) => {
    triggerHaptic("light");
    setForm(formFromCard(card));
    setFormError(null);
    setConfirmDeleteId(null);
    setModalVisible(true);
  };

  const handleSaveCard = async () => {
    const alias = form.cardAlias.trim();
    if (!alias) {
      setFormError("Kart rumuzu / adı boş bırakılamaz.");
      return;
    }

    const totalKurus = parseManualMoneyToKurus(form.totalLimitText);
    const availKurus = parseManualMoneyToKurus(form.availableLimitText);
    if (totalKurus === null || availKurus === null) {
      setFormError("Limit alanlarına geçerli bir TL tutarı girin (Örn: 75.000,00).");
      return;
    }
    if (availKurus > totalKurus) {
      setFormError("Kullanılabilir limit toplam limiti aşamaz.");
      return;
    }

    const stmtDay = parseInt(form.statementDayText.trim(), 10);
    if (!Number.isFinite(stmtDay) || stmtDay < 1 || stmtDay > 31) {
      setFormError("Hesap kesim günü 1 ile 31 arasında olmalıdır.");
      return;
    }

    const dueOffset = parseInt(form.dueOffsetText.trim() || "10", 10);
    if (!Number.isFinite(dueOffset) || dueOffset < 0 || dueOffset > 31) {
      setFormError("Son ödeme ofseti 0 ile 31 gün arasında olmalıdır.");
      return;
    }

    const last4Clean = form.last4.replace(/\D/g, "").slice(0, 4);
    let customMinRatio: number | null = null;
    if (form.customMinRatioText.trim()) {
      const pct = parseFloat(form.customMinRatioText.replace(",", "."));
      if (!Number.isFinite(pct) || pct < 0 || pct > 100) {
        setFormError("Özel asgari oranı %0 ile %100 arasında olmalıdır.");
        return;
      }
      customMinRatio = pct / 100;
    }

    let monthlyInterestRate: number | null = null;
    if (form.monthlyRateText.trim()) {
      const pct = parseFloat(form.monthlyRateText.replace(",", "."));
      if (!Number.isFinite(pct) || pct < 0 || pct > 100) {
        setFormError("Özel aylık faiz oranı %0 ile %100 arasında olmalıdır.");
        return;
      }
      monthlyInterestRate = pct / 100;
    }

    const profile = BANK_PROFILES[form.bankKey];
    const palette = BANK_CARD_PALETTES[form.bankKey];
    setSaving(true);
    setFormError(null);

    try {
      if (form.editingCardId) {
        const patch: CardPatchInput = {
          bank_key: form.bankKey,
          bank_name: profile.displayName,
          card_alias: alias,
          last4: last4Clean || null,
          card_color: palette.startColor,
          total_limit_kurus: totalKurus,
          available_limit_kurus: availKurus,
          statement_day: stmtDay,
          due_day_offset: dueOffset,
          custom_min_ratio: customMinRatio,
          monthly_interest_rate: monthlyInterestRate,
          is_active: form.isActive,
        };

        const savedOnline = await executeWithConnectivityProbe({
          serverUrl: apiClient.serverUrl,
          onConnectivityChange,
          runOnline: async () => {
            await apiClient.updateCard(form.editingCardId!, patch);
            await onRefresh();
            return true;
          },
          runOfflineFallback: async () => {
            const fullUpsert: CardCreateInput = {
              id: form.editingCardId,
              bank_key: form.bankKey,
              bank_name: profile.displayName,
              card_alias: alias,
              last4: last4Clean || null,
              card_color: palette.startColor,
              total_limit_kurus: totalKurus,
              available_limit_kurus: availKurus,
              statement_day: stmtDay,
              due_day_offset: dueOffset,
              custom_min_ratio: customMinRatio,
              monthly_interest_rate: monthlyInterestRate,
              is_active: form.isActive,
            };
            await offlineStore.enqueueMutation(
              "upsert_card",
              fullUpsert as unknown as Record<string, unknown>,
            );
            const nowIso = new Date().toISOString();
            await onUpsertLocalSnapshot((prev) => ({
              ...prev,
              cards: prev.cards.map((c): Card =>
                c.id === form.editingCardId
                  ? {
                      ...c,
                      bank_key: form.bankKey,
                      bank_name: profile.displayName,
                      card_alias: alias,
                      last4: last4Clean || null,
                      card_color: palette.startColor,
                      total_limit_kurus: totalKurus,
                      available_limit_kurus: availKurus,
                      statement_day: stmtDay,
                      due_day_offset: dueOffset,
                      custom_min_ratio: customMinRatio,
                      monthly_interest_rate: monthlyInterestRate,
                      is_active: form.isActive,
                      updated_at: nowIso,
                    }
                  : c,
              ),
            }));
            return false;
          },
        });
        setFeedbackBanner(
          savedOnline
            ? `${alias} kartı güncellendi.`
            : `${alias} çevrimdışı kuyruğa eklendi (bağlantı dönünce senkronize edilir).`,
        );
      } else {
        const cardId = generateClientUuid();
        const createInput: CardCreateInput = {
          id: cardId,
          bank_key: form.bankKey,
          bank_name: profile.displayName,
          card_alias: alias,
          last4: last4Clean || null,
          card_color: palette.startColor,
          total_limit_kurus: totalKurus,
          available_limit_kurus: availKurus,
          statement_day: stmtDay,
          due_day_offset: dueOffset,
          custom_min_ratio: customMinRatio,
          monthly_interest_rate: monthlyInterestRate,
          is_active: form.isActive,
        };

        const savedOnline = await executeWithConnectivityProbe({
          serverUrl: apiClient.serverUrl,
          onConnectivityChange,
          runOnline: async () => {
            await apiClient.createCard(createInput);
            await onRefresh();
            return true;
          },
          runOfflineFallback: async () => {
            await offlineStore.enqueueMutation(
              "upsert_card",
              createInput as unknown as Record<string, unknown>,
            );
            const nowIso = new Date().toISOString();
            const optimisticCard: Card = {
              id: cardId,
              bank_key: form.bankKey,
              bank_name: profile.displayName,
              card_alias: alias,
              last4: last4Clean || null,
              card_color: palette.startColor,
              total_limit_kurus: totalKurus,
              available_limit_kurus: availKurus,
              statement_day: stmtDay,
              due_day_offset: dueOffset,
              custom_min_ratio: customMinRatio,
              monthly_interest_rate: monthlyInterestRate,
              is_active: form.isActive,
              created_at: nowIso,
              updated_at: nowIso,
            };
            await onUpsertLocalSnapshot((prev) => ({
              ...prev,
              cards: [...prev.cards, optimisticCard],
            }));
            return false;
          },
        });
        setFeedbackBanner(
          savedOnline
            ? `${alias} kartı eklendi.`
            : `${alias} çevrimdışı eklendi ve senkronizasyon kuyruğuna alındı.`,
        );
      }

      triggerHaptic("success");
      setModalVisible(false);
    } catch (err) {
      setFormError(err instanceof Error ? err.message : "Kart kaydedilemedi.");
      triggerHaptic("error");
    } finally {
      setSaving(false);
    }
  };

  const handleDeleteCard = async (cardId: string) => {
    if (confirmDeleteId !== cardId) {
      setConfirmDeleteId(cardId);
      triggerHaptic("warning");
      return;
    }

    setSaving(true);
    setFormError(null);
    try {
      await apiClient.deleteCard(cardId);
      onConnectivityChange(true);
      await onRefresh();
      setModalVisible(false);
      setFeedbackBanner("Kart silindi.");
      triggerHaptic("success");
    } catch (err) {
      if (isNetworkLikeError(err)) {
        onConnectivityChange(false);
        setFormError(
          "Pi 4 sunucusuna şu an ulaşılamıyor; kalıcı kart silme için sunucu bağlantısı gereklidir. Dilerseniz kartı Pasif yapabilirsiniz.",
        );
      } else {
        onConnectivityChange(true);
        setFormError(err instanceof Error ? err.message : "Kart silinemedi.");
      }
      triggerHaptic("error");
    } finally {
      setSaving(false);
    }
  };

  return (
    <View style={[styles.screen, { backgroundColor: theme.background }]}>
      <ScrollView contentContainerStyle={styles.content}>
        <View style={styles.headerRow}>
          <View>
            <Text style={[styles.title, { color: theme.text }]}>Kartlarım</Text>
            <Text style={[styles.subtitle, TABULAR_NUMS, { color: theme.textSecondary }]}>
              {cards.length} kayıtlı kredi kartı
            </Text>
          </View>
          <Pressable
            onPress={openAddModal}
            style={({ pressed }) => [
              styles.addBtn,
              { backgroundColor: theme.accent, opacity: pressed ? 0.85 : 1 },
            ]}
          >
            <Text style={styles.addBtnText}>+ Yeni Kart</Text>
          </Pressable>
        </View>

        {feedbackBanner && (
          <View style={[styles.feedbackBox, { backgroundColor: theme.successSoft }]}>
            <Text style={[styles.feedbackText, { color: theme.success }]}>
              {feedbackBanner}
            </Text>
          </View>
        )}

        {cards.length === 0 ? (
          <View
            style={[
              styles.emptyCard,
              { backgroundColor: theme.surface, borderColor: theme.border },
            ]}
          >
            <Text style={[styles.emptyTitle, { color: theme.text }]}>
              4 Banka İle Tam Uyumlu
            </Text>
            <Text style={[styles.emptyBody, { color: theme.textSecondary }]}>
              DenizBank, Ziraat Bankası, İş Bankası veya Garanti BBVA kartınızı ekleyin. Limit, hesap kesim ve ödeme planları otomatik hesaplanır.
            </Text>
            <Pressable
              onPress={openAddModal}
              style={[styles.emptyCta, { backgroundColor: theme.accent }]}
            >
              <Text style={styles.addBtnText}>Kart Ekle</Text>
            </Pressable>
          </View>
        ) : (
          cards.map((card) => {
            const cardStmts = statementsByCard.get(card.id) ?? [];
            const activeStmts = cardStmts.filter((s) => s.status !== "paid");
            const debtSum = activeStmts.reduce(
              (acc, s) => acc + s.remaining_statement_debt_kurus,
              0,
            );
            const minSum = activeStmts.reduce(
              (acc, s) => acc + s.remaining_min_payment_kurus,
              0,
            );
            const unbilledLatest = cardStmts[0]?.unbilled_spending_kurus ?? 0;
            const isExpanded = expandedCardId === card.id;

            return (
              <View key={card.id} style={styles.cardGroup}>
                <BankCardView
                  card={card}
                  theme={theme}
                  statementDebtKurus={debtSum}
                  remainingMinKurus={minSum}
                  unbilledSpendingKurus={unbilledLatest}
                  onPress={() =>
                    setExpandedCardId(isExpanded ? null : card.id)
                  }
                  onEditPress={() => openEditModal(card)}
                />

                <View style={styles.cardQuickBar}>
                  <Pressable
                    onPress={() => {
                      triggerHaptic("light");
                      setExpandedCardId(isExpanded ? null : card.id);
                    }}
                    style={[
                      styles.quickChip,
                      { backgroundColor: theme.surface, borderColor: theme.border },
                    ]}
                  >
                    <Text style={[styles.quickChipText, { color: theme.textSecondary }]}>
                      {isExpanded
                        ? "Ekstreleri Gizle ▲"
                        : `Ekstre Geçmişi (${cardStmts.length}) ▼`}
                    </Text>
                  </Pressable>

                  <Pressable
                    onPress={() => {
                      triggerHaptic("light");
                      onNavigateToScanCard(card.id);
                    }}
                    style={[
                      styles.quickChip,
                      { backgroundColor: theme.accentSoft, borderColor: theme.accent },
                    ]}
                  >
                    <Text style={[styles.quickChipText, { color: theme.accent }]}>
                      Ekran Görüntüsü Tara
                    </Text>
                  </Pressable>
                </View>

                {isExpanded && (
                  <View
                    style={[
                      styles.historyPanel,
                      { backgroundColor: theme.surface, borderColor: theme.border },
                    ]}
                  >
                    {cardStmts.length === 0 ? (
                      <Text style={[styles.noHistoryText, { color: theme.textMuted }]}>
                        Bu karta ait henüz ekstre kaydı yok.
                      </Text>
                    ) : (
                      cardStmts.map((stmt) => {
                        const statusLabel =
                          stmt.status === "paid"
                            ? "Ödendi"
                            : stmt.status === "min_paid"
                              ? "Asgari Ödendi"
                              : "Ödenmedi";
                        const statusBg =
                          stmt.status === "paid"
                            ? theme.successSoft
                            : stmt.status === "min_paid"
                              ? theme.accentSoft
                              : theme.dangerSoft;
                        const statusColor =
                          stmt.status === "paid"
                            ? theme.success
                            : stmt.status === "min_paid"
                              ? theme.accent
                              : theme.danger;

                        return (
                          <View
                            key={stmt.id}
                            style={[styles.stmtRow, { borderBottomColor: theme.border }]}
                          >
                            <View style={styles.stmtHeader}>
                              <Text style={[styles.stmtPeriod, TABULAR_NUMS, { color: theme.text }]}>
                                Dönem {stmt.period_key}
                              </Text>
                              <View style={[styles.stmtBadge, { backgroundColor: statusBg }]}>
                                <Text style={[styles.stmtBadgeText, { color: statusColor }]}>
                                  {statusLabel}
                                </Text>
                              </View>
                            </View>

                            <View style={styles.stmtMetrics}>
                              <Text style={[styles.stmtMetricText, TABULAR_NUMS, { color: theme.textSecondary }]}>
                                Ekstre: {formatTryKurus(stmt.statement_debt_kurus)}
                              </Text>
                              <Text style={[styles.stmtMetricText, TABULAR_NUMS, { color: theme.text }]}>
                                Kalan: {formatTryKurus(stmt.remaining_statement_debt_kurus)}
                              </Text>
                            </View>

                            <View style={styles.stmtMetrics}>
                              <Text style={[styles.stmtMetricText, TABULAR_NUMS, { color: theme.textMuted }]}>
                                Ödenen: {formatTryKurus(stmt.paid_amount_kurus)}
                              </Text>
                              <Text style={[styles.stmtMetricText, TABULAR_NUMS, { color: theme.textMuted }]}>
                                Son Ödeme: {formatIsoDateShortTr(stmt.due_date)}
                              </Text>
                            </View>

                            {stmt.status !== "paid" && (
                              <Pressable
                                onPress={() => {
                                  triggerHaptic("light");
                                  onNavigateTab("plan");
                                }}
                                style={[
                                  styles.payShortcutBtn,
                                  { backgroundColor: theme.accentSoft },
                                ]}
                              >
                                <Text style={[styles.payShortcutText, { color: theme.accent }]}>
                                  Ödeme Planında Aç →
                                </Text>
                              </Pressable>
                            )}
                          </View>
                        );
                      })
                    )}

                    {(paymentsByCard.get(card.id)?.length ?? 0) > 0 && (
                      <View style={styles.recentPayBox}>
                        <Text style={[styles.recentPayTitle, { color: theme.textSecondary }]}>
                          Son Ödemeler
                        </Text>
                        {(paymentsByCard.get(card.id) ?? []).slice(0, 3).map((pay) => (
                          <View key={pay.id} style={styles.stmtMetrics}>
                            <Text style={[styles.stmtMetricText, TABULAR_NUMS, { color: theme.success }]}>
                              +{formatTryKurus(pay.amount_kurus)}
                            </Text>
                            <Text style={[styles.stmtMetricText, TABULAR_NUMS, { color: theme.textMuted }]}>
                              {formatIsoDateShortTr(pay.paid_at.slice(0, 10))}
                            </Text>
                          </View>
                        ))}
                      </View>
                    )}
                  </View>
                )}
              </View>
            );
          })
        )}
      </ScrollView>

      {/* Add / Edit Card Modal */}
      <Modal
        visible={modalVisible}
        animationType="slide"
        transparent
        onRequestClose={() => setModalVisible(false)}
      >
        <View style={styles.modalBackdrop}>
          <View
            style={[
              styles.modalSheet,
              { backgroundColor: theme.surface, borderColor: theme.borderStrong },
            ]}
          >
            <View style={styles.modalHeader}>
              <Text style={[styles.modalTitle, { color: theme.text }]}>
                {form.editingCardId ? "Kartı Düzenle" : "Yeni Kart Ekle"}
              </Text>
              <Pressable onPress={() => setModalVisible(false)}>
                <Text style={[styles.modalClose, { color: theme.textSecondary }]}>
                  Kapat
                </Text>
              </Pressable>
            </View>

            <ScrollView contentContainerStyle={styles.modalScroll}>
              <Text style={[styles.inputLabel, { color: theme.textSecondary }]}>
                Banka Seçimi
              </Text>
              <View style={styles.bankGrid}>
                {BANK_ORDER.map((bk) => {
                  const pal = BANK_CARD_PALETTES[bk];
                  const active = form.bankKey === bk;
                  return (
                    <Pressable
                      key={bk}
                      onPress={() => {
                        triggerHaptic("selection");
                        setForm((prev) => ({ ...prev, bankKey: bk }));
                      }}
                      style={[
                        styles.bankChip,
                        {
                          backgroundColor: active
                            ? pal.startColor
                            : theme.surfaceElevated,
                          borderColor: active ? pal.accentColor : theme.border,
                        },
                      ]}
                    >
                      <Text
                        style={[
                          styles.bankChipText,
                          { color: active ? "#FFFFFF" : theme.text },
                        ]}
                      >
                        {pal.displayName}
                      </Text>
                    </Pressable>
                  );
                })}
              </View>

              <Text style={[styles.inputLabel, { color: theme.textSecondary }]}>
                Kart Adı / Rumuz
              </Text>
              <TextInput
                value={form.cardAlias}
                onChangeText={(t) => setForm((p) => ({ ...p, cardAlias: t }))}
                placeholder="Örn: DenizBonus Platinum"
                placeholderTextColor={theme.textMuted}
                style={[
                  styles.input,
                  {
                    backgroundColor: theme.surfaceElevated,
                    borderColor: theme.borderStrong,
                    color: theme.text,
                  },
                ]}
              />

              <View style={styles.twoCol}>
                <View style={styles.colItem}>
                  <Text style={[styles.inputLabel, { color: theme.textSecondary }]}>
                    Son 4 Hane
                  </Text>
                  <TextInput
                    value={form.last4}
                    onChangeText={(t) =>
                      setForm((p) => ({ ...p, last4: t.replace(/\D/g, "").slice(0, 4) }))
                    }
                    placeholder="1234"
                    placeholderTextColor={theme.textMuted}
                    keyboardType="number-pad"
                    maxLength={4}
                    style={[
                      styles.input,
                      TABULAR_NUMS,
                      {
                        backgroundColor: theme.surfaceElevated,
                        borderColor: theme.borderStrong,
                        color: theme.text,
                      },
                    ]}
                  />
                </View>

                <View style={styles.colItem}>
                  <Text style={[styles.inputLabel, { color: theme.textSecondary }]}>
                    Hesap Kesim Günü (1-31)
                  </Text>
                  <TextInput
                    value={form.statementDayText}
                    onChangeText={(t) =>
                      setForm((p) => ({ ...p, statementDayText: t }))
                    }
                    keyboardType="number-pad"
                    style={[
                      styles.input,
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

              <View style={styles.twoCol}>
                <View style={styles.colItem}>
                  <Text style={[styles.inputLabel, { color: theme.textSecondary }]}>
                    Toplam Limit (TL)
                  </Text>
                  <TextInput
                    value={form.totalLimitText}
                    onChangeText={(t) =>
                      setForm((p) => ({ ...p, totalLimitText: t }))
                    }
                    keyboardType="decimal-pad"
                    style={[
                      styles.input,
                      TABULAR_NUMS,
                      {
                        backgroundColor: theme.surfaceElevated,
                        borderColor: theme.borderStrong,
                        color: theme.text,
                      },
                    ]}
                  />
                </View>

                <View style={styles.colItem}>
                  <Text style={[styles.inputLabel, { color: theme.textSecondary }]}>
                    Kullanılabilir Limit (TL)
                  </Text>
                  <TextInput
                    value={form.availableLimitText}
                    onChangeText={(t) =>
                      setForm((p) => ({ ...p, availableLimitText: t }))
                    }
                    keyboardType="decimal-pad"
                    style={[
                      styles.input,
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

              <View style={styles.twoCol}>
                <View style={styles.colItem}>
                  <Text style={[styles.inputLabel, { color: theme.textSecondary }]}>
                    Son Ödeme Ofseti (Gün)
                  </Text>
                  <TextInput
                    value={form.dueOffsetText}
                    onChangeText={(t) =>
                      setForm((p) => ({ ...p, dueOffsetText: t }))
                    }
                    keyboardType="number-pad"
                    style={[
                      styles.input,
                      TABULAR_NUMS,
                      {
                        backgroundColor: theme.surfaceElevated,
                        borderColor: theme.borderStrong,
                        color: theme.text,
                      },
                    ]}
                  />
                </View>

                <View style={styles.colItem}>
                  <Text style={[styles.inputLabel, { color: theme.textSecondary }]}>
                    Özel Asgari % (Opsiyonel)
                  </Text>
                  <TextInput
                    value={form.customMinRatioText}
                    onChangeText={(t) =>
                      setForm((p) => ({ ...p, customMinRatioText: t }))
                    }
                    placeholder="BDDK"
                    placeholderTextColor={theme.textMuted}
                    keyboardType="decimal-pad"
                    style={[
                      styles.input,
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

              <Text style={[styles.inputLabel, { color: theme.textSecondary }]}>
                Özel Aylık Akdi Faiz % (Opsiyonel)
              </Text>
              <TextInput
                value={form.monthlyRateText}
                onChangeText={(t) =>
                  setForm((p) => ({ ...p, monthlyRateText: t }))
                }
                placeholder="Örn: 4.50 (Varsayılan TCMB)"
                placeholderTextColor={theme.textMuted}
                keyboardType="decimal-pad"
                style={[
                  styles.input,
                  TABULAR_NUMS,
                  {
                    backgroundColor: theme.surfaceElevated,
                    borderColor: theme.borderStrong,
                    color: theme.text,
                  },
                ]}
              />

              <View style={styles.switchRow}>
                <Text style={[styles.switchLabel, { color: theme.text }]}>
                  Aktif Kart (Önerilerde ve Toplamlarda Kullan)
                </Text>
                <Switch
                  value={form.isActive}
                  onValueChange={(v) => setForm((p) => ({ ...p, isActive: v }))}
                  trackColor={{ true: theme.accent, false: theme.surfaceMuted }}
                />
              </View>

              {formError && (
                <View style={[styles.errorBox, { backgroundColor: theme.dangerSoft }]}>
                  <Text style={[styles.errorText, { color: theme.danger }]}>
                    {formError}
                  </Text>
                </View>
              )}

              <Pressable
                disabled={saving}
                onPress={() => void handleSaveCard()}
                style={({ pressed }) => [
                  styles.saveBtn,
                  {
                    backgroundColor: theme.accent,
                    opacity: saving ? 0.6 : pressed ? 0.85 : 1,
                  },
                ]}
              >
                <Text style={styles.addBtnText}>
                  {saving ? "Kaydediliyor..." : "Kartı Kaydet"}
                </Text>
              </Pressable>

              {form.editingCardId && (
                <Pressable
                  disabled={saving}
                  onPress={() => void handleDeleteCard(form.editingCardId!)}
                  style={[
                    styles.deleteBtn,
                    { backgroundColor: theme.dangerSoft, borderColor: theme.danger },
                  ]}
                >
                  <Text style={[styles.deleteBtnText, { color: theme.danger }]}>
                    {confirmDeleteId === form.editingCardId
                      ? "Silmeyi Onayla (Tekrar Dokunun)"
                      : "Kartı Sil"}
                  </Text>
                </Pressable>
              )}
            </ScrollView>
          </View>
        </View>
      </Modal>
    </View>
  );
};

const styles = StyleSheet.create({
  screen: { flex: 1 },
  content: { padding: 18, paddingBottom: 118, gap: 16 },
  headerRow: {
    flexDirection: "row",
    justifyContent: "space-between",
    alignItems: "center",
    gap: 12,
  },
  title: { fontSize: 28, fontWeight: "800", letterSpacing: -0.6 },
  subtitle: { fontSize: 13, fontWeight: "500", marginTop: 2 },
  addBtn: {
    borderRadius: 14,
    paddingHorizontal: 14,
    paddingVertical: 10,
  },
  addBtnText: { color: "#FFFFFF", fontSize: 14, fontWeight: "700" },
  feedbackBox: { borderRadius: 14, padding: 12 },
  feedbackText: { fontSize: 13, fontWeight: "600" },
  emptyCard: { borderRadius: 20, borderWidth: 1, padding: 20, gap: 12 },
  emptyTitle: { fontSize: 17, fontWeight: "700" },
  emptyBody: { fontSize: 13, lineHeight: 19 },
  emptyCta: { alignSelf: "flex-start", borderRadius: 14, paddingHorizontal: 16, paddingVertical: 10 },
  cardGroup: { gap: 8 },
  cardQuickBar: { flexDirection: "row", gap: 8 },
  quickChip: {
    flex: 1,
    borderRadius: 12,
    borderWidth: 1,
    paddingVertical: 9,
    alignItems: "center",
  },
  quickChipText: { fontSize: 12, fontWeight: "700" },
  historyPanel: {
    borderRadius: 18,
    borderWidth: 1,
    padding: 14,
    gap: 10,
  },
  noHistoryText: { fontSize: 13, textAlign: "center", paddingVertical: 8 },
  stmtRow: {
    borderBottomWidth: 1,
    paddingBottom: 10,
    gap: 6,
  },
  stmtHeader: {
    flexDirection: "row",
    justifyContent: "space-between",
    alignItems: "center",
  },
  stmtPeriod: { fontSize: 14, fontWeight: "700" },
  stmtBadge: { borderRadius: 999, paddingHorizontal: 9, paddingVertical: 3 },
  stmtBadgeText: { fontSize: 11, fontWeight: "700" },
  stmtMetrics: { flexDirection: "row", justifyContent: "space-between" },
  stmtMetricText: { fontSize: 12, fontWeight: "600" },
  payShortcutBtn: {
    alignSelf: "flex-start",
    borderRadius: 10,
    paddingHorizontal: 10,
    paddingVertical: 6,
    marginTop: 2,
  },
  payShortcutText: { fontSize: 12, fontWeight: "700" },
  recentPayBox: { gap: 4, paddingTop: 4 },
  recentPayTitle: { fontSize: 12, fontWeight: "700" },
  modalBackdrop: {
    flex: 1,
    backgroundColor: "rgba(0,0,0,0.58)",
    justifyContent: "flex-end",
  },
  modalSheet: {
    maxHeight: "90%",
    borderTopLeftRadius: 26,
    borderTopRightRadius: 26,
    borderWidth: 1,
    padding: 20,
    gap: 12,
  },
  modalHeader: {
    flexDirection: "row",
    justifyContent: "space-between",
    alignItems: "center",
  },
  modalTitle: { fontSize: 20, fontWeight: "800" },
  modalClose: { fontSize: 15, fontWeight: "600" },
  modalScroll: { gap: 10, paddingBottom: 24 },
  inputLabel: { fontSize: 12, fontWeight: "600", marginTop: 4 },
  bankGrid: { flexDirection: "row", flexWrap: "wrap", gap: 8 },
  bankChip: {
    borderRadius: 12,
    borderWidth: 1,
    paddingHorizontal: 12,
    paddingVertical: 9,
  },
  bankChipText: { fontSize: 13, fontWeight: "700" },
  input: {
    borderRadius: 12,
    borderWidth: 1,
    paddingHorizontal: 12,
    paddingVertical: 10,
    fontSize: 15,
    fontWeight: "600",
  },
  twoCol: { flexDirection: "row", gap: 10 },
  colItem: { flex: 1, gap: 4 },
  switchRow: {
    flexDirection: "row",
    justifyContent: "space-between",
    alignItems: "center",
    marginTop: 6,
  },
  switchLabel: { fontSize: 13, fontWeight: "600", flex: 1, paddingRight: 10 },
  errorBox: { borderRadius: 12, padding: 10 },
  errorText: { fontSize: 13, fontWeight: "600" },
  saveBtn: {
    borderRadius: 14,
    paddingVertical: 14,
    alignItems: "center",
    marginTop: 6,
  },
  deleteBtn: {
    borderRadius: 14,
    borderWidth: 1,
    paddingVertical: 12,
    alignItems: "center",
  },
  deleteBtnText: { fontSize: 13, fontWeight: "700" },
});
