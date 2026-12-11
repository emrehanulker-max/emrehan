import React, { useEffect, useMemo, useState } from "react";
import {
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Switch,
  Text,
  TextInput,
  View,
} from "react-native";
import { formatTryKurus } from "../domain/financeEngine";
import type { Card, FinanceRules, Statement } from "../domain/types";
import { KartPilotApiClient } from "../services/apiClient";
import type { SaveFinanceRulesOutcome } from "../services/connectivity";
import { buildDueReminderSchedule } from "../services/notifications";
import type { ServerConfigState } from "../shell/PatcherBridge";
import type { UpdateWatcherStatus } from "../shell/UpdateWatcher";
import {
  TABULAR_NUMS,
  formatIsoDateShortTr,
  formatKurusForInput,
  parseManualMoneyToKurus,
  triggerHaptic,
  type ThemeMode,
  type ThemeTokens,
} from "../theme/tokens";

export interface SettingsScreenProps {
  theme: ThemeTokens;
  themeMode: ThemeMode;
  onChangeThemeMode: (mode: ThemeMode) => void;
  cards: readonly Card[];
  statements: readonly Statement[];
  financeRules: FinanceRules;
  serverUrl: string;
  authToken: string;
  faceIdEnabled: boolean;
  notificationsEnabled: boolean;
  watcherStatus: UpdateWatcherStatus;
  patcherConfig: ServerConfigState;
  onSaveServerConfig: (url: string, token: string) => Promise<void>;
  onHealthCheckSuccess: () => void;
  onToggleFaceId: (enabled: boolean) => Promise<{ ok: boolean; message?: string }>;
  onToggleNotifications: (enabled: boolean) => Promise<void>;
  onSaveFinanceRules: (
    patch: Partial<FinanceRules>,
  ) => Promise<SaveFinanceRulesOutcome>;
  onCheckUpdateNow: () => Promise<string>;
}

