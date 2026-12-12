import type { UpdateManifest } from "../domain/types";
import type { FetchLike } from "../services/apiClient";
import type { UpdateApplyResult, WebShellBridgeContext } from "./PatcherBridge";

export type UpdateCheckReason = "poll" | "ws" | "resume" | "manual";

export interface WebSocketLike {
  readonly readyState: number;
  addEventListener(type: string, listener: (event: any) => void): void;
  removeEventListener?(type: string, listener: (event: any) => void): void;
  close(code?: number, reason?: string): void;
}

export interface UpdateWatcherStatus {
  started: boolean;
  wsConnected: boolean;
  lastCheckedAt: string | null;
  checkInFlight: boolean;
  lastError: string | null;
}

export interface UpdateWatcherConfigPatch {
  serverUrl?: string;
  authToken?: string;
  currentReleaseHash?: string | null;
}

export interface UpdateWatcherOptions {
  serverUrl: string;
  authToken: string;
  currentReleaseHash: string | null;
  pollIntervalMs?: number;
  onUpdateDetected: (
    manifest: UpdateManifest,
    reason: UpdateCheckReason,
  ) => void | Promise<void>;
  onStatusChange?: (status: UpdateWatcherStatus) => void;
  fetchImpl?: FetchLike;
  webSocketFactory?: (url: string) => WebSocketLike;
  addAppStateListener?: (cb: (nextState: string) => void) => () => void;
  addVisibilityListener?: (cb: (visible: boolean) => void) => () => void;
  addFocusListener?: (cb: () => void) => () => void;
}

const DEFAULT_POLL_INTERVAL_MS = 5000;
const WS_BASE_RECONNECT_MS = 1000;
const WS_MAX_RECONNECT_MS = 15000;

function normalizeHttpUrl(raw: string): string {
  return raw.trim().replace(/\/+$/, "");
}

