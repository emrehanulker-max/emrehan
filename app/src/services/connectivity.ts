import type { FinanceRules } from "../domain/types";
import { isNetworkLikeError, type KartPilotApiClient } from "./apiClient";
import type { OfflineSyncStore } from "./offlineStore";

export interface ConnectivityProbeOptions<T> {
  serverUrl: string;
  onConnectivityChange?: (online: boolean) => void;
  runOnline: () => Promise<T>;
  runOfflineFallback: () => Promise<T>;
}

/**
 * Always attempt the server call when a Pi 4 URL is configured instead of trusting
 * a sticky `isOnline === false` flag, falling back only on transport/network errors.
 */
export async function executeWithConnectivityProbe<T>(
  options: ConnectivityProbeOptions<T>,
): Promise<T> {
  const { serverUrl, onConnectivityChange, runOnline, runOfflineFallback } =
    options;

  if (serverUrl.trim().length > 0) {
    try {
      const result = await runOnline();
      onConnectivityChange?.(true);
      return result;
    } catch (err) {
      if (!isNetworkLikeError(err)) {
        onConnectivityChange?.(true);
        throw err;
      }
      onConnectivityChange?.(false);
    }
  } else {
    onConnectivityChange?.(false);
  }

  return runOfflineFallback();
}

export interface SaveFinanceRulesOutcome {
  synced: boolean;
  rules: FinanceRules;
  message?: string;
  warning?: string;
}

/**
 * Attempt to persist finance rule changes directly on Pi 4; never silently
 * report synced success when Pi 4 is unreachable.
 */
export async function saveFinanceRulesWithStatus(options: {
  apiClient: Pick<KartPilotApiClient, "serverUrl" | "updateFinanceRules">;
  offlineStore: Pick<OfflineSyncStore, "saveSnapshot">;
  currentRules: FinanceRules;
  patch: Partial<FinanceRules>;
  onConnectivityChange?: (online: boolean) => void;
}): Promise<SaveFinanceRulesOutcome> {
  const { apiClient, offlineStore, currentRules, patch, onConnectivityChange } =
    options;

  if (apiClient.serverUrl.trim().length > 0) {
    try {
      const res = await apiClient.updateFinanceRules(patch);
      onConnectivityChange?.(true);
      await offlineStore.saveSnapshot({ financeRules: res.finance_rules });
      return {
        synced: true,
        rules: res.finance_rules,
        message: "BDDK & TCMB kuralları Pi 4 sunucusuna kaydedildi.",
      };
    } catch (err) {
      if (!isNetworkLikeError(err)) {
        onConnectivityChange?.(true);
        throw err;
      }
      onConnectivityChange?.(false);
    }
  } else {
    onConnectivityChange?.(false);
  }

  const previewRules: FinanceRules = { ...currentRules, ...patch };
  return {
    synced: false,
    rules: previewRules,
    warning:
      "Pi 4 sunucusuna ulaşılamadı: BDDK/faiz kuralları şu an yalnızca yerelde önizleniyor ve Pi 4'e bağlanınca sunucuya kaydedilmesi gerekiyor.",
  };
}