export const SettingsScreen: React.FC<SettingsScreenProps> = ({
  theme,
  themeMode,
  onChangeThemeMode,
  cards,
  statements,
  financeRules,
  serverUrl,
  authToken,
  faceIdEnabled,
  notificationsEnabled,
  watcherStatus,
  patcherConfig,
  onSaveServerConfig,
  onHealthCheckSuccess,
  onToggleFaceId,
  onToggleNotifications,
  onSaveFinanceRules,
  onCheckUpdateNow,
}) => {
  const [urlInput, setUrlInput] = useState(serverUrl);
  const [tokenInput, setTokenInput] = useState(authToken);
  const [showToken, setShowToken] = useState(false);
  const [serverFeedback, setServerFeedback] = useState<string | null>(null);
  const [testingHealth, setTestingHealth] = useState(false);

  const [thresholdText, setThresholdText] = useState(() =>
    formatKurusForInput(financeRules.limit_threshold_kurus),
  );
  const [lowRatioText, setLowRatioText] = useState(() =>
    String(Math.round(financeRules.low_tier_min_ratio * 10000) / 100),
  );
  const [highRatioText, setHighRatioText] = useState(() =>
    String(Math.round(financeRules.high_tier_min_ratio * 10000) / 100),
  );
  const [contractualText, setContractualText] = useState(() =>
    String(Math.round(financeRules.contractual_monthly_rate * 10000) / 100),
  );
  const [overdueText, setOverdueText] = useState(() =>
    String(Math.round(financeRules.overdue_monthly_rate * 10000) / 100),
  );
  const [kkdfText, setKkdfText] = useState(() =>
    String(Math.round(financeRules.kkdf_rate * 10000) / 100),
  );
  const [bsmvText, setBsmvText] = useState(() =>
    String(Math.round(financeRules.bsmv_rate * 10000) / 100),
  );
  const [rulesFeedback, setRulesFeedback] = useState<{
    tone: "success" | "warning" | "error";
    text: string;
  } | null>(null);
  const [securityFeedback, setSecurityFeedback] = useState<string | null>(null);
  const [patcherFeedback, setPatcherFeedback] = useState<string | null>(null);
  const [checkingUpdate, setCheckingUpdate] = useState(false);

  useEffect(() => {
    setUrlInput(serverUrl);
    setTokenInput(authToken);
  }, [serverUrl, authToken]);

  useEffect(() => {
    setThresholdText(formatKurusForInput(financeRules.limit_threshold_kurus));
    setLowRatioText(String(Math.round(financeRules.low_tier_min_ratio * 10000) / 100));
    setHighRatioText(String(Math.round(financeRules.high_tier_min_ratio * 10000) / 100));
    setContractualText(
      String(Math.round(financeRules.contractual_monthly_rate * 10000) / 100),
    );
    setOverdueText(
      String(Math.round(financeRules.overdue_monthly_rate * 10000) / 100),
    );
    setKkdfText(String(Math.round(financeRules.kkdf_rate * 10000) / 100));
    setBsmvText(String(Math.round(financeRules.bsmv_rate * 10000) / 100));
  }, [financeRules]);

  const upcomingReminders = useMemo(
    () => buildDueReminderSchedule(statements, cards).slice(0, 6),
    [statements, cards],
  );

  const handleSaveServer = async () => {
    triggerHaptic("light");
    try {
      await onSaveServerConfig(urlInput, tokenInput);
      setServerFeedback("Raspberry Pi 4 bağlantı ayarları kaydedildi.");
      triggerHaptic("success");
    } catch (err) {
      setServerFeedback(
        err instanceof Error ? err.message : "Sunucu ayarları kaydedilemedi.",
      );
      triggerHaptic("error");
    }
  };

  const handleTestHealth = async () => {
    triggerHaptic("light");
    setTestingHealth(true);
    setServerFeedback(null);
    const startMs = Date.now();
    try {
      const probeClient = new KartPilotApiClient({
        serverUrl: urlInput,
        authToken: tokenInput,
        timeoutMs: 5000,
      });
      const res = await probeClient.health();
      const elapsed = Date.now() - startMs;
      setServerFeedback(
        `✓ Bağlantı başarılı (${res.service} v${res.version} • ${elapsed} ms)`,
      );
      if (
        urlInput.trim().replace(/\/+$/, "") ===
        serverUrl.trim().replace(/\/+$/, "")
      ) {
        onHealthCheckSuccess();
      }
      triggerHaptic("success");
    } catch (err) {
      setServerFeedback(
        `✕ Bağlantı hatası: ${err instanceof Error ? err.message : "Erişilemedi"}`,
      );
      triggerHaptic("error");
    } finally {
      setTestingHealth(false);
    }
  };

  const handleSaveRules = async () => {
    const threshold = parseManualMoneyToKurus(thresholdText);
    const low = parseFloat(lowRatioText.replace(",", "."));
    const high = parseFloat(highRatioText.replace(",", "."));
    const contractual = parseFloat(contractualText.replace(",", "."));
    const overdue = parseFloat(overdueText.replace(",", "."));
    const kkdf = parseFloat(kkdfText.replace(",", "."));
    const bsmv = parseFloat(bsmvText.replace(",", "."));

    if (
      threshold === null ||
      [low, high, contractual, overdue, kkdf, bsmv].some(
        (v) => !Number.isFinite(v) || v < 0 || v > 100,
      )
    ) {
      setRulesFeedback({
        tone: "error",
        text: "Lütfen geçerli yüzde (%) ve TL eşik değerleri girin.",
      });
      triggerHaptic("error");
      return;
    }

    try {
      const outcome = await onSaveFinanceRules({
        limit_threshold_kurus: threshold,
        low_tier_min_ratio: low / 100,
        high_tier_min_ratio: high / 100,
        contractual_monthly_rate: contractual / 100,
        overdue_monthly_rate: overdue / 100,
        kkdf_rate: kkdf / 100,
        bsmv_rate: bsmv / 100,
      });
      if (outcome.synced) {
        setRulesFeedback({
          tone: "success",
          text: outcome.message ?? "BDDK & TCMB kuralları Pi 4 sunucusuna kaydedildi.",
        });
        triggerHaptic("success");
      } else {
        setRulesFeedback({
          tone: "warning",
          text:
            outcome.warning ??
            "Pi 4 sunucusuna ulaşılamadı; kurallar yalnızca yerelde önizleniyor.",
        });
        triggerHaptic("warning");
      }
    } catch (err) {
      setRulesFeedback({
        tone: "error",
        text:
          err instanceof Error ? err.message : "Finans kuralları kaydedilemedi.",
      });
      triggerHaptic("error");
    }
  };

  const handleManualUpdateCheck = async () => {
    triggerHaptic("medium");
    setCheckingUpdate(true);
    setPatcherFeedback(null);
    try {
      const msg = await onCheckUpdateNow();
      setPatcherFeedback(msg);
    } catch (err) {
      setPatcherFeedback(
        err instanceof Error ? err.message : "Güncelleme denetimi başarısız oldu.",
      );
    } finally {
      setCheckingUpdate(false);
    }
  };

  return (
    <ScrollView
      style={[styles.screen, { backgroundColor: theme.background }]}
      contentContainerStyle={styles.content}
    >
      <Text style={[styles.title, { color: theme.text }]}>Ayarlar</Text>

      {/* Theme Mode */}
      <View
        style={[
          styles.panel,
          { backgroundColor: theme.surface, borderColor: theme.border },
        ]}
      >
        <Text style={[styles.sectionTitle, { color: theme.text }]}>Görünüm</Text>
        <View
          style={[
            styles.segmented,
            { backgroundColor: theme.surfaceElevated, borderColor: theme.border },
          ]}
        >
          {(
            [
              { key: "dark", label: "OLED Koyu (Varsayılan)" },
              { key: "light", label: "Açık Tema" },
            ] as const
          ).map((item) => {
            const active = themeMode === item.key;
            return (
              <Pressable
                key={item.key}
                onPress={() => {
                  triggerHaptic("selection");
                  onChangeThemeMode(item.key);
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
                >
                  {item.label}
                </Text>
              </Pressable>
            );
          })}
        </View>
      </View>

      {/* Pi 4 Server Connection */}
      <View
        style={[
          styles.panel,
          { backgroundColor: theme.surface, borderColor: theme.borderStrong },
        ]}
      >
        <Text style={[styles.sectionTitle, { color: theme.text }]}>
          Raspberry Pi 4 Sunucu Bağlantısı
        </Text>
        <Text style={[styles.label, { color: theme.textSecondary }]}>
          Sunucu Adresi (LAN / HTTPS)
        </Text>
        <TextInput
          value={urlInput}
          onChangeText={setUrlInput}
          placeholder="http://raspberrypi.local:8420"
          placeholderTextColor={theme.textMuted}
          autoCapitalize="none"
          autoCorrect={false}
          keyboardType="url"
          style={[
            styles.input,
            {
              backgroundColor: theme.surfaceElevated,
              borderColor: theme.borderStrong,
              color: theme.text,
            },
          ]}
        />

        <View style={styles.tokenHeader}>
          <Text style={[styles.label, { color: theme.textSecondary }]}>
            Kişisel Erişim Anahtarı (Auth Token)
          </Text>
          <Pressable onPress={() => setShowToken((s) => !s)}>
            <Text style={[styles.linkText, { color: theme.accent }]}>
              {showToken ? "Gizle" : "Göster"}
            </Text>
          </Pressable>
        </View>
        <TextInput
          value={tokenInput}
          onChangeText={setTokenInput}
          placeholder="Pi 4 App Token"
          placeholderTextColor={theme.textMuted}
          secureTextEntry={!showToken}
          autoCapitalize="none"
          autoCorrect={false}
          style={[
            styles.input,
            {
              backgroundColor: theme.surfaceElevated,
              borderColor: theme.borderStrong,
              color: theme.text,
            },
          ]}
        />

        {serverFeedback && (
          <Text
            style={[
              styles.feedback,
              {
                color: serverFeedback.startsWith("✕")
                  ? theme.danger
                  : theme.success,
              },
            ]}
          >
            {serverFeedback}
          </Text>
        )}

        <View style={styles.btnRow}>
          <Pressable
            onPress={() => void handleSaveServer()}
            style={[styles.secondaryBtn, { backgroundColor: theme.accentSoft }]}
          >
            <Text style={[styles.secondaryBtnText, { color: theme.accent }]}>
              Ayarları Kaydet
            </Text>
          </Pressable>

          <Pressable
            disabled={testingHealth}
            onPress={() => void handleTestHealth()}
            style={[styles.primaryBtn, { backgroundColor: theme.accent }]}
          >
            <Text style={styles.primaryBtnText}>
              {testingHealth ? "Test Ediliyor..." : "Bağlantıyı Test Et"}
            </Text>
          </Pressable>
        </View>
      </View>

      {/* Security & Local iOS Notifications */}
      <View
        style={[
          styles.panel,
          { backgroundColor: theme.surface, borderColor: theme.border },
        ]}
      >
        <Text style={[styles.sectionTitle, { color: theme.text }]}>
          Güvenlik ve Cihaz İçi Hatırlatıcılar
        </Text>

        <View style={styles.switchRow}>
          <View style={styles.switchCopy}>
            <Text style={[styles.switchTitle, { color: theme.text }]}>
              Face ID / Touch ID Uygulama Kilidi
            </Text>
            <Text style={[styles.switchSub, { color: theme.textSecondary }]}>
              {Platform.OS === "ios"
                ? "Açılışta biyometrik doğrulama ister"
                : "iOS cihazında aktifleşir"}
            </Text>
          </View>
          <Switch
            value={faceIdEnabled}
            onValueChange={(nextVal) => {
              void onToggleFaceId(nextVal).then((res) => {
                if (res.message) setSecurityFeedback(res.message);
              });
            }}
            trackColor={{ true: theme.accent, false: theme.surfaceMuted }}
          />
        </View>

        {securityFeedback && (
          <Text style={[styles.feedback, { color: theme.warning }]}>
            {securityFeedback}
          </Text>
        )}

        <View style={[styles.divider, { backgroundColor: theme.border }]} />

        <View style={styles.switchRow}>
          <View style={styles.switchCopy}>
            <Text style={[styles.switchTitle, { color: theme.text }]}>
              Yerel Son Ödeme Bildirimleri
            </Text>
            <Text style={[styles.switchSub, { color: theme.textSecondary }]}>
              3 gün önce, 1 gün önce ve son ödeme sabahı 09:00
            </Text>
          </View>
          <Switch
            value={notificationsEnabled}
            onValueChange={(nextVal) => void onToggleNotifications(nextVal)}
            trackColor={{ true: theme.accent, false: theme.surfaceMuted }}
          />
        </View>

        {notificationsEnabled && upcomingReminders.length > 0 && (
          <View
            style={[
              styles.reminderPreview,
              { backgroundColor: theme.surfaceElevated },
            ]}
          >
            <Text style={[styles.reminderHeader, { color: theme.textSecondary }]}>
              Planlanan Yaklaşan Hatırlatıcılar ({upcomingReminders.length})
            </Text>
            {upcomingReminders.map((item) => (
              <View key={item.identifier} style={styles.reminderRow}>
                <Text style={[styles.reminderTitle, { color: theme.text }]}>
                  {item.title} ({formatIsoDateShortTr(item.dueDate)})
                </Text>
                <Text style={[styles.reminderBody, { color: theme.textMuted }]}>
                  {item.body}
                </Text>
              </View>
            ))}
          </View>
        )}
      </View>

      {/* BDDK & TCMB Finance Rules */}
      <View
        style={[
          styles.panel,
          { backgroundColor: theme.surface, borderColor: theme.border },
        ]}
      >
        <Text style={[styles.sectionTitle, { color: theme.text }]}>
          BDDK & TCMB Finans Kuralları
        </Text>

        <Text style={[styles.label, { color: theme.textSecondary }]}>
          BDDK Limit Eşiği (TL) — Mevcut: {formatTryKurus(financeRules.limit_threshold_kurus)}
        </Text>
        <TextInput
          value={thresholdText}
          onChangeText={setThresholdText}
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

        <View style={styles.twoCol}>
          <View style={styles.colItem}>
            <Text style={[styles.label, { color: theme.textSecondary }]}>
              ≤ Eşik Asgari (%)
            </Text>
            <TextInput
              value={lowRatioText}
              onChangeText={setLowRatioText}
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
            <Text style={[styles.label, { color: theme.textSecondary }]}>
              &gt; Eşik Asgari (%)
            </Text>
            <TextInput
              value={highRatioText}
              onChangeText={setHighRatioText}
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
            <Text style={[styles.label, { color: theme.textSecondary }]}>
              Akdi Faiz (%/ay)
            </Text>
            <TextInput
              value={contractualText}
              onChangeText={setContractualText}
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
            <Text style={[styles.label, { color: theme.textSecondary }]}>
              Gecikme Faizi (%/ay)
            </Text>
            <TextInput
              value={overdueText}
              onChangeText={setOverdueText}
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
            <Text style={[styles.label, { color: theme.textSecondary }]}>
              KKDF (%)
            </Text>
            <TextInput
              value={kkdfText}
              onChangeText={setKkdfText}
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
            <Text style={[styles.label, { color: theme.textSecondary }]}>
              BSMV (%)
            </Text>
            <TextInput
              value={bsmvText}
              onChangeText={setBsmvText}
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

        {rulesFeedback && (
          <View
            style={[
              styles.rulesFeedbackBox,
              {
                backgroundColor:
                  rulesFeedback.tone === "success"
                    ? theme.successSoft
                    : rulesFeedback.tone === "warning"
                      ? theme.warningSoft
                      : theme.dangerSoft,
              },
            ]}
          >
            <Text
              style={[
                styles.feedback,
                {
                  color:
                    rulesFeedback.tone === "success"
                      ? theme.success
                      : rulesFeedback.tone === "warning"
                        ? theme.warning
                        : theme.danger,
                },
              ]}
            >
              {rulesFeedback.text}
            </Text>
          </View>
        )}

        <Pressable
          onPress={() => void handleSaveRules()}
          style={[styles.primaryBtn, { backgroundColor: theme.accent }]}
        >
          <Text style={styles.primaryBtnText}>Finans Kurallarını Kaydet</Text>
        </Pressable>
      </View>

      {/* Live Patcher Panel */}
      <View
        style={[
          styles.panel,
          { backgroundColor: theme.surface, borderColor: theme.borderStrong },
        ]}
      >
        <View style={styles.patcherHeader}>
          <Text style={[styles.sectionTitle, { color: theme.text }]}>
            Canlı Güncelleme (Self-Hosted Patcher)
          </Text>
          <View
            style={[
              styles.wsBadge,
              {
                backgroundColor: watcherStatus.wsConnected
                  ? theme.successSoft
                  : theme.warningSoft,
              },
            ]}
          >
            <Text
              style={[
                styles.wsBadgeText,
                {
                  color: watcherStatus.wsConnected
                    ? theme.success
                    : theme.warning,
                },
              ]}
            >
              {watcherStatus.wsConnected ? "WS Bağlı" : "WS Beklemede"}
            </Text>
          </View>
        </View>

        {patcherConfig.rolledBackFrom && (
          <View
            style={[
              styles.rollbackBox,
              { backgroundColor: theme.warningSoft, borderColor: theme.warning },
            ]}
          >
            <Text style={[styles.rollbackTitle, { color: theme.warning }]}>
              ⚠ Boot Watchdog Otomatik Geri Alma
            </Text>
            <Text style={[styles.rollbackBody, TABULAR_NUMS, { color: theme.text }]}>
              v{patcherConfig.rolledBackFrom} sürümü açılış sağlık kontrolünü geçemediği için güvenli önceki sürüme dönüldü.
              {patcherConfig.rolledBackReleaseHash
                ? ` (${patcherConfig.rolledBackReleaseHash.slice(0, 12)})`
                : ""}
            </Text>
          </View>
        )}

        <View style={styles.infoGrid}>
          <View style={styles.infoRow}>
            <Text style={[styles.infoKey, { color: theme.textSecondary }]}>
              Aktif Sürüm / Build
            </Text>
            <Text style={[styles.infoVal, TABULAR_NUMS, { color: theme.text }]}>
              v{patcherConfig.currentVersion ?? "1.0.0"} (#{patcherConfig.buildNumber ?? 1})
            </Text>
          </View>

          <View style={styles.infoRow}>
            <Text style={[styles.infoKey, { color: theme.textSecondary }]}>
              Release Hash
            </Text>
            <Text style={[styles.infoVal, TABULAR_NUMS, { color: theme.textMuted }]}>
              {patcherConfig.releaseHash
                ? `${patcherConfig.releaseHash.slice(0, 14)}…`
                : "Yerleşik Kabuk"}
            </Text>
          </View>

          <View style={styles.infoRow}>
            <Text style={[styles.infoKey, { color: theme.textSecondary }]}>
              Son Kontrol
            </Text>
            <Text style={[styles.infoVal, TABULAR_NUMS, { color: theme.textMuted }]}>
              {watcherStatus.lastCheckedAt
                ? watcherStatus.lastCheckedAt.slice(11, 19)
                : "Henüz yok"}
            </Text>
          </View>
        </View>

        {patcherFeedback && (
          <Text style={[styles.feedback, { color: theme.accent }]}>
            {patcherFeedback}
          </Text>
        )}

        <Pressable
          disabled={checkingUpdate}
          onPress={() => void handleManualUpdateCheck()}
          style={({ pressed }) => [
            styles.primaryBtn,
            {
              backgroundColor: theme.accent,
              opacity: checkingUpdate ? 0.65 : pressed ? 0.85 : 1,
            },
          ]}
        >
          <Text style={styles.primaryBtnText}>
            {checkingUpdate ? "Kontrol Ediliyor..." : "Şimdi Güncelleme Kontrol Et"}
          </Text>
        </Pressable>
      </View>
    </ScrollView>
  );
};

const styles = StyleSheet.create({
  screen: { flex: 1 },
  content: { padding: 18, paddingBottom: 118, gap: 14 },
  title: { fontSize: 28, fontWeight: "800", letterSpacing: -0.6 },
  panel: { borderRadius: 20, borderWidth: 1, padding: 16, gap: 10 },
  sectionTitle: { fontSize: 16, fontWeight: "800" },
  label: { fontSize: 12, fontWeight: "600" },
  segmented: {
    flexDirection: "row",
    borderRadius: 12,
    borderWidth: 1,
    padding: 3,
    gap: 4,
  },
  segmentBtn: { flex: 1, borderRadius: 9, paddingVertical: 9, alignItems: "center" },
  segmentText: { fontSize: 12, fontWeight: "700" },
  input: {
    borderRadius: 12,
    borderWidth: 1,
    paddingHorizontal: 12,
    paddingVertical: 10,
    fontSize: 14,
    fontWeight: "600",
  },
  tokenHeader: { flexDirection: "row", justifyContent: "space-between", alignItems: "center" },
  linkText: { fontSize: 12, fontWeight: "700" },
  feedback: { fontSize: 12, fontWeight: "700" },
  rulesFeedbackBox: { borderRadius: 12, padding: 10 },
  btnRow: { flexDirection: "row", gap: 10, marginTop: 4 },
  secondaryBtn: {
    flex: 1,
    borderRadius: 12,
    paddingVertical: 12,
    alignItems: "center",
  },
  secondaryBtnText: { fontSize: 13, fontWeight: "700" },
  primaryBtn: {
    flex: 1,
    borderRadius: 12,
    paddingVertical: 12,
    alignItems: "center",
  },
  primaryBtnText: { color: "#FFFFFF", fontSize: 13, fontWeight: "800" },
  switchRow: { flexDirection: "row", justifyContent: "space-between", alignItems: "center", gap: 10 },
  switchCopy: { flex: 1, gap: 2 },
  switchTitle: { fontSize: 14, fontWeight: "700" },
  switchSub: { fontSize: 11 },
  divider: { height: 1, marginVertical: 2 },
  reminderPreview: { borderRadius: 12, padding: 10, gap: 8 },
  reminderHeader: { fontSize: 11, fontWeight: "700" },
  reminderRow: { gap: 2 },
  reminderTitle: { fontSize: 12, fontWeight: "700" },
  reminderBody: { fontSize: 11, lineHeight: 15 },
  twoCol: { flexDirection: "row", gap: 10 },
  colItem: { flex: 1, gap: 4 },
  patcherHeader: { flexDirection: "row", justifyContent: "space-between", alignItems: "center", gap: 8 },
  wsBadge: { borderRadius: 999, paddingHorizontal: 10, paddingVertical: 4 },
  wsBadgeText: { fontSize: 11, fontWeight: "800" },
  rollbackBox: { borderRadius: 12, borderWidth: 1, padding: 11, gap: 4 },
  rollbackTitle: { fontSize: 13, fontWeight: "800" },
  rollbackBody: { fontSize: 12, lineHeight: 16 },
  infoGrid: { gap: 6 },
  infoRow: { flexDirection: "row", justifyContent: "space-between", alignItems: "center" },
  infoKey: { fontSize: 12, fontWeight: "600" },
  infoVal: { fontSize: 12, fontWeight: "700" },
});
