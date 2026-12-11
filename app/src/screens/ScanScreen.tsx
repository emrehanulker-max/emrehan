import React, { useEffect, useMemo, useState } from "react";
import {
  ActivityIndicator,
  Image,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from "react-native";
import { CropProofCard } from "../components/CropProofCard";
import { BANK_PROFILES, CANONICAL_FIELD_KEYS } from "../domain/bankProfiles";
import {
  buildOptimisticStatementReconciliation,
  formatTryKurus,
} from "../domain/financeEngine";
import { parseBankBlocks } from "../domain/ocrParser";
import type {
  BankKey,
  CanonicalFieldKey,
  Card,
  CardCreateInput,
  FinanceRules,
  OcrAnalysisFieldPayload,
  OcrAnalysisResponse,
  OcrReconciliationHint,
  OcrTextBlock,
  ReconcileMode,
  Statement,
  StatementUpsertInput,
} from "../domain/types";
import { validateExtraction } from "../domain/validator";
import {
  type KartPilotApiClient,
  type ScreenshotUploadItem,
} from "../services/apiClient";
import { executeWithConnectivityProbe } from "../services/connectivity";
import type { OfflineSnapshot, OfflineSyncStore } from "../services/offlineStore";
import { PatcherBridge } from "../shell/PatcherBridge";
import {
  BANK_CARD_PALETTES,
  TABULAR_NUMS,
  formatKurusForInput,
  parseManualMoneyToKurus,
  triggerHaptic,
  type ThemeTokens,
} from "../theme/tokens";
import type { AppTabKey } from "./DashboardScreen";

export interface ScanScreenProps {
  theme: ThemeTokens;
  cards: readonly Card[];
  statements: readonly Statement[];
  financeRules: FinanceRules;
  preselectedCardId: string | null;
  apiClient: KartPilotApiClient;
  offlineStore: OfflineSyncStore;
  onRefresh: () => Promise<void>;
  onConnectivityChange: (online: boolean) => void;
  onUpsertLocalSnapshot: (
    updater: (prev: OfflineSnapshot) => OfflineSnapshot,
  ) => Promise<void>;
  onNavigateTab: (tab: AppTabKey) => void;
}

interface PickedImageItem {
  id: string;
  uri: string;
  name: string;
  mimeType: string;
  file?: Blob;
}

const ORDERED_PROOF_FIELDS: readonly CanonicalFieldKey[] = [
  "statement_debt_kurus",
  "remaining_statement_debt_kurus",
  "min_payment_kurus",
  "remaining_min_payment_kurus",
  "unbilled_spending_kurus",
  "statement_date",
  "due_date",
  "total_limit_kurus",
  "available_limit_kurus",
];

const MONEY_FIELDS = new Set<CanonicalFieldKey>([
  "statement_debt_kurus",
  "remaining_statement_debt_kurus",
  "min_payment_kurus",
  "remaining_min_payment_kurus",
  "unbilled_spending_kurus",
  "total_limit_kurus",
  "available_limit_kurus",
]);

const RECONCILE_CHOICES: ReadonlyArray<{
  mode: ReconcileMode;
  title: string;
  desc: string;
}> = [
  {
    mode: "sync_remaining",
    title: "Kalan Bakiyeyi Senkronize Et (Önerilen)",
    desc: "Daha önce ödenen tutarı korur, kalan borcu yeni görüntüyle uzlaştırır.",
  },
  {
    mode: "preserve_payments",
    title: "Önceki Ödemeleri Koru",
    desc: "Ödenen tutarları düşmeden dönem borcunu günceller.",
  },
  {
    mode: "replace",
    title: "Üzerine Yaz",
    desc: "Mevcut ekstre kaydını yeni okunan değerlerle tamamen değiştirir.",
  },
];

function createUuid(): string {
  const c = globalThis.crypto;
  if (c && typeof c.randomUUID === "function") {
    return c.randomUUID();
  }
  return `id-${Date.now().toString(36)}-${Math.floor(Math.random() * 1e6).toString(36)}`;
}

async function toUploadItem(item: PickedImageItem): Promise<ScreenshotUploadItem> {
  if (item.file) {
    return item.file;
  }
  if (Platform.OS === "web") {
    const resp = await fetch(item.uri);
    return resp.blob();
  }
  return {
    uri: item.uri,
    name: item.name,
    type: item.mimeType || "image/png",
  };
}

function buildLocalReconciliationHint(
  statements: readonly Statement[],
  cardId: string | null,
  statementDate: string | null,
): OcrReconciliationHint | null {
  if (!cardId || !statementDate) return null;
  const periodKey = statementDate.slice(0, 7);
  const hit = statements.find(
    (s) =>
      s.card_id === cardId &&
      s.paid_amount_kurus > 0 &&
      (s.statement_date === statementDate || s.period_key === periodKey),
  );
  if (!hit) return null;

  return {
    statement_id: hit.id,
    period_key: hit.period_key,
    statement_date: hit.statement_date,
    existing_statement_debt_kurus: hit.statement_debt_kurus,
    remaining_statement_debt_kurus: hit.remaining_statement_debt_kurus,
    paid_amount_kurus: hit.paid_amount_kurus,
    status: hit.status,
    recommended_reconcile_mode: "sync_remaining",
    message: `Bu dönem (${hit.period_key}) için daha önce ${formatTryKurus(hit.paid_amount_kurus)} ödeme kaydedilmiş; çift sayımı önlemek için kalan borç uzlaştırması önerilir.`,
  };
}

export const ScanScreen: React.FC<ScanScreenProps> = ({
  theme,
  cards,
  statements,
  financeRules,
  preselectedCardId,
  apiClient,
  offlineStore,
  onRefresh,
  onConnectivityChange,
  onUpsertLocalSnapshot,
  onNavigateTab,
}) => {
  const [selectedCardId, setSelectedCardId] = useState<string | null>(
    preselectedCardId,
  );
  const [hintBank, setHintBank] = useState<BankKey | null>(null);
  const [selectedImages, setSelectedImages] = useState<PickedImageItem[]>([]);
  const [analyzing, setAnalyzing] = useState(false);
  const [analysis, setAnalysis] = useState<OcrAnalysisResponse | null>(null);
  const [isOfflineSingleEngine, setIsOfflineSingleEngine] = useState(false);
  const [scanError, setScanError] = useState<string | null>(null);

  const [editedFields, setEditedFields] = useState<Record<CanonicalFieldKey, string>>(
    () =>
      Object.fromEntries(
        CANONICAL_FIELD_KEYS.map((k) => [k, ""]),
      ) as Record<CanonicalFieldKey, string>,
  );
  const [confirmedFields, setConfirmedFields] = useState<
    Record<CanonicalFieldKey, boolean>
  >(
    () =>
      Object.fromEntries(
        CANONICAL_FIELD_KEYS.map((k) => [k, false]),
      ) as Record<CanonicalFieldKey, boolean>,
  );
  const [reconcileMode, setReconcileMode] =
    useState<ReconcileMode>("sync_remaining");
  const [saving, setSaving] = useState(false);
  const [saveFeedback, setSaveFeedback] = useState<string | null>(null);
  const [savedOnline, setSavedOnline] = useState<boolean>(true);

  useEffect(() => {
    if (preselectedCardId) {
      setSelectedCardId(preselectedCardId);
    }
  }, [preselectedCardId]);

  const selectedCard = useMemo(
    () => cards.find((c) => c.id === selectedCardId) ?? null,
    [cards, selectedCardId],
  );

  const effectiveReconciliationHint = useMemo(() => {
    if (!analysis) return null;
    if (analysis.reconciliation_hint) {
      return analysis.reconciliation_hint;
    }
    const stmtDate = editedFields.statement_date.trim() || null;
    return buildLocalReconciliationHint(
      statements,
      selectedCard?.id ?? null,
      stmtDate,
    );
  }, [analysis, editedFields.statement_date, selectedCard?.id, statements]);

  // Web clipboard paste support for effortless desktop screenshot scanning
  useEffect(() => {
    if (Platform.OS !== "web" || typeof window === "undefined") {
      return;
    }
    const handlePaste = (event: ClipboardEvent) => {
      const items = event.clipboardData?.items;
      if (!items) return;
      const added: PickedImageItem[] = [];
      for (let i = 0; i < items.length; i += 1) {
        const item = items[i];
        if (item.type.startsWith("image/")) {
          const blob = item.getAsFile();
          if (blob) {
            const url = URL.createObjectURL(blob);
            added.push({
              id: createUuid(),
              uri: url,
              name: blob.name || `pano-${Date.now()}.png`,
              mimeType: blob.type || "image/png",
              file: blob,
            });
          }
        }
      }
      if (added.length > 0) {
        setSelectedImages((prev) => [...prev, ...added]);
        setScanError(null);
      }
    };
    window.addEventListener("paste", handlePaste);
    return () => window.removeEventListener("paste", handlePaste);
  }, []);

  const populateEditableState = (res: OcrAnalysisResponse) => {
    const nextEdited = {} as Record<CanonicalFieldKey, string>;
    const nextConfirmed = {} as Record<CanonicalFieldKey, boolean>;
    for (const key of CANONICAL_FIELD_KEYS) {
      const field = res.fields[key];
      if (MONEY_FIELDS.has(key)) {
        if (typeof field.value === "number") {
          nextEdited[key] = formatKurusForInput(field.value);
        } else {
          nextEdited[key] = field.raw_text ?? "";
        }
      } else {
        nextEdited[key] =
          typeof field.value === "string"
            ? field.value
            : field.raw_text ?? "";
      }
      nextConfirmed[key] = field.status === "verified";
    }
    setEditedFields(nextEdited);
    setConfirmedFields(nextConfirmed);
    if (res.reconciliation_hint) {
      setReconcileMode(res.reconciliation_hint.recommended_reconcile_mode);
    }
  };

  const handlePickScreenshots = async () => {
    triggerHaptic("light");
    setScanError(null);
    setSaveFeedback(null);

    try {
      const ImagePicker = await import("expo-image-picker");
      if (Platform.OS === "ios") {
        const perm = await ImagePicker.requestMediaLibraryPermissionsAsync();
        if (!perm.granted) {
          setScanError(
            "Fotoğraf arşivine erişim izni reddedildi. Ayarlar'dan izin verebilirsiniz.",
          );
          return;
        }
      }

      const result = await ImagePicker.launchImageLibraryAsync({
        mediaTypes: ["images"],
        allowsMultipleSelection: true,
        orderedSelection: true,
        quality: 1,
      });

      if (result.canceled || !result.assets || result.assets.length === 0) {
        return;
      }

      const picked: PickedImageItem[] = result.assets.map((asset, idx) => ({
        id: createUuid(),
        uri: asset.uri,
        name: asset.fileName ?? `ekran-${selectedImages.length + idx + 1}.png`,
        mimeType: asset.mimeType ?? "image/png",
        file: asset.file,
      }));
      setSelectedImages((prev) => [...prev, ...picked]);
    } catch (err) {
      setScanError(
        err instanceof Error ? err.message : "Ekran görüntüsü seçilemedi.",
      );
    }
  };

  const runOfflineAppleVisionAnalysis = async (
    visionBlocks: OcrTextBlock[],
    effectiveHint: BankKey | null,
  ): Promise<OcrAnalysisResponse> => {
    const parsed = parseBankBlocks(visionBlocks, effectiveHint);
    const report = validateExtraction(
      parsed,
      null,
      selectedCard?.total_limit_kurus ?? null,
      financeRules,
    );

    const fieldsPayload = {} as Record<CanonicalFieldKey, OcrAnalysisFieldPayload>;
    for (const key of CANONICAL_FIELD_KEYS) {
      const fVal = report.fields[key];
      let cropDataUri: string | null = null;
      const srcImg = selectedImages[fVal.source_image_index];
      if (fVal.bbox && srcImg) {
        try {
          cropDataUri = await PatcherBridge.cropRegionNative(
            srcImg.uri,
            fVal.bbox,
          );
        } catch {
          cropDataUri = null;
        }
      }
      fieldsPayload[key] = {
        value: fVal.value,
        raw_text: fVal.raw_text,
        status: fVal.status,
        reasons: fVal.reasons,
        confidence: fVal.confidence,
        crop_data_uri: cropDataUri,
        source_image_index: fVal.source_image_index,
      };
    }

    const stmtDateVal = fieldsPayload.statement_date.value;
    const stmtDateStr = typeof stmtDateVal === "string" ? stmtDateVal : null;
    const reconHint = buildLocalReconciliationHint(
      statements,
      selectedCard?.id ?? null,
      stmtDateStr,
    );

    return {
      bank_key: parsed.bank_key,
      bank_name: parsed.bank_name,
      engines_used: ["apple_vision_offline"],
      dark_theme_detected: false,
      fields: fieldsPayload,
      validation_summary: {
        zero_error_ready: report.zero_error_ready,
        warnings: [
          "Pi 4 sunucusuna erişilemediği için yalnızca cihaz içi Apple Vision tek motor analizi çalıştı.",
          ...report.warnings,
        ],
      },
      reconciliation_hint: reconHint,
    };
  };

  const handleAnalyze = async () => {
    if (selectedImages.length === 0) {
      setScanError("Lütfen önce en az bir banka ekran görüntüsü seçin.");
      return;
    }

    triggerHaptic("medium");
    setAnalyzing(true);
    setScanError(null);
    setSaveFeedback(null);
    setIsOfflineSingleEngine(false);

    const effectiveHint = hintBank ?? selectedCard?.bank_key ?? null;
    const visionBlocks: OcrTextBlock[] = [];

    try {
      if (PatcherBridge.isAppleVisionAvailable()) {
        for (let idx = 0; idx < selectedImages.length; idx += 1) {
          const res = await PatcherBridge.recognizeImageNative(
            selectedImages[idx].uri,
          );
          if (res?.blocks) {
            for (const blk of res.blocks) {
              visionBlocks.push({
                ...blk,
                source_image_index: idx,
              });
            }
          }
        }
      }

      const outcome = await executeWithConnectivityProbe<
        | { mode: "online"; result: OcrAnalysisResponse }
        | { mode: "offline"; result: OcrAnalysisResponse | null }
      >({
        serverUrl: apiClient.serverUrl,
        onConnectivityChange,
        runOnline: async () => {
          const uploadItems = await Promise.all(selectedImages.map(toUploadItem));
          const serverRes = await apiClient.analyzeScreenshots({
            images: uploadItems,
            card_id: selectedCard?.id ?? null,
            hint_bank: effectiveHint,
            ios_vision_blocks: visionBlocks.length > 0 ? visionBlocks : null,
          });
          return { mode: "online", result: serverRes };
        },
        runOfflineFallback: async () => {
          if (visionBlocks.length === 0) {
            return { mode: "offline", result: null };
          }
          const offlineRes = await runOfflineAppleVisionAnalysis(
            visionBlocks,
            effectiveHint,
          );
          return { mode: "offline", result: offlineRes };
        },
      });

      if (outcome.mode === "online") {
        setAnalysis(outcome.result);
        populateEditableState(outcome.result);
        setIsOfflineSingleEngine(false);
        triggerHaptic(
          outcome.result.validation_summary.zero_error_ready
            ? "success"
            : "warning",
        );
        return;
      }

      if (outcome.result !== null) {
        setAnalysis(outcome.result);
        populateEditableState(outcome.result);
        setIsOfflineSingleEngine(true);
        triggerHaptic("warning");
        return;
      }

      setScanError(
        "Raspberry Pi 4 sunucusuna bağlanılamadı ve bu cihazda yerel Apple Vision motoru mevcut değil.",
      );
      triggerHaptic("error");
    } catch (err) {
      setScanError(
        err instanceof Error ? err.message : "Ekran görüntüsü analiz edilemedi.",
      );
      triggerHaptic("error");
    } finally {
      setAnalyzing(false);
    }
  };

  const unresolvedWarningsCount = useMemo(() => {
    if (!analysis) return 0;
    return ORDERED_PROOF_FIELDS.filter(
      (k) => analysis.fields[k].status === "needs_review" && !confirmedFields[k],
    ).length;
  }, [analysis, confirmedFields]);

  const handleSaveStatement = async () => {
    if (!analysis) return;

    if (unresolvedWarningsCount > 0) {
      setScanError(
        `Lütfen kaydetmeden önce '⚠ Kontrol Et' işaretli ${unresolvedWarningsCount} alanı kontrol edip onaylayın.`,
      );
      triggerHaptic("warning");
      return;
    }

    const statementDebtKurus = parseManualMoneyToKurus(
      editedFields.statement_debt_kurus,
    );
    const remainingDebtKurus = parseManualMoneyToKurus(
      editedFields.remaining_statement_debt_kurus,
    );
    const minPayKurus = parseManualMoneyToKurus(editedFields.min_payment_kurus);
    const remainingMinKurus = parseManualMoneyToKurus(
      editedFields.remaining_min_payment_kurus,
    );
    const unbilledKurus = parseManualMoneyToKurus(
      editedFields.unbilled_spending_kurus,
    );
    const totalLimitKurus = parseManualMoneyToKurus(
      editedFields.total_limit_kurus,
    );
    const availLimitKurus = parseManualMoneyToKurus(
      editedFields.available_limit_kurus,
    );

    const parsedMoneyPairs: ReadonlyArray<[CanonicalFieldKey, number | null, string]> = [
      ["statement_debt_kurus", statementDebtKurus, "Dönem Borcu"],
      ["remaining_statement_debt_kurus", remainingDebtKurus, "Kalan Ekstre Borcu"],
      ["min_payment_kurus", minPayKurus, "Asgari Ödeme"],
      ["remaining_min_payment_kurus", remainingMinKurus, "Kalan Asgari"],
      ["unbilled_spending_kurus", unbilledKurus, "Dönem İçi Harcama"],
      ["total_limit_kurus", totalLimitKurus, "Toplam Limit"],
      ["available_limit_kurus", availLimitKurus, "Kullanılabilir Limit"],
    ];
    for (const [fkey, parsedVal, label] of parsedMoneyPairs) {
      if (editedFields[fkey].trim().length > 0 && parsedVal === null) {
        setScanError(
          `${label} alanındaki tutar geçersiz; lütfen 14.250,75 TL biçiminde düzeltin.`,
        );
        triggerHaptic("warning");
        return;
      }
    }

    const stmtDate = editedFields.statement_date.trim() || null;
    const dueDate = editedFields.due_date.trim() || null;

    if (stmtDate && !/^\d{4}-\d{2}-\d{2}$/.test(stmtDate)) {
      setScanError("Hesap Kesim Tarihi YYYY-AA-GG biçiminde olmalıdır.");
      return;
    }
    if (dueDate && !/^\d{4}-\d{2}-\d{2}$/.test(dueDate)) {
      setScanError("Son Ödeme Tarihi YYYY-AA-GG biçiminde olmalıdır.");
      return;
    }

    const effectiveBankKey: BankKey =
      analysis.bank_key ?? hintBank ?? selectedCard?.bank_key ?? "denizbank";
    const profile = BANK_PROFILES[effectiveBankKey];

    setSaving(true);
    setScanError(null);
    setSaveFeedback(null);

    try {
      let targetCardId = selectedCard?.id ?? null;

      // Auto-create a card seamlessly if user scanned without picking one first
      if (!targetCardId) {
        const newCardId = createUuid();
        const pal = BANK_CARD_PALETTES[effectiveBankKey];
        const parsedDay = stmtDate ? parseInt(stmtDate.slice(8, 10), 10) : 15;
        const cardInput: CardCreateInput = {
          id: newCardId,
          bank_key: effectiveBankKey,
          bank_name: profile.displayName,
          card_alias: `${profile.displayName} Kartım`,
          card_color: pal.startColor,
          total_limit_kurus: totalLimitKurus ?? 5_000_000,
          available_limit_kurus:
            availLimitKurus ?? totalLimitKurus ?? 5_000_000,
          statement_day: Number.isFinite(parsedDay) ? parsedDay : 15,
          due_day_offset: 10,
          is_active: true,
        };

        targetCardId = await executeWithConnectivityProbe({
          serverUrl: apiClient.serverUrl,
          onConnectivityChange,
          runOnline: async () => {
            const created = await apiClient.createCard(cardInput);
            return created.id;
          },
          runOfflineFallback: async () => {
            await offlineStore.enqueueMutation(
              "upsert_card",
              cardInput as unknown as Record<string, unknown>,
            );
            const nowIso = new Date().toISOString();
            await onUpsertLocalSnapshot((prev) => ({
              ...prev,
              cards: [
                ...prev.cards,
                {
                  id: newCardId,
                  bank_key: effectiveBankKey,
                  bank_name: profile.displayName,
                  card_alias: cardInput.card_alias,
                  last4: null,
                  card_color: pal.startColor,
                  total_limit_kurus: cardInput.total_limit_kurus ?? 0,
                  available_limit_kurus: cardInput.available_limit_kurus ?? 0,
                  statement_day: cardInput.statement_day,
                  due_day_offset: 10,
                  custom_min_ratio: null,
                  monthly_interest_rate: null,
                  is_active: true,
                  created_at: nowIso,
                  updated_at: nowIso,
                },
              ],
            }));
            return newCardId;
          },
        });
        setSelectedCardId(targetCardId);
      } else if (
        totalLimitKurus !== null &&
        availLimitKurus !== null &&
        availLimitKurus <= totalLimitKurus &&
        selectedCard
      ) {
        await executeWithConnectivityProbe({
          serverUrl: apiClient.serverUrl,
          onConnectivityChange,
          runOnline: async () => {
            await apiClient.updateCard(targetCardId!, {
              total_limit_kurus: totalLimitKurus,
              available_limit_kurus: availLimitKurus,
            });
          },
          runOfflineFallback: async () => {
            const limitUpsert: CardCreateInput = {
              id: selectedCard.id,
              bank_key: selectedCard.bank_key,
              bank_name: selectedCard.bank_name,
              card_alias: selectedCard.card_alias,
              last4: selectedCard.last4,
              card_color: selectedCard.card_color,
              total_limit_kurus: totalLimitKurus,
              available_limit_kurus: availLimitKurus,
              statement_day: selectedCard.statement_day,
              due_day_offset: selectedCard.due_day_offset,
              custom_min_ratio: selectedCard.custom_min_ratio,
              monthly_interest_rate: selectedCard.monthly_interest_rate,
              is_active: selectedCard.is_active,
            };
            await offlineStore.enqueueMutation(
              "upsert_card",
              limitUpsert as unknown as Record<string, unknown>,
            );
            const nowIso = new Date().toISOString();
            await onUpsertLocalSnapshot((prev) => ({
              ...prev,
              cards: prev.cards.map((c) =>
                c.id === selectedCard.id
                  ? {
                      ...c,
                      total_limit_kurus: totalLimitKurus,
                      available_limit_kurus: availLimitKurus,
                      updated_at: nowIso,
                    }
                  : c,
              ),
            }));
          },
        });
      }

      const periodKey =
        stmtDate?.slice(0, 7) ?? new Date().toISOString().slice(0, 7);

      const upsertPayload: StatementUpsertInput = {
        card_id: targetCardId,
        period_key: periodKey,
        currency: "TRY",
        statement_date: stmtDate,
        due_date: dueDate,
        statement_debt_kurus: statementDebtKurus,
        remaining_statement_debt_kurus: remainingDebtKurus,
        min_payment_kurus: minPayKurus,
        remaining_min_payment_kurus: remainingMinKurus,
        unbilled_spending_kurus: unbilledKurus,
        reconcile_mode: reconcileMode,
        verification_status: isOfflineSingleEngine
          ? "offline_vision_verified"
          : "verified",
        ocr_audit_json: {
          bank_key: effectiveBankKey,
          engines_used: analysis.engines_used,
          zero_error_ready: analysis.validation_summary.zero_error_ready,
          warnings: analysis.validation_summary.warnings,
        },
      };

      const savedToPi = await executeWithConnectivityProbe({
        serverUrl: apiClient.serverUrl,
        onConnectivityChange,
        runOnline: async () => {
          await apiClient.upsertStatement(upsertPayload);
          await onRefresh();
          return true;
        },
        runOfflineFallback: async () => {
          const existingStmt =
            statements.find(
              (s) =>
                s.card_id === targetCardId &&
                s.period_key === periodKey &&
                s.currency === "TRY",
            ) ?? null;
          const fallbackId =
            existingStmt?.id ??
            effectiveReconciliationHint?.statement_id ??
            createUuid();
          const nowIso = new Date().toISOString();
          const reconciledStmt = buildOptimisticStatementReconciliation({
            existing: existingStmt,
            input: { ...upsertPayload, id: fallbackId },
            card: selectedCard ?? {
              total_limit_kurus: totalLimitKurus ?? 0,
              custom_min_ratio: null,
            },
            rules: financeRules,
            fallbackId,
            nowIso,
          });

          await offlineStore.enqueueMutation(
            "upsert_statement",
            { ...upsertPayload, id: reconciledStmt.id } as unknown as Record<
              string,
              unknown
            >,
          );

          await onUpsertLocalSnapshot((prev) => ({
            ...prev,
            statements: [
              reconciledStmt,
              ...prev.statements.filter(
                (s) =>
                  s.id !== reconciledStmt.id &&
                  !(
                    s.card_id === targetCardId &&
                    s.period_key === periodKey &&
                    s.currency === "TRY"
                  ),
              ),
            ],
          }));
          return false;
        },
      });

      setSavedOnline(savedToPi);
      triggerHaptic("success");
      setSaveFeedback(
        savedToPi
          ? `${profile.displayName} (${periodKey}) ekstresi doğrulandı ve Pi 4'e kaydedildi.`
          : `${profile.displayName} (${periodKey}) çevrimdışı kuyruğa kaydedildi; Pi 4 bağlantısı dönünce otomatik aktarılır.`,
      );
    } catch (err) {
      triggerHaptic("error");
      setScanError(
        err instanceof Error ? err.message : "Ekstre kaydedilemedi.",
      );
    } finally {
      setSaving(false);
    }
  };

  return (
    <ScrollView
      style={[styles.screen, { backgroundColor: theme.background }]}
      contentContainerStyle={styles.content}
    >
      <Text style={[styles.title, { color: theme.text }]}>0-Hata Tara</Text>
      <Text style={[styles.subtitle, { color: theme.textSecondary }]}>
        Tek veya çoklu banka ekran görüntüsü seçin; kırpma kanıtlarıyla doğrulayarak kaydedin.
      </Text>

      {/* Card Selection */}
      <View
        style={[
          styles.panel,
          { backgroundColor: theme.surface, borderColor: theme.border },
        ]}
      >
        <Text style={[styles.label, { color: theme.textSecondary }]}>
          1. Kart Eşleştir (BDDK Limit & Kısmi Ödeme Kontrolü)
        </Text>
        <ScrollView horizontal showsHorizontalScrollIndicator={false}>
          <View style={styles.chipsRow}>
            <Pressable
              onPress={() => {
                triggerHaptic("selection");
                setSelectedCardId(null);
              }}
              style={[
                styles.chip,
                {
                  backgroundColor:
                    selectedCardId === null
                      ? theme.accent
                      : theme.surfaceElevated,
                  borderColor:
                    selectedCardId === null ? theme.accent : theme.border,
                },
              ]}
            >
              <Text
                style={[
                  styles.chipText,
                  { color: selectedCardId === null ? "#FFFFFF" : theme.text },
                ]}
              >
                Otomatik / Yeni Kart
              </Text>
            </Pressable>

            {cards.map((card) => {
              const active = selectedCardId === card.id;
              const pal = BANK_CARD_PALETTES[card.bank_key];
              return (
                <Pressable
                  key={card.id}
                  onPress={() => {
                    triggerHaptic("selection");
                    setSelectedCardId(card.id);
                    setHintBank(card.bank_key);
                  }}
                  style={[
                    styles.chip,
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
                      styles.chipText,
                      { color: active ? "#FFFFFF" : theme.text },
                    ]}
                  >
                    {card.bank_name} • {card.card_alias}
                  </Text>
                </Pressable>
              );
            })}
          </View>
        </ScrollView>

        <Text style={[styles.label, { color: theme.textSecondary, marginTop: 4 }]}>
          2. Banka Profili İpucu
        </Text>
        <ScrollView horizontal showsHorizontalScrollIndicator={false}>
          <View style={styles.chipsRow}>
            <Pressable
              onPress={() => {
                triggerHaptic("selection");
                setHintBank(null);
              }}
              style={[
                styles.chip,
                {
                  backgroundColor:
                    hintBank === null ? theme.accentSoft : theme.surfaceElevated,
                  borderColor: hintBank === null ? theme.accent : theme.border,
                },
              ]}
            >
              <Text
                style={[
                  styles.chipText,
                  { color: hintBank === null ? theme.accent : theme.text },
                ]}
              >
                Otomatik Algıla
              </Text>
            </Pressable>

            {(["denizbank", "ziraat", "isbank", "garanti"] as BankKey[]).map(
              (bk) => {
                const pal = BANK_CARD_PALETTES[bk];
                const active = hintBank === bk;
                return (
                  <Pressable
                    key={bk}
                    onPress={() => {
                      triggerHaptic("selection");
                      setHintBank(bk);
                    }}
                    style={[
                      styles.chip,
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
                        styles.chipText,
                        { color: active ? "#FFFFFF" : theme.text },
                      ]}
                    >
                      {pal.displayName}
                    </Text>
                  </Pressable>
                );
              },
            )}
          </View>
        </ScrollView>
      </View>

      {/* Multi-Screenshot Picker */}
      <View
        style={[
          styles.panel,
          { backgroundColor: theme.surface, borderColor: theme.borderStrong },
        ]}
      >
        <View style={styles.pickerHeader}>
          <Text style={[styles.label, { color: theme.textSecondary }]}>
            3. Ekran Görüntüleri ({selectedImages.length} seçili)
          </Text>
          {selectedImages.length > 0 && (
            <Pressable
              onPress={() => {
                setSelectedImages([]);
                setAnalysis(null);
                setScanError(null);
              }}
            >
              <Text style={[styles.clearText, { color: theme.danger }]}>
                Temizle
              </Text>
            </Pressable>
          )}
        </View>

        <Pressable
          onPress={() => void handlePickScreenshots()}
          style={({ pressed }) => [
            styles.pickZone,
            {
              backgroundColor: theme.surfaceElevated,
              borderColor: theme.accent,
              opacity: pressed ? 0.85 : 1,
            },
          ]}
        >
          <Text style={[styles.pickTitle, { color: theme.accent }]}>
            + Galeri / Dosyadan Ekran Görüntüsü Ekle
          </Text>
          <Text style={[styles.pickSub, { color: theme.textMuted }]}>
            {Platform.OS === "web"
              ? "Birden fazla görüntü seçebilir veya Ctrl+V ile yapıştırabilirsiniz."
              : "Özet ve Ekstre Detayı ekranlarını birlikte seçebilirsiniz."}
          </Text>
        </Pressable>

        {selectedImages.length > 0 && (
          <ScrollView horizontal showsHorizontalScrollIndicator={false}>
            <View style={styles.thumbStrip}>
              {selectedImages.map((img, idx) => (
                <View
                  key={img.id}
                  style={[
                    styles.thumbCard,
                    {
                      backgroundColor: theme.surfaceElevated,
                      borderColor: theme.border,
                    },
                  ]}
                >
                  <Image
                    source={{ uri: img.uri }}
                    style={styles.thumbImage}
                    resizeMode="cover"
                  />
                  <View style={styles.thumbFooter}>
                    <Text
                      style={[styles.thumbLabel, TABULAR_NUMS, { color: theme.text }]}
                      numberOfLines={1}
                    >
                      #{idx + 1}
                    </Text>
                    <Pressable
                      onPress={() =>
                        setSelectedImages((prev) =>
                          prev.filter((item) => item.id !== img.id),
                        )
                      }
                    >
                      <Text style={[styles.thumbRemove, { color: theme.danger }]}>
                        ✕
                      </Text>
                    </Pressable>
                  </View>
                </View>
              ))}
            </View>
          </ScrollView>
        )}

        <Pressable
          disabled={analyzing || selectedImages.length === 0}
          onPress={() => void handleAnalyze()}
          style={({ pressed }) => [
            styles.analyzeBtn,
            {
              backgroundColor:
                selectedImages.length === 0 ? theme.surfaceMuted : theme.accent,
              opacity: analyzing ? 0.68 : pressed ? 0.86 : 1,
            },
          ]}
        >
          {analyzing ? (
            <View style={styles.loadingRow}>
              <ActivityIndicator color="#FFFFFF" size="small" />
              <Text style={styles.analyzeBtnText}>
                Çift Motor Analiz Ediliyor...
              </Text>
            </View>
          ) : (
            <Text
              style={[
                styles.analyzeBtnText,
                selectedImages.length === 0 && { color: theme.textMuted },
              ]}
            >
              Ekran Görüntüsünü Analiz Et
            </Text>
          )}
        </Pressable>
      </View>

      {scanError && (
        <View
          style={[
            styles.errorBox,
            { backgroundColor: theme.dangerSoft, borderColor: theme.danger },
          ]}
        >
          <Text style={[styles.errorText, { color: theme.danger }]}>
            {scanError}
          </Text>
        </View>
      )}

      {saveFeedback && (
        <View
          style={[
            styles.successBox,
            { backgroundColor: theme.successSoft, borderColor: theme.success },
          ]}
        >
          <Text style={[styles.successText, { color: theme.success }]}>
            {saveFeedback}
          </Text>
          <Pressable
            onPress={() => onNavigateTab("dashboard")}
            style={[styles.goDashBtn, { backgroundColor: theme.success }]}
          >
            <Text style={styles.goDashBtnText}>Özete Dön →</Text>
          </Pressable>
        </View>
      )}

      {/* Mandatory Crop-Proof Confirmation Gate */}
      {analysis && (
        <View style={styles.proofSection}>
          <View
            style={[
              styles.engineBanner,
              {
                backgroundColor: isOfflineSingleEngine
                  ? theme.warningSoft
                  : theme.surface,
                borderColor: isOfflineSingleEngine
                  ? theme.warning
                  : theme.borderStrong,
              },
            ]}
          >
            <View style={styles.engineHeader}>
              <Text style={[styles.engineTitle, { color: theme.text }]}>
                {analysis.bank_name ?? "Banka Algılandı"}
              </Text>
              <View
                style={[
                  styles.engineBadge,
                  {
                    backgroundColor: isOfflineSingleEngine
                      ? theme.warning
                      : theme.successSoft,
                  },
                ]}
              >
                <Text
                  style={[
                    styles.engineBadgeText,
                    {
                      color: isOfflineSingleEngine ? "#000000" : theme.success,
                    },
                  ]}
                >
                  {isOfflineSingleEngine
                    ? "Çevrimdışı / Tek Motor"
                    : analysis.engines_used.includes("apple_vision")
                      ? "Çift Motor: Apple Vision + RapidOCR"
                      : "Sunucu OCR (RapidOCR)"}
                </Text>
              </View>
            </View>

            <Text style={[styles.engineSub, { color: theme.textSecondary }]}>
              {unresolvedWarningsCount > 0
                ? `${unresolvedWarningsCount} alan manuel kontrol bekliyor. Her değeri orijinal kırpma şeridiyle karşılaştırın.`
                : "Tüm okunan alanlar doğrulandı. Kaydetmeden önce kırpma kanıtlarını son kez gözden geçirin."}
            </Text>
          </View>

          {ORDERED_PROOF_FIELDS.map((fieldKey) => {
            const payload = analysis.fields[fieldKey];
            return (
              <CropProofCard
                key={fieldKey}
                fieldKey={fieldKey}
                theme={theme}
                status={payload.status}
                confidence={payload.confidence}
                reasons={payload.reasons}
                rawText={payload.raw_text}
                cropDataUri={payload.crop_data_uri}
                editedValueText={editedFields[fieldKey] ?? ""}
                confirmedByUser={confirmedFields[fieldKey] ?? false}
                onChangeText={(nextText) => {
                  setEditedFields((prev) => ({ ...prev, [fieldKey]: nextText }));
                  setConfirmedFields((prev) => ({ ...prev, [fieldKey]: true }));
                }}
                onConfirmField={() =>
                  setConfirmedFields((prev) => ({ ...prev, [fieldKey]: true }))
                }
              />
            );
          })}

          {/* Partial-Payment Reconciliation Selector */}
          {effectiveReconciliationHint && (
            <View
              style={[
                styles.reconPanel,
                {
                  backgroundColor: theme.surface,
                  borderColor: theme.accent,
                },
              ]}
            >
              <Text style={[styles.reconTitle, { color: theme.accent }]}>
                Kısmi Ödeme Uzlaştırması ({effectiveReconciliationHint.period_key})
              </Text>
              <Text style={[styles.reconBody, { color: theme.textSecondary }]}>
                {effectiveReconciliationHint.message}
              </Text>

              {RECONCILE_CHOICES.map((choice) => {
                const active = reconcileMode === choice.mode;
                return (
                  <Pressable
                    key={choice.mode}
                    onPress={() => {
                      triggerHaptic("selection");
                      setReconcileMode(choice.mode);
                    }}
                    style={[
                      styles.reconOption,
                      {
                        backgroundColor: active
                          ? theme.accentSoft
                          : theme.surfaceElevated,
                        borderColor: active ? theme.accent : theme.border,
                      },
                    ]}
                  >
                    <Text
                      style={[
                        styles.reconOptionTitle,
                        { color: active ? theme.accent : theme.text },
                      ]}
                    >
                      {active ? "● " : "○ "}
                      {choice.title}
                    </Text>
                    <Text
                      style={[
                        styles.reconOptionDesc,
                        { color: theme.textSecondary },
                      ]}
                    >
                      {choice.desc}
                    </Text>
                  </Pressable>
                );
              })}
            </View>
          )}

          <Pressable
            disabled={saving}
            onPress={() => void handleSaveStatement()}
            style={({ pressed }) => [
              styles.saveBtn,
              {
                backgroundColor:
                  unresolvedWarningsCount > 0 ? theme.warning : theme.success,
                opacity: saving ? 0.65 : pressed ? 0.86 : 1,
              },
            ]}
          >
            <Text style={styles.saveBtnText}>
              {saving
                ? "Kaydediliyor..."
                : unresolvedWarningsCount > 0
                  ? `${unresolvedWarningsCount} Uyarıyı Onayla ve Kaydet`
                  : savedOnline && !isOfflineSingleEngine
                    ? "Onayla ve Kaydet"
                    : "Onayla ve Kaydet (Çevrimdışı Hazır)"}
            </Text>
          </Pressable>
        </View>
      )}
    </ScrollView>
  );
};

const styles = StyleSheet.create({
  screen: { flex: 1 },
  content: { padding: 18, paddingBottom: 118, gap: 14 },
  title: { fontSize: 28, fontWeight: "800", letterSpacing: -0.6 },
  subtitle: { fontSize: 13, lineHeight: 18 },
  panel: { borderRadius: 20, borderWidth: 1, padding: 14, gap: 10 },
  label: { fontSize: 12, fontWeight: "700" },
  chipsRow: { flexDirection: "row", gap: 8, paddingVertical: 2 },
  chip: { borderRadius: 12, borderWidth: 1, paddingHorizontal: 12, paddingVertical: 8 },
  chipText: { fontSize: 12, fontWeight: "700" },
  pickerHeader: { flexDirection: "row", justifyContent: "space-between", alignItems: "center" },
  clearText: { fontSize: 12, fontWeight: "700" },
  pickZone: {
    borderRadius: 16,
    borderWidth: 1.5,
    borderStyle: "dashed",
    padding: 18,
    alignItems: "center",
    gap: 6,
  },
  pickTitle: { fontSize: 14, fontWeight: "800" },
  pickSub: { fontSize: 12, textAlign: "center" },
  thumbStrip: { flexDirection: "row", gap: 10 },
  thumbCard: {
    width: 82,
    borderRadius: 12,
    borderWidth: 1,
    overflow: "hidden",
  },
  thumbImage: { width: 82, height: 108 },
  thumbFooter: {
    flexDirection: "row",
    justifyContent: "space-between",
    alignItems: "center",
    paddingHorizontal: 8,
    paddingVertical: 5,
  },
  thumbLabel: { fontSize: 11, fontWeight: "700" },
  thumbRemove: { fontSize: 13, fontWeight: "800" },
  analyzeBtn: {
    borderRadius: 14,
    paddingVertical: 14,
    alignItems: "center",
    justifyContent: "center",
  },
  loadingRow: { flexDirection: "row", alignItems: "center", gap: 10 },
  analyzeBtnText: { color: "#FFFFFF", fontSize: 15, fontWeight: "800" },
  errorBox: { borderRadius: 14, borderWidth: 1, padding: 12 },
  errorText: { fontSize: 13, fontWeight: "600" },
  successBox: { borderRadius: 16, borderWidth: 1, padding: 14, gap: 10 },
  successText: { fontSize: 13, fontWeight: "700" },
  goDashBtn: { alignSelf: "flex-start", borderRadius: 10, paddingHorizontal: 12, paddingVertical: 8 },
  goDashBtnText: { color: "#FFFFFF", fontSize: 12, fontWeight: "800" },
  proofSection: { gap: 12 },
  engineBanner: { borderRadius: 18, borderWidth: 1, padding: 14, gap: 8 },
  engineHeader: {
    flexDirection: "row",
    justifyContent: "space-between",
    alignItems: "center",
    flexWrap: "wrap",
    gap: 8,
  },
  engineTitle: { fontSize: 16, fontWeight: "800" },
  engineBadge: { borderRadius: 999, paddingHorizontal: 10, paddingVertical: 4 },
  engineBadgeText: { fontSize: 11, fontWeight: "800" },
  engineSub: { fontSize: 12, lineHeight: 17 },
  reconPanel: { borderRadius: 18, borderWidth: 1.5, padding: 14, gap: 8 },
  reconTitle: { fontSize: 15, fontWeight: "800" },
  reconBody: { fontSize: 12, lineHeight: 17 },
  reconOption: { borderRadius: 12, borderWidth: 1, padding: 11, gap: 3 },
  reconOptionTitle: { fontSize: 13, fontWeight: "800" },
  reconOptionDesc: { fontSize: 11, lineHeight: 15 },
  saveBtn: {
    borderRadius: 16,
    paddingVertical: 15,
    alignItems: "center",
    marginTop: 4,
  },
  saveBtnText: { color: "#FFFFFF", fontSize: 15, fontWeight: "800" },
});