function buildWebSocketUrl(baseUrl: string, authToken: string): string {
  const wsBase = baseUrl
    .replace(/^https:\/\//i, "wss://")
    .replace(/^http:\/\//i, "ws://");
  return `${wsBase}/updates/ws?token=${encodeURIComponent(authToken)}`;
}

function defaultWebSocketFactory(url: string): WebSocketLike {
  const GlobalWs = globalThis.WebSocket;
  if (typeof GlobalWs !== "function") {
    throw new Error("WebSocket bu çalışma ortamında kullanılamıyor");
  }
  return new GlobalWs(url) as unknown as WebSocketLike;
}

function defaultVisibilityListener(cb: (visible: boolean) => void): () => void {
  if (typeof document === "undefined" || typeof document.addEventListener !== "function") {
    return () => {};
  }
  const handler = () => {
    cb(document.visibilityState === "visible");
  };
  document.addEventListener("visibilitychange", handler);
  return () => {
    document.removeEventListener("visibilitychange", handler);
  };
}

function defaultFocusListener(cb: () => void): () => void {
  if (typeof window === "undefined" || typeof window.addEventListener !== "function") {
    return () => {};
  }
  const handler = () => {
    cb();
  };
  window.addEventListener("focus", handler);
  return () => {
    window.removeEventListener("focus", handler);
  };
}

function defaultAppStateListener(cb: (nextState: string) => void): () => void {
  const isReactNative =
    typeof navigator !== "undefined" && navigator.product === "ReactNative";
  if (!isReactNative) {
    return () => {};
  }
  // IMPORTANT: Never use dynamic ESM import on the `react-native` barrel here.
  // Metro compiles dynamic import on CommonJS barrels via `importAll()`, which eagerly
  // invokes every lazy getter in react-native/index.js — including removed `PushNotificationIOS`,
  // crashing iOS at launch with `Invariant Violation: new NativeEventEmitter() requires a non-null argument`.
  // Reading `.AppState` through CommonJS `require` accesses only the AppState getter.
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const rn = require("react-native") as {
      AppState?: {
        addEventListener?: (
          type: "change",
          listener: (nextState: string) => void,
        ) => { remove?: () => void };
      };
    };
    const subscription = rn?.AppState?.addEventListener?.("change", (nextState) => {
      cb(nextState);
    });
    return () => {
      subscription?.remove?.();
    };
  } catch {
    // Safe fallback when react-native AppState is unavailable (e.g., Node/Web tests)
    return () => {};
  }
}

export class UpdateWatcher {
  private baseUrl: string;
  private authToken: string;
  private currentReleaseHash: string | null;
  private readonly pollIntervalMs: number;
  private readonly onUpdateDetected: UpdateWatcherOptions["onUpdateDetected"];
  private readonly onStatusChange?: UpdateWatcherOptions["onStatusChange"];
  private readonly customFetch?: FetchLike;
  private readonly webSocketFactory: (url: string) => WebSocketLike;
  private readonly addAppStateListener: (cb: (nextState: string) => void) => () => void;
  private readonly addVisibilityListener: (cb: (visible: boolean) => void) => () => void;
  private readonly addFocusListener: (cb: () => void) => () => void;

  private started = false;
  private wsConnected = false;
  private lastCheckedAt: string | null = null;
  private checkInFlight = false;
  private lastError: string | null = null;

  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private reconnectAttempt = 0;
  private activeSocket: WebSocketLike | null = null;
  private cleanups: Array<() => void> = [];
  private inFlightPromise: Promise<UpdateManifest | null> | null = null;

  constructor(options: UpdateWatcherOptions) {
    this.baseUrl = normalizeHttpUrl(options.serverUrl);
    this.authToken = options.authToken.trim();
    this.currentReleaseHash = options.currentReleaseHash;
    this.pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
    this.onUpdateDetected = options.onUpdateDetected;
    this.onStatusChange = options.onStatusChange;
    this.customFetch = options.fetchImpl;
    this.webSocketFactory = options.webSocketFactory ?? defaultWebSocketFactory;
    this.addAppStateListener = options.addAppStateListener ?? defaultAppStateListener;
    this.addVisibilityListener = options.addVisibilityListener ?? defaultVisibilityListener;
    this.addFocusListener = options.addFocusListener ?? defaultFocusListener;
  }

  getStatus(): UpdateWatcherStatus {
    return {
      started: this.started,
      wsConnected: this.wsConnected,
      lastCheckedAt: this.lastCheckedAt,
      checkInFlight: this.checkInFlight,
      lastError: this.lastError,
    };
  }

  start(): void {
    if (this.started) {
      return;
    }
    this.started = true;
    this.reconnectAttempt = 0;

    // 1. Active 5000ms cache-busted polling
    this.pollTimer = setInterval(() => {
      void this.checkNow("poll");
    }, this.pollIntervalMs);

    // 2. Foreground / resume triggers (iOS AppState + Web visibility/focus)
    this.cleanups.push(
      this.addAppStateListener((nextState) => {
        if (nextState === "active") {
          void this.checkNow("resume");
        }
      }),
    );
    this.cleanups.push(
      this.addVisibilityListener((visible) => {
        if (visible) {
          void this.checkNow("resume");
        }
      }),
    );
    this.cleanups.push(
      this.addFocusListener(() => {
        void this.checkNow("resume");
      }),
    );

    // 3. Real-time WebSocket stream with exponential backoff
    this.connectWebSocket();
    this.emitStatus();
  }

  stop(): void {
    if (!this.started) {
      return;
    }
    this.started = false;

    if (this.pollTimer !== null) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
    this.disconnectWebSocket();

    for (const cleanup of this.cleanups) {
      try {
        cleanup();
      } catch {
        // Ignore cleanup errors during teardown
      }
    }
    this.cleanups = [];
    this.emitStatus();
  }

  updateConfig(patch: UpdateWatcherConfigPatch): void {
    const nextUrl =
      patch.serverUrl !== undefined
        ? normalizeHttpUrl(patch.serverUrl)
        : this.baseUrl;
    const nextToken =
      patch.authToken !== undefined ? patch.authToken.trim() : this.authToken;
    const connectionChanged =
      nextUrl !== this.baseUrl || nextToken !== this.authToken;

    this.baseUrl = nextUrl;
    this.authToken = nextToken;
    if (patch.currentReleaseHash !== undefined) {
      this.currentReleaseHash = patch.currentReleaseHash;
    }

    if (this.started && connectionChanged) {
      this.disconnectWebSocket();
      this.reconnectAttempt = 0;
      this.connectWebSocket();
      this.emitStatus();
    }
  }

  async checkNow(reason: UpdateCheckReason): Promise<UpdateManifest | null> {
    if (!this.baseUrl) {
      return null;
    }
    if (this.inFlightPromise !== null) {
      return this.inFlightPromise;
    }

    this.checkInFlight = true;
    this.emitStatus();

    const runPromise = this.executeSingleFlightCheck(reason);
    this.inFlightPromise = runPromise;
    try {
      return await runPromise;
    } finally {
      this.inFlightPromise = null;
      this.checkInFlight = false;
      this.emitStatus();
    }
  }

  private async executeSingleFlightCheck(
    reason: UpdateCheckReason,
  ): Promise<UpdateManifest | null> {
    const fetchFn = this.resolveFetch();
    if (!fetchFn) {
      return null;
    }

    const url = `${this.baseUrl}/updates/manifest.json?t=${Date.now()}`;
    const headers: Record<string, string> = {
      "Cache-Control": "no-store, no-cache",
      Pragma: "no-cache",
    };
    if (this.authToken) {
      headers["X-Auth-Token"] = this.authToken;
    }

    try {
      const response = await fetchFn(url, {
        method: "GET",
        cache: "no-store",
        headers,
      });
      this.lastCheckedAt = new Date().toISOString();

      if (response.status === 404) {
        this.lastError = null;
        return null;
      }
      if (!response.ok) {
        this.lastError = `HTTP ${response.status}`;
        return null;
      }

      const manifest = (await response.json()) as UpdateManifest;
      this.lastError = null;

      if (
        manifest &&
        typeof manifest.releaseHash === "string" &&
        manifest.releaseHash.length > 0 &&
        manifest.releaseHash !== this.currentReleaseHash
      ) {
        await this.onUpdateDetected(manifest, reason);
      }

      return manifest;
    } catch (err) {
      this.lastCheckedAt = new Date().toISOString();
      this.lastError =
        err instanceof Error ? err.message : "Güncelleme denetimi başarısız oldu";
      return null;
    }
  }

  private resolveFetch(): FetchLike | null {
    if (this.customFetch) {
      return this.customFetch;
    }
    if (typeof globalThis.fetch === "function") {
      return globalThis.fetch.bind(globalThis);
    }
    return null;
  }

  private connectWebSocket(): void {
    if (!this.started || !this.baseUrl || !this.authToken) {
      return;
    }
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }

    const wsUrl = buildWebSocketUrl(this.baseUrl, this.authToken);
    let socket: WebSocketLike;
    try {
      socket = this.webSocketFactory(wsUrl);
    } catch (err) {
      this.wsConnected = false;
      this.lastError =
        err instanceof Error ? err.message : "WebSocket başlatılamadı";
      this.scheduleReconnect();
      this.emitStatus();
      return;
    }

    this.activeSocket = socket;

    const onOpen = () => {
      if (this.activeSocket !== socket || !this.started) {
        return;
      }
      this.wsConnected = true;
      this.reconnectAttempt = 0;
      this.lastError = null;
      this.emitStatus();
    };

    const onMessage = (event: { data?: unknown }) => {
      if (this.activeSocket !== socket || !this.started) {
        return;
      }
      if (typeof event?.data !== "string") {
        return;
      }
      try {
        const parsed = JSON.parse(event.data) as {
          type?: string;
          releaseHash?: string;
        };
        if (parsed?.type === "UPDATE_AVAILABLE") {
          void this.checkNow("ws");
        }
      } catch {
        // Ignore malformed non-JSON frames
      }
    };

    const onCloseOrError = () => {
      if (this.activeSocket !== socket) {
        return;
      }
      this.activeSocket = null;
      this.wsConnected = false;
      if (this.started) {
        this.scheduleReconnect();
      }
      this.emitStatus();
    };

    socket.addEventListener("open", onOpen);
    socket.addEventListener("message", onMessage);
    socket.addEventListener("close", onCloseOrError);
    socket.addEventListener("error", onCloseOrError);
  }

  private scheduleReconnect(): void {
    if (!this.started || this.reconnectTimer !== null) {
      return;
    }
    const delayMs = Math.min(
      WS_MAX_RECONNECT_MS,
      WS_BASE_RECONNECT_MS * 2 ** this.reconnectAttempt,
    );
    this.reconnectAttempt += 1;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connectWebSocket();
    }, delayMs);
  }

  private disconnectWebSocket(): void {
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    const socket = this.activeSocket;
    this.activeSocket = null;
    this.wsConnected = false;
    if (socket) {
      try {
        socket.close();
      } catch {
        // Ignore close errors
      }
    }
  }

  private emitStatus(): void {
    this.onStatusChange?.(this.getStatus());
  }
}

