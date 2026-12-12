import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Platform,
  Pressable,
  StatusBar,
  StyleSheet,
  Text,
  View,
} from "react-native";
import { AppState } from "react-native";
import {
  SafeAreaProvider,
  useSafeAreaInsets,
} from "react-native-safe-area-context";
import { PatcherModal } from "./components/PatcherModal";
import { DEFAULT_FINANCE_RULES } from "./domain/financeEngine";
import type {
  Card,
  DashboardSummary,
  FinanceRules,
  PatcherProgressSnapshot,
  Payment,
  Statement,
} from "./domain/types";
import { CardsScreen } from "./screens/CardsScreen";
import { DashboardScreen, type AppTabKey } from "./screens/DashboardScreen";
import { PlanScreen } from "./screens/PlanScreen";
import { ScanScreen } from "./screens/ScanScreen";
import { SettingsScreen } from "./screens/SettingsScreen";
import { KartPilotApiClient } from "./services/apiClient";
import {
  cancelDueReminders,
  syncLocalNotifications,
} from "./services/notifications";
import {
  OfflineSyncStore,
  createDefaultStorage,
  type OfflineSnapshot,
} from "./services/offlineStore";
import {
  saveFinanceRulesWithStatus,
  type SaveFinanceRulesOutcome,
} from "./services/connectivity";
import {
  PatcherBridge,
  type ServerConfigState,
  type WebShellBridgeContext,
} from "./shell/PatcherBridge";
import {
  UpdateWatcher,
  runManualUpdateCheck,
  shouldStartAppUpdateWatcher,
  type UpdateWatcherStatus,
} from "./shell/UpdateWatcher";
import {
  getTheme,
  triggerHaptic,
  type ThemeMode,
} from "./theme/tokens";

export interface AppProps {
  webContext?: WebShellBridgeContext;
}

interface UiPreferences {
  themeMode: ThemeMode;
  faceIdEnabled: boolean;
  notificationsEnabled: boolean;
}

const PREFS_STORAGE_KEY = "kartpilot.ui.prefs.v1";

const DEFAULT_PREFS: UiPreferences = {
  themeMode: "dark",
  faceIdEnabled: false,
  notificationsEnabled: true,
};

const IDLE_SNAPSHOT: PatcherProgressSnapshot = {
  phase: "idle",
  version: null,
  buildNumber: null,
  currentFile: null,
  filesCompleted: 0,
  totalFiles: 0,
  downloadedBytes: 0,
  totalBytes: 0,
  percent: 0,
  speedBytesPerSec: 0,
  statusText: "Güncelleme kontrolüne hazır",
  errorMessage: null,
};

const TAB_ITEMS: ReadonlyArray<{
  key: AppTabKey;
  label: string;
  glyph: string;
  isPrimaryAction?: boolean;
}> = [
  { key: "dashboard", label: "Özet", glyph: "◩" },
  { key: "cards", label: "Kartlarım", glyph: "▤" },
  { key: "scan", label: "Tara", glyph: "⌖", isPrimaryAction: true },
  { key: "plan", label: "Plan", glyph: "◔" },
  { key: "settings", label: "Ayarlar", glyph: "⚙" },
];