export function shouldStartAppUpdateWatcher(
  webContext?: Pick<WebShellBridgeContext, "onRequestUpdateCheck"> | null,
): boolean {
  return !Boolean(webContext?.onRequestUpdateCheck);
}

export interface ManualUpdateCheckParams {
  isNativeAvailable: boolean;
  hasWebShellUpdater: boolean;
  checkAndApplyUpdate: (force?: boolean) => Promise<UpdateApplyResult>;
  watcherCheckNow?: () => Promise<UpdateManifest | null>;
}

export async function runManualUpdateCheck(
  params: ManualUpdateCheckParams,
): Promise<string> {
  if (params.isNativeAvailable || params.hasWebShellUpdater) {
    const result = await params.checkAndApplyUpdate(true);
    if (result.updated) {
      return `v${result.version} (#${result.buildNumber}) uygulandı!`;
    }
    if (result.buildNumber > 0 || result.version !== "0.0.0") {
      return `Güncel sürümdesiniz: v${result.version} (#${result.buildNumber}).`;
    }
    return "Sunucuda yeni güncelleme bulunamadı.";
  }

  const manifest = await params.watcherCheckNow?.();
  if (manifest) {
    return `Güncel sürümdesiniz: v${manifest.version} (#${manifest.buildNumber}).`;
  }
  return "Sunucuda yeni güncelleme bulunamadı.";
}