function KartPilotRootContent({ webContext }: AppProps) {
  const insets = useSafeAreaInsets();
  const storage = useMemo(() => createDefaultStorage(), []);
  const offlineStore = useMemo(() => new OfflineSyncStore(storage), [storage]);

  const initialPatcherCfg = useMemo(() => {
    if (webContext) {
      PatcherBridge.registerWebShellContext(webContext);
    }
    return PatcherBridge.getServerConfig();
  }, [webContext]);

  const [prefs, setPrefs] = useState<UiPreferences>(DEFAULT_PREFS);
  const [prefsLoaded, setPrefsLoaded] = useState(false);
  const [lockedByBiometrics, setLockedByBiometrics] = useState(false);

  const [patcherConfig, setPatcherConfig] =
    useState<ServerConfigState>(initialPatcherCfg);
  const [serverUrl, setServerUrl] = useState(initialPatcherCfg.serverUrl);
  const [authToken, setAuthToken] = useState(initialPatcherCfg.authToken);

  const apiClient = useMemo(
    () =>
      new KartPilotApiClient({
        serverUrl,
        authToken,
      }),
    [serverUrl, authToken],
  );

  const [activeTab, setActiveTab] = useState<AppTabKey>("dashboard");
  const [scanPreselectedCardId, setScanPreselectedCardId] = useState<string | null>(
    null,
  );

  const [cards, setCards] = useState<Card[]>([]);
  const [statements, setStatements] = useState<Statement[]>([]);
  const [payments, setPayments] = useState<Payment[]>([]);
  const [financeRules, setFinanceRules] = useState<FinanceRules>(
    DEFAULT_FINANCE_RULES,
  );
  const [dashboard, setDashboard] = useState<DashboardSummary | null>(null);
  const [lastSyncedAt, setLastSyncedAt] = useState<string | null>(null);
  const [pendingMutationCount, setPendingMutationCount] = useState(0);
  const [isOnline, setIsOnline] = useState(false);
  const isOnlineRef = useRef(false);
  const [isSyncing, setIsSyncing] = useState(false);

  const [watcherStatus, setWatcherStatus] = useState<UpdateWatcherStatus>({
    started: false,
    wsConnected: false,
    lastCheckedAt: null,
    checkInFlight: false,
    lastError: null,
  });

  const [patcherModalVisible, setPatcherModalVisible] = useState(false);
  const [patcherSnapshot, setPatcherSnapshot] =
    useState<PatcherProgressSnapshot>(IDLE_SNAPSHOT);

  const theme = useMemo(() => getTheme(prefs.themeMode), [prefs.themeMode]);

  const persistPrefs = useCallback(
    async (next: UiPreferences) => {
      setPrefs(next);
      await storage.setItem(PREFS_STORAGE_KEY, JSON.stringify(next));
    },
    [storage],
  );

  const applySnapshotToState = useCallback((snap: OfflineSnapshot) => {
    setCards(snap.cards);
    setStatements(snap.statements);
    setPayments(snap.payments);
    setFinanceRules(snap.financeRules);
    setLastSyncedAt(snap.lastSyncedAt);
  }, []);

  const refreshQueueCount = useCallback(async () => {
    const queue = await offlineStore.getPendingMutations();
    setPendingMutationCount(queue.length);
  }, [offlineStore]);

  const refreshInFlightRef = useRef<Promise<void> | null>(null);
  const lastResumeRefreshAtRef = useRef<number>(0);

  const refreshAllData = useCallback(async () => {
    if (refreshInFlightRef.current) {
      return refreshInFlightRef.current;
    }
    const run = (async () => {
      setIsSyncing(true);
      try {
        await offlineStore.flushQueue(apiClient);
        await refreshQueueCount();

        const [dashRes, cardsRes, stmtsRes, paysRes, settingsRes] =
          await Promise.all([
            apiClient.getDashboard(),
            apiClient.listCards(false),
            apiClient.listStatements(),
            apiClient.listPayments(),
            apiClient.getSettings(),
          ]);

        const nowIso = new Date().toISOString();
        const savedSnap = await offlineStore.saveSnapshot({
          cards: cardsRes,
          statements: stmtsRes,
          payments: paysRes,
          financeRules: settingsRes.finance_rules,
          lastSyncedAt: nowIso,
        });

        applySnapshotToState(savedSnap);
        setDashboard(dashRes);
        isOnlineRef.current = true;
        setIsOnline(true);
      } catch {
        isOnlineRef.current = false;
        setIsOnline(false);
        await refreshQueueCount();
      } finally {
        setIsSyncing(false);
        refreshInFlightRef.current = null;
      }
    })();
    refreshInFlightRef.current = run;
    return run;
  }, [apiClient, applySnapshotToState, offlineStore, refreshQueueCount]);

  const handleConnectivityChange = useCallback(
    (online: boolean) => {
      const wasOffline = !isOnlineRef.current;
      isOnlineRef.current = online;
      setIsOnline(online);
      if (wasOffline && online && !refreshInFlightRef.current) {
        void refreshAllData();
      }
    },
    [refreshAllData],
  );

  // 1. Native Boot Watchdog health confirmation + cached snapshot hydration
  useEffect(() => {
    PatcherBridge.markBundleHealthy();

    let cancelled = false;
    void (async () => {
      const [rawPrefs, cachedSnap, pending] = await Promise.all([
        storage.getItem(PREFS_STORAGE_KEY),
        offlineStore.loadSnapshot(),
        offlineStore.getPendingMutations(),
      ]);

      if (cancelled) return;
      applySnapshotToState(cachedSnap);
      setPendingMutationCount(pending.length);

      let resolvedPrefs = DEFAULT_PREFS;
      if (rawPrefs) {
        try {
          const parsed = JSON.parse(rawPrefs) as Partial<UiPreferences>;
          resolvedPrefs = {
            themeMode: parsed.themeMode === "light" ? "light" : "dark",
            faceIdEnabled: Boolean(parsed.faceIdEnabled),
            notificationsEnabled:
              parsed.notificationsEnabled !== undefined
                ? Boolean(parsed.notificationsEnabled)
                : true,
          };
        } catch {
          resolvedPrefs = DEFAULT_PREFS;
        }
      }

      setPrefs(resolvedPrefs);
      setPrefsLoaded(true);

      if (Platform.OS === "ios" && resolvedPrefs.faceIdEnabled) {
        setLockedByBiometrics(true);
        try {
          const LocalAuth = await import("expo-local-authentication");
          const authRes = await LocalAuth.authenticateAsync({
            promptMessage: "KartPilot verilerinize erişmek için doğrulayın",
            fallbackLabel: "Parola Kullan",
          });
          if (!cancelled && authRes.success) {
            setLockedByBiometrics(false);
          }
        } catch {
          if (!cancelled) {
            setLockedByBiometrics(false);
          }
        }
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [applySnapshotToState, offlineStore, storage]);

  // 2. Initial, config-change, and foreground-resume Pi 4 sync
  useEffect(() => {
    if (!prefsLoaded) return;
    void refreshAllData();

    const triggerResumeRefresh = () => {
      const now = Date.now();
      if (now - lastResumeRefreshAtRef.current < 2000) {
        return;
      }
      lastResumeRefreshAtRef.current = now;
      void refreshAllData();
    };

    const appStateSub =
      typeof AppState?.addEventListener === "function"
        ? AppState.addEventListener("change", (nextState) => {
            if (nextState === "active") {
              triggerResumeRefresh();
            }
          })
        : null;

    const onVisibilityChange = () => {
      if (
        typeof document !== "undefined" &&
        document.visibilityState === "visible"
      ) {
        triggerResumeRefresh();
      }
    };
    const onWindowFocus = () => {
      triggerResumeRefresh();
    };

    if (typeof document !== "undefined" && document.addEventListener) {
      document.addEventListener("visibilitychange", onVisibilityChange);
    }
    if (typeof window !== "undefined" && window.addEventListener) {
      window.addEventListener("focus", onWindowFocus);
    }

    return () => {
      appStateSub?.remove();
      if (typeof document !== "undefined" && document.removeEventListener) {
        document.removeEventListener("visibilitychange", onVisibilityChange);
      }
      if (typeof window !== "undefined" && window.removeEventListener) {
        window.removeEventListener("focus", onWindowFocus);
      }
    };
  }, [prefsLoaded, refreshAllData]);

  // 3. Local iOS due-date notification scheduler
  useEffect(() => {
    if (!prefsLoaded || !prefs.notificationsEnabled) return;
    void syncLocalNotifications(statements, cards).catch(() => {
      // Non-fatal: keep app running if notification permissions or module fail
    });
  }, [cards, prefs.notificationsEnabled, prefsLoaded, statements]);

  const hasWebShellUpdater = Boolean(webContext?.onRequestUpdateCheck);

  // 4. Live 3-Way UpdateWatcher (WS + 5000ms no-store poll + AppState/visibility/focus)
  // When running inside web-shell, WebPatcherEngine already runs the 3-way detector.
  const watcherRef = useRef<UpdateWatcher | null>(null);
  useEffect(() => {
    const sub = PatcherBridge.subscribeProgress((snapshot) => {
      setPatcherSnapshot(snapshot);
      if (!PatcherBridge.isNativeAvailable()) {
        const shouldShow =
          snapshot.phase === "downloading" ||
          snapshot.phase === "verifying" ||
          snapshot.phase === "completed" ||
          snapshot.phase === "applying" ||
          snapshot.phase === "error";
        setPatcherModalVisible(shouldShow);
      }
    });

    if (!shouldStartAppUpdateWatcher(hasWebShellUpdater ? webContext : null)) {
      watcherRef.current = null;
      return () => {
        sub.remove();
        watcherRef.current = null;
      };
    }

    const watcher = new UpdateWatcher({
      serverUrl,
      authToken,
      currentReleaseHash: patcherConfig.releaseHash,
      pollIntervalMs: 5000,
      addAppStateListener: (cb) => {
        if (typeof AppState?.addEventListener !== "function") {
          return () => {};
        }
        const appStateSub = AppState.addEventListener("change", (nextState) => {
          cb(nextState);
        });
        return () => {
          appStateSub.remove();
        };
      },
      onStatusChange: (status) => {
        setWatcherStatus(status);
      },
      onUpdateDetected: async () => {
        await PatcherBridge.checkAndApplyUpdate(false);
      },
    });
    watcherRef.current = watcher;
    watcher.start();

    return () => {
      sub.remove();
      watcher.stop();
      watcherRef.current = null;
    };
  }, [authToken, hasWebShellUpdater, patcherConfig.releaseHash, serverUrl, webContext]);

  const handleUpsertLocalSnapshot = useCallback(
    async (updater: (prev: OfflineSnapshot) => OfflineSnapshot) => {
      const current = await offlineStore.loadSnapshot();
      const next = updater(current);
      const saved = await offlineStore.saveSnapshot(next);
      applySnapshotToState(saved);
      setDashboard(null);
      await refreshQueueCount();
    },
    [applySnapshotToState, offlineStore, refreshQueueCount],
  );

  const handleSaveServerConfig = useCallback(
    async (nextUrl: string, nextToken: string) => {
      PatcherBridge.setServerConfig(nextUrl, nextToken);
      const updatedCfg = PatcherBridge.getServerConfig();
      setPatcherConfig(updatedCfg);
      setServerUrl(updatedCfg.serverUrl);
      setAuthToken(updatedCfg.authToken);
      watcherRef.current?.updateConfig({
        serverUrl: updatedCfg.serverUrl,
        authToken: updatedCfg.authToken,
        currentReleaseHash: updatedCfg.releaseHash,
      });
    },
    [],
  );

  const handleToggleFaceId = useCallback(
    async (enabled: boolean): Promise<{ ok: boolean; message?: string }> => {
      if (!enabled) {
        await persistPrefs({ ...prefs, faceIdEnabled: false });
        return { ok: true, message: "Face ID kilidi kapatıldı." };
      }
      if (Platform.OS !== "ios") {
        await persistPrefs({ ...prefs, faceIdEnabled: true });
        return {
          ok: true,
          message: "Tercih kaydedildi; biyometrik kilit iOS cihazında aktifleşir.",
        };
      }
      try {
        const LocalAuth = await import("expo-local-authentication");
        const hasHw = await LocalAuth.hasHardwareAsync();
        const enrolled = await LocalAuth.isEnrolledAsync();
        if (!hasHw || !enrolled) {
          return {
            ok: false,
            message: "Bu cihazda kayıtlı Face ID / Touch ID bulunamadı.",
          };
        }
        const authRes = await LocalAuth.authenticateAsync({
          promptMessage: "Face ID kilidini etkinleştirmek için doğrulayın",
        });
        if (!authRes.success) {
          return { ok: false, message: "Biyometrik doğrulama tamamlanmadı." };
        }
        await persistPrefs({ ...prefs, faceIdEnabled: true });
        return { ok: true, message: "Face ID uygulama kilidi etkinleştirildi." };
      } catch {
        return {
          ok: false,
          message: "Face ID modülü bu ortamda doğrulanamadı.",
        };
      }
    },
    [persistPrefs, prefs],
  );

  const handleToggleNotifications = useCallback(
    async (enabled: boolean) => {
      await persistPrefs({ ...prefs, notificationsEnabled: enabled });
      if (enabled) {
        await syncLocalNotifications(statements, cards);
      } else {
        await cancelDueReminders();
      }
    },
    [cards, persistPrefs, prefs, statements],
  );

  const handleSaveFinanceRules = useCallback(
    async (patch: Partial<FinanceRules>): Promise<SaveFinanceRulesOutcome> => {
      const outcome = await saveFinanceRulesWithStatus({
        apiClient,
        offlineStore,
        currentRules: financeRules,
        patch,
        onConnectivityChange: handleConnectivityChange,
      });
      setFinanceRules(outcome.rules);
      setDashboard(null);
      return outcome;
    },
    [apiClient, financeRules, handleConnectivityChange, offlineStore],
  );

  const handleCheckUpdateNow = useCallback(async (): Promise<string> => {
    return runManualUpdateCheck({
      isNativeAvailable: PatcherBridge.isNativeAvailable(),
      hasWebShellUpdater,
      checkAndApplyUpdate: (force = true) =>
        PatcherBridge.checkAndApplyUpdate(force),
      watcherCheckNow: () =>
        watcherRef.current
          ? watcherRef.current.checkNow("manual")
          : Promise.resolve(null),
    });
  }, [hasWebShellUpdater]);

  const handleUnlockBiometrics = async () => {
    try {
      const LocalAuth = await import("expo-local-authentication");
      const res = await LocalAuth.authenticateAsync({
        promptMessage: "KartPilot kilidini açın",
        fallbackLabel: "Parola Kullan",
      });
      if (res.success) {
        setLockedByBiometrics(false);
        triggerHaptic("success");
      }
    } catch {
      setLockedByBiometrics(false);
    }
  };

  if (lockedByBiometrics) {
    return (
      <View
        style={[
          styles.lockScreen,
          {
            backgroundColor: theme.background,
            paddingTop: insets.top + 24,
            paddingBottom: insets.bottom + 24,
          },
        ]}
      >
        <View
          style={[
            styles.lockCard,
            { backgroundColor: theme.surface, borderColor: theme.borderStrong },
          ]}
        >
          <Text style={[styles.lockGlyph, { color: theme.accent }]}>🔒</Text>
          <Text style={[styles.lockTitle, { color: theme.text }]}>
            KartPilot Kilitli
          </Text>
          <Text style={[styles.lockSub, { color: theme.textSecondary }]}>
            Kart ve ekstre bilgilerinizi görüntülemek için Face ID doğrulaması gereklidir.
          </Text>
          <Pressable
            onPress={() => void handleUnlockBiometrics()}
            style={[styles.unlockBtn, { backgroundColor: theme.accent }]}
          >
            <Text style={styles.unlockBtnText}>Face ID ile Kilidi Aç</Text>
          </Pressable>
        </View>
      </View>
    );
  }

  return (
    <View
      style={[
        styles.root,
        {
          backgroundColor: theme.background,
          paddingTop: insets.top,
        },
      ]}
    >
      <StatusBar
        barStyle={prefs.themeMode === "dark" ? "light-content" : "dark-content"}
        backgroundColor={theme.background}
      />

      <View style={styles.contentArea}>
        {activeTab === "dashboard" && (
          <DashboardScreen
            theme={theme}
            cards={cards}
            statements={statements}
            dashboard={dashboard}
            isOnline={isOnline}
            isSyncing={isSyncing}
            lastSyncedAt={lastSyncedAt}
            pendingMutationCount={pendingMutationCount}
            onSyncNow={refreshAllData}
            onRefresh={refreshAllData}
            onNavigateTab={setActiveTab}
          />
        )}

        {activeTab === "cards" && (
          <CardsScreen
            theme={theme}
            cards={cards}
            statements={statements}
            payments={payments}
            apiClient={apiClient}
            offlineStore={offlineStore}
            onRefresh={refreshAllData}
            onConnectivityChange={handleConnectivityChange}
            onUpsertLocalSnapshot={handleUpsertLocalSnapshot}
            onNavigateToScanCard={(cardId) => {
              setScanPreselectedCardId(cardId);
              setActiveTab("scan");
            }}
            onNavigateTab={setActiveTab}
          />
        )}

        {activeTab === "scan" && (
          <ScanScreen
            theme={theme}
            cards={cards}
            statements={statements}
            financeRules={financeRules}
            preselectedCardId={scanPreselectedCardId}
            apiClient={apiClient}
            offlineStore={offlineStore}
            onRefresh={refreshAllData}
            onConnectivityChange={handleConnectivityChange}
            onUpsertLocalSnapshot={handleUpsertLocalSnapshot}
            onNavigateTab={setActiveTab}
          />
        )}

        {activeTab === "plan" && (
          <PlanScreen
            theme={theme}
            cards={cards}
            statements={statements}
            financeRules={financeRules}
            apiClient={apiClient}
            offlineStore={offlineStore}
            onRefresh={refreshAllData}
            onConnectivityChange={handleConnectivityChange}
            onUpsertLocalSnapshot={handleUpsertLocalSnapshot}
          />
        )}

        {activeTab === "settings" && (
          <SettingsScreen
            theme={theme}
            themeMode={prefs.themeMode}
            onChangeThemeMode={(mode) =>
              void persistPrefs({ ...prefs, themeMode: mode })
            }
            cards={cards}
            statements={statements}
            financeRules={financeRules}
            serverUrl={serverUrl}
            authToken={authToken}
            faceIdEnabled={prefs.faceIdEnabled}
            notificationsEnabled={prefs.notificationsEnabled}
            watcherStatus={watcherStatus}
            patcherConfig={patcherConfig}
            onSaveServerConfig={handleSaveServerConfig}
            onHealthCheckSuccess={() => handleConnectivityChange(true)}
            onToggleFaceId={handleToggleFaceId}
            onToggleNotifications={handleToggleNotifications}
            onSaveFinanceRules={handleSaveFinanceRules}
            onCheckUpdateNow={handleCheckUpdateNow}
          />
        )}
      </View>

      {/* Floating Native-Style iOS Tab Bar */}
      <View
        pointerEvents="box-none"
        style={[
          styles.tabBarOuter,
          { bottom: Math.max(12, insets.bottom + 4) },
        ]}
      >
        <View
          style={[
            styles.tabBarDock,
            {
              backgroundColor: theme.surfaceFrosted,
              borderColor: theme.borderStrong,
              shadowColor: theme.shadowColor,
            },
          ]}
        >
          {TAB_ITEMS.map((item) => {
            const active = activeTab === item.key;
            if (item.isPrimaryAction) {
              return (
                <Pressable
                  key={item.key}
                  onPress={() => {
                    triggerHaptic("medium");
                    setActiveTab(item.key);
                  }}
                  style={({ pressed }) => [
                    styles.scanTabBtn,
                    {
                      backgroundColor: active ? theme.accent : theme.accentSoft,
                      borderColor: theme.accent,
                      opacity: pressed ? 0.85 : 1,
                    },
                  ]}
                >
                  <Text
                    style={[
                      styles.scanGlyph,
                      { color: active ? "#FFFFFF" : theme.accent },
                    ]}
                  >
                    {item.glyph}
                  </Text>
                  <Text
                    style={[
                      styles.tabLabel,
                      { color: active ? "#FFFFFF" : theme.accent },
                    ]}
                  >
                    {item.label}
                  </Text>
                </Pressable>
              );
            }

            return (
              <Pressable
                key={item.key}
                onPress={() => {
                  triggerHaptic("selection");
                  setActiveTab(item.key);
                }}
                style={({ pressed }) => [
                  styles.tabItem,
                  { opacity: pressed ? 0.72 : 1 },
                ]}
              >
                <Text
                  style={[
                    styles.tabGlyph,
                    { color: active ? theme.accent : theme.textMuted },
                  ]}
                >
                  {item.glyph}
                </Text>
                <Text
                  style={[
                    styles.tabLabel,
                    { color: active ? theme.accent : theme.textMuted },
                  ]}
                >
                  {item.label}
                </Text>
              </Pressable>
            );
          })}
        </View>
      </View>

      <PatcherModal
        visible={patcherModalVisible}
        snapshot={patcherSnapshot}
        theme={theme}
        onRetry={() => void PatcherBridge.checkAndApplyUpdate(true)}
        onDismiss={() => setPatcherModalVisible(false)}
      />
    </View>
  );
}

const INITIAL_WEB_SAFE_METRICS = {
  frame: { x: 0, y: 0, width: 390, height: 844 },
  insets: { top: 0, right: 0, bottom: 0, left: 0 },
};

export default function App(props: AppProps) {
  return (
    <SafeAreaProvider initialMetrics={INITIAL_WEB_SAFE_METRICS}>
      <KartPilotRootContent {...props} />
    </SafeAreaProvider>
  );
}

const styles = StyleSheet.create({
  root: {
    flex: 1,
  },
  contentArea: {
    flex: 1,
    width: "100%",
    maxWidth: 680,
    alignSelf: "center",
  },
  tabBarOuter: {
    position: "absolute",
    left: 14,
    right: 14,
    alignItems: "center",
  },
  tabBarDock: {
    width: "100%",
    maxWidth: 560,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    borderRadius: 28,
    borderWidth: 1,
    paddingHorizontal: 8,
    paddingVertical: 7,
    shadowOpacity: 0.28,
    shadowRadius: 18,
    shadowOffset: { width: 0, height: 10 },
    elevation: 12,
  },
  tabItem: {
    flex: 1,
    alignItems: "center",
    justifyContent: "center",
    paddingVertical: 5,
    gap: 2,
  },
  tabGlyph: {
    fontSize: 18,
    fontWeight: "700",
  },
  tabLabel: {
    fontSize: 10,
    fontWeight: "700",
  },
  scanTabBtn: {
    flex: 1.15,
    alignItems: "center",
    justifyContent: "center",
    borderRadius: 20,
    borderWidth: 1,
    paddingVertical: 7,
    marginHorizontal: 4,
    gap: 1,
  },
  scanGlyph: {
    fontSize: 18,
    fontWeight: "800",
  },
  lockScreen: {
    flex: 1,
    justifyContent: "center",
    alignItems: "center",
    padding: 24,
  },
  lockCard: {
    width: "100%",
    maxWidth: 360,
    borderRadius: 24,
    borderWidth: 1,
    padding: 24,
    alignItems: "center",
    gap: 12,
  },
  lockGlyph: {
    fontSize: 38,
  },
  lockTitle: {
    fontSize: 22,
    fontWeight: "800",
  },
  lockSub: {
    fontSize: 13,
    textAlign: "center",
    lineHeight: 19,
  },
  unlockBtn: {
    width: "100%",
    borderRadius: 14,
    paddingVertical: 14,
    alignItems: "center",
    marginTop: 6,
  },
  unlockBtnText: {
    color: "#FFFFFF",
    fontSize: 15,
    fontWeight: "800",
  },
});
