import {
  ResumableRangeDownloader,
  Sha256MismatchError,
  type FetchLike,
} from "./downloader";
import { PatcherOverlayController, type TransportMode } from "./patcher-ui";
import { isValidSha256Hex } from "./sha256";
import type {
  ManifestFileEntry,
  PersistentFileStore,
  ShellConfig,
  StorageBackend,
  UpdateManifest,
} from "./storage";

export type {
  ManifestFileEntry,
  PersistentFileStore,
  ShellConfig,
  StorageBackend,
  UpdateManifest,
  WebPlatformManifest,
} from "./storage";

export const COMPLETION_HOLD_MS = 2000;
export const POLL_INTERVAL_MS = 5000;
const FADE_OUT_DURATION_MS = 280;
const WS_BASE_RECONNECT_MS = 1000;
const WS_MAX_RECONNECT_MS = 15000;
const SSE_FALLBACK_THRESHOLD = 2;
const HOTSWAP_STYLE_ATTR = "data-kartpilot-hotswap";

export type UpdateCheckReason = "boot" | "poll" | "ws" | "sse" | "resume" | "manual";

export interface UpdateApplyResult {
  updated: boolean;
  version: string;
  buildNumber: number;
  downloadedFiles: number;
  skippedFiles: number;
}

export interface WebShellBridgeContext {
  serverUrl: string;
  authToken: string;
  currentVersion: string | null;
  version: string;
  buildNumber: number;
  releaseHash: string;
  storageBackend: StorageBackend;
  hotSwapCount: number;
  rolledBackFrom: string | null;
  rolledBackReleaseHash: string | null;
  onConfigChanged: (serverUrl: string, authToken: string) => void;
  onRequestUpdateCheck: (force?: boolean) => Promise<UpdateApplyResult>;
  checkForUpdatesNow: (force?: boolean) => Promise<UpdateApplyResult>;
  onMarkHealthy: () => void;
}

export interface WebSocketLike {
  readonly readyState?: number;
  addEventListener(type: string, listener: (event: any) => void): void;
  removeEventListener?(type: string, listener: (event: any) => void): void;
  close(code?: number, reason?: string): void;
}

export interface EventSourceLike {
  addEventListener(type: string, listener: (event: any) => void): void;
  removeEventListener?(type: string, listener: (event: any) => void): void;
  close(): void;
}

export interface HotSwapRuntimeOptions {
  store: PersistentFileStore;
  container: HTMLElement;
  importModule?: (blobUrl: string) => Promise<unknown>;
  createObjectURL?: (blob: Blob) => string;
  revokeObjectURL?: (url: string) => void;
}

export interface HotSwapMountContext {
  serverUrl: string;
  authToken: string;
  checkForUpdatesNow: (force?: boolean) => Promise<UpdateApplyResult>;
  onConfigChanged: (serverUrl: string, authToken: string) => void;
  onMarkHealthy?: () => void;
}

export interface WebPatcherEngineOptions {
  serverUrl: string;
  authToken: string;
  store: PersistentFileStore;
  overlay: PatcherOverlayController;
  appContainer: HTMLElement;
  pollIntervalMs?: number;
  completionHoldMs?: number;
  fadeOutDurationMs?: number;
  fetchImpl?: FetchLike;
  webSocketFactory?: (url: string) => WebSocketLike;
  eventSourceFactory?: (url: string) => EventSourceLike;
  onHotSwap?: (
    manifest: UpdateManifest,
    store: PersistentFileStore,
  ) => Promise<void> | void;
  importModule?: (blobUrl: string) => Promise<unknown>;
  createObjectURL?: (blob: Blob) => string;
  revokeObjectURL?: (url: string) => void;
  onConfigPersisted?: (config: ShellConfig) => void;
}

interface KartPilotGlobalMountHandle {
  mountKartPilot?: (
    container: HTMLElement,
    context?: WebShellBridgeContext,
  ) => (() => void) | void;
  unmountKartPilot?: () => void;
  mount?: (
    container: HTMLElement,
    context?: WebShellBridgeContext,
  ) => (() => void) | void;
  unmount?: () => void;
}

declare global {
  interface Window {
    __KARTPILOT_APP__?: KartPilotGlobalMountHandle;
    __KARTPILOT_MOUNT__?: (
      container: HTMLElement,
      context?: WebShellBridgeContext,
    ) => (() => void) | void;
    __KARTPILOT_DISABLE_AUTO_MOUNT__?: boolean;
  }
}

function normalizeServerUrl(raw: string): string {
  return raw.trim().replace(/\/+$/, "");
}

function delay(ms: number): Promise<void> {
  if (ms <= 0) {
    return Promise.resolve();
  }
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function containsApkText(value: string): boolean {
  const lower = value.trim().toLowerCase().replace(/\\/g, "/");
  return (
    lower.endsWith(".apk") ||
    lower.includes(".apk/") ||
    lower.includes(".apk?")
  );
}

function validateRelativeAssetPath(value: unknown, field: string): string {
  if (typeof value !== "string" || !value.trim()) {
    throw new Error(`Geçersiz manifest alanı: ${field}`);
  }
  const cleaned = value.trim();
  if (
    cleaned.startsWith("/") ||
    cleaned.startsWith("\\") ||
    cleaned.includes("..") ||
    cleaned.includes("\0")
  ) {
    throw new Error(`Güvensiz manifest dosya yolu: ${cleaned}`);
  }
  if (containsApkText(cleaned)) {
    throw new Error(`Yasaklı .apk dosya yolu reddedildi: ${cleaned}`);
  }
  return cleaned;
}

export function validateWebManifest(raw: unknown): UpdateManifest {
  if (typeof raw !== "object" || raw === null) {
    throw new Error("Manifest JSON nesnesi geçersiz.");
  }
  const obj = raw as Record<string, unknown>;
  if (obj.schemaVersion !== 1) {
    throw new Error(`Desteklenmeyen manifest schemaVersion: ${String(obj.schemaVersion)}`);
  }
  if (typeof obj.version !== "string" || !obj.version.trim()) {
    throw new Error("Manifest sürüm bilgisi (version) eksik.");
  }
  if (
    typeof obj.buildNumber !== "number" ||
    !Number.isInteger(obj.buildNumber) ||
    obj.buildNumber < 0
  ) {
    throw new Error("Manifest buildNumber geçersiz.");
  }
  if (typeof obj.releaseHash !== "string" || !isValidSha256Hex(obj.releaseHash)) {
    throw new Error("Manifest releaseHash geçerli bir SHA-256 özeti değil.");
  }

  const platforms = obj.platforms;
  if (typeof platforms !== "object" || platforms === null) {
    throw new Error("Manifest platforms bölümü eksik.");
  }
  const platformRecord = platforms as Record<string, unknown>;
  for (const key of Object.keys(platformRecord)) {
    if (key.toLowerCase() === "android") {
      throw new Error(
        "Yasaklı 'android' platformu içeren manifest reddedildi (yalnızca iOS ve Web desteklenir).",
      );
    }
    if (key !== "ios" && key !== "web") {
      throw new Error(`Desteklenmeyen manifest platformu: ${key}`);
    }
  }

  const webRaw = platformRecord.web;
  if (typeof webRaw !== "object" || webRaw === null) {
    throw new Error("Manifest içinde platforms.web tanımı eksik.");
  }
  const webObj = webRaw as Record<string, unknown>;
  const entryHtml = validateRelativeAssetPath(webObj.entryHtml, "web.entryHtml");
  const entryPoint =
    webObj.entryPoint == null
      ? null
      : validateRelativeAssetPath(webObj.entryPoint, "web.entryPoint");

  const stylesheetsRaw = Array.isArray(webObj.stylesheets)
    ? webObj.stylesheets
    : [];
  const stylesheets = stylesheetsRaw.map((item, idx) =>
    validateRelativeAssetPath(item, `web.stylesheets[${idx}]`),
  );

  if (!Array.isArray(webObj.files) || webObj.files.length === 0) {
    throw new Error("Manifest web.files listesi boş olamaz.");
  }

  const files: ManifestFileEntry[] = webObj.files.map((item, idx) => {
    if (typeof item !== "object" || item === null) {
      throw new Error(`Geçersiz web.files[${idx}] girdisi.`);
    }
    const f = item as Record<string, unknown>;
    const path = validateRelativeAssetPath(f.path, `web.files[${idx}].path`);
    if (typeof f.url !== "string" || !f.url.trim() || containsApkText(f.url)) {
      throw new Error(`Geçersiz veya yasaklı web.files[${idx}].url değeri.`);
    }
    if (typeof f.sha256 !== "string" || !isValidSha256Hex(f.sha256)) {
      throw new Error(`Geçersiz web.files[${idx}].sha256 değeri.`);
    }
    if (typeof f.size !== "number" || !Number.isFinite(f.size) || f.size < 0) {
      throw new Error(`Geçersiz web.files[${idx}].size değeri.`);
    }
    if (typeof f.mimeType !== "string" || !f.mimeType.trim()) {
      throw new Error(`Geçersiz web.files[${idx}].mimeType değeri.`);
    }
    return {
      path,
      url: f.url.trim(),
      sha256: f.sha256.trim().toLowerCase(),
      size: f.size,
      mimeType: f.mimeType.trim(),
    };
  });

  return {
    schemaVersion: 1,
    version: obj.version.trim(),
    buildNumber: obj.buildNumber,
    releasedAt: typeof obj.releasedAt === "string" ? obj.releasedAt : "",
    releaseHash: obj.releaseHash,
    minNativeShellVersion:
      typeof obj.minNativeShellVersion === "string"
        ? obj.minNativeShellVersion
        : "1.0.0",
    releaseNotes: typeof obj.releaseNotes === "string" ? obj.releaseNotes : "",
    platforms: {
      web: {
        entryHtml,
        entryPoint,
        stylesheets,
        files,
      },
    },
  };
}

function normalizeRelativeRef(ref: string): string {
  return ref.trim().replace(/^\.\//, "");
}

function parseEntryRefsFromHtml(html: string): {
  entryScripts: string[];
  stylesheets: string[];
} {
  const entryScripts: string[] = [];
  const stylesheets: string[] = [];

  const scriptRe = /<script\b[^>]*\bsrc=["']([^"']+)["'][^>]*>/gi;
  let scriptMatch: RegExpExecArray | null;
  while ((scriptMatch = scriptRe.exec(html)) !== null) {
    entryScripts.push(normalizeRelativeRef(scriptMatch[1]));
  }

  const linkRe =
    /<link\b[^>]*\brel=["'][^"']*stylesheet[^"']*["'][^>]*\bhref=["']([^"']+)["'][^>]*>/gi;
  let linkMatch: RegExpExecArray | null;
  while ((linkMatch = linkRe.exec(html)) !== null) {
    stylesheets.push(normalizeRelativeRef(linkMatch[1]));
  }

  return { entryScripts, stylesheets };
}

function decodeUtf8(bytes: Uint8Array): string {
  if (typeof TextDecoder !== "undefined") {
    return new TextDecoder("utf-8").decode(bytes);
  }
  let out = "";
  for (let i = 0; i < bytes.length; i += 1) {
    out += String.fromCharCode(bytes[i]);
  }
  return out;
}

export async function registerServiceWorkerIfSupported(options?: {
  isSecureContext?: boolean;
  swUrl?: string;
}): Promise<boolean> {
  const secure =
    options?.isSecureContext ??
    (typeof globalThis.isSecureContext === "boolean"
      ? globalThis.isSecureContext
      : false);

  if (
    !secure ||
    typeof navigator === "undefined" ||
    !("serviceWorker" in navigator) ||
    typeof navigator.serviceWorker?.register !== "function"
  ) {
    return false;
  }

  try {
    await navigator.serviceWorker.register(options?.swUrl ?? "./sw.js", {
      scope: "./",
    });
    return true;
  } catch {
    return false;
  }
}

export class HotSwapRuntime {
  private readonly store: PersistentFileStore;
  private readonly container: HTMLElement;
  private readonly importModule: (blobUrl: string) => Promise<unknown>;
  private readonly createObjectURL: (blob: Blob) => string;
  private readonly revokeObjectURL: (url: string) => void;

  private activeUnmount: (() => void) | null = null;
  private hotSwapCount = 0;

  constructor(options: HotSwapRuntimeOptions) {
    this.store = options.store;
    this.container = options.container;
    this.importModule =
      options.importModule ??
      ((blobUrl: string) => import(/* @vite-ignore */ blobUrl));
    this.createObjectURL =
      options.createObjectURL ?? ((blob: Blob) => URL.createObjectURL(blob));
    this.revokeObjectURL =
      options.revokeObjectURL ?? ((url: string) => URL.revokeObjectURL(url));
  }

  getHotSwapCount(): number {
    return this.hotSwapCount;
  }

  async mountManifest(
    manifest: UpdateManifest,
    context: HotSwapMountContext,
  ): Promise<number> {
    const web = manifest.platforms.web;
    if (!web) {
      throw new Error("Web manifest bölümü bulunamadı.");
    }

    const fileByPath = new Map<string, ManifestFileEntry>();
    for (const file of web.files) {
      fileByPath.set(normalizeRelativeRef(file.path), file);
    }

    let htmlRefs: { entryScripts: string[]; stylesheets: string[] } = {
      entryScripts: [],
      stylesheets: [],
    };
    const htmlEntry = fileByPath.get(normalizeRelativeRef(web.entryHtml));
    if (htmlEntry) {
      const htmlBytes = await this.store.readBlob(htmlEntry.sha256);
      if (htmlBytes) {
        htmlRefs = parseEntryRefsFromHtml(decodeUtf8(htmlBytes));
      }
    }

    const cssPaths =
      web.stylesheets.length > 0 ? web.stylesheets : htmlRefs.stylesheets;
    const cssTexts: string[] = [];
    for (const cssPath of cssPaths) {
      const entry = fileByPath.get(normalizeRelativeRef(cssPath));
      if (!entry) {
        continue;
      }
      const cssBytes = await this.store.readBlob(entry.sha256);
      if (cssBytes) {
        cssTexts.push(decodeUtf8(cssBytes));
      }
    }

    const resolvedEntryPath =
      web.entryPoint ??
      htmlRefs.entryScripts[0] ??
      web.files.find((f) => f.path.endsWith(".js") || f.path.endsWith(".mjs"))
        ?.path;

    if (!resolvedEntryPath) {
      throw new Error("Web manifest içinde çalıştırılacak JS entryPoint bulunamadı.");
    }

    const entryFile = fileByPath.get(normalizeRelativeRef(resolvedEntryPath));
    if (!entryFile) {
      throw new Error(
        `Entry JS dosyası manifest files listesinde yok: ${resolvedEntryPath}`,
      );
    }

    const jsBytes = await this.store.readBlob(entryFile.sha256);
    if (!jsBytes) {
      throw new Error(
        `Entry JS blob kalıcı depolamada bulunamadı: ${entryFile.path}`,
      );
    }

    // Unmount previously mounted KartPilot instance before swapping
    this.unmountActive();

    // Inject fresh stylesheets into document.head
    const previousStyles = Array.from(
      document.head.querySelectorAll(`style[${HOTSWAP_STYLE_ATTR}]`),
    );
    const nextStyleNodes: HTMLStyleElement[] = [];
    for (const cssText of cssTexts) {
      const styleEl = document.createElement("style");
      styleEl.setAttribute(HOTSWAP_STYLE_ATTR, "true");
      styleEl.textContent = cssText;
      document.head.appendChild(styleEl);
      nextStyleNodes.push(styleEl);
    }
    for (const oldStyle of previousStyles) {
      if (!nextStyleNodes.includes(oldStyle as HTMLStyleElement)) {
        oldStyle.remove();
      }
    }

    window.__KARTPILOT_DISABLE_AUTO_MOUNT__ = true;

    const cleanBytes = new Uint8Array(jsBytes.byteLength);
    cleanBytes.set(jsBytes);
    const blob = new Blob([cleanBytes.buffer], {
      type: "application/javascript",
    });
    const blobUrl = this.createObjectURL(blob);

    let importedModule: unknown;
    try {
      importedModule = await this.importModule(blobUrl);
    } finally {
      this.revokeObjectURL(blobUrl);
    }

    const modRecord =
      typeof importedModule === "object" && importedModule !== null
        ? (importedModule as KartPilotGlobalMountHandle)
        : undefined;

    const mountFn =
      window.__KARTPILOT_APP__?.mountKartPilot ??
      window.__KARTPILOT_APP__?.mount ??
      window.__KARTPILOT_MOUNT__ ??
      modRecord?.mountKartPilot ??
      modRecord?.mount;

    if (typeof mountFn !== "function") {
      throw new Error(
        "Yüklenen web paketinde window.__KARTPILOT_APP__.mountKartPilot bulunamadı.",
      );
    }

    this.hotSwapCount += 1;

    const bridgeContext: WebShellBridgeContext = {
      serverUrl: context.serverUrl,
      authToken: context.authToken,
      currentVersion: manifest.version,
      version: manifest.version,
      buildNumber: manifest.buildNumber,
      releaseHash: manifest.releaseHash,
      storageBackend: this.store.backend,
      hotSwapCount: this.hotSwapCount,
      rolledBackFrom: null,
      rolledBackReleaseHash: null,
      onConfigChanged: context.onConfigChanged,
      onRequestUpdateCheck: context.checkForUpdatesNow,
      checkForUpdatesNow: context.checkForUpdatesNow,
      onMarkHealthy: context.onMarkHealthy ?? (() => {}),
    };

    const maybeUnmount = mountFn(this.container, bridgeContext);
    this.activeUnmount = typeof maybeUnmount === "function" ? maybeUnmount : null;

    return this.hotSwapCount;
  }

  unmountActive(): void {
    if (this.activeUnmount) {
      try {
        this.activeUnmount();
      } catch {
        // Ignore unmount errors during hot-swap
      }
      this.activeUnmount = null;
    }
    try {
      window.__KARTPILOT_APP__?.unmountKartPilot?.();
      window.__KARTPILOT_APP__?.unmount?.();
    } catch {
      // Ignore unmount errors during hot-swap
    }
    this.container.innerHTML = "";
  }
}

export class WebPatcherEngine {
  private serverUrl: string;
  private authToken: string;
  private readonly store: PersistentFileStore;
  private readonly overlay: PatcherOverlayController;
  private readonly downloader: ResumableRangeDownloader;
  private readonly hotSwapRuntime: HotSwapRuntime;
  private readonly pollIntervalMs: number;
  private readonly completionHoldMs: number;
  private readonly fadeOutDurationMs: number;
  private readonly fetchImpl: FetchLike;
  private readonly webSocketFactory: (url: string) => WebSocketLike;
  private readonly eventSourceFactory?: (url: string) => EventSourceLike;
  private readonly onHotSwap?: WebPatcherEngineOptions["onHotSwap"];
  private readonly onConfigPersisted?: WebPatcherEngineOptions["onConfigPersisted"];

  private started = false;
  private activeManifest: UpdateManifest | null = null;
  private transportMode: TransportMode = "poll";
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private fadeOutTimer: ReturnType<typeof setTimeout> | null = null;
  private fadeOutGeneration = 0;
  private reconnectAttempt = 0;
  private consecutiveWsFailures = 0;
  private activeSocket: WebSocketLike | null = null;
  private activeEventSource: EventSourceLike | null = null;
  private listenerCleanups: Array<() => void> = [];
  private inFlightPromise: Promise<UpdateApplyResult> | null = null;
  private lastResumeTriggerAt = 0;

  constructor(options: WebPatcherEngineOptions) {
    this.serverUrl = normalizeServerUrl(options.serverUrl);
    this.authToken = options.authToken.trim();
    this.store = options.store;
    this.overlay = options.overlay;
    this.pollIntervalMs = options.pollIntervalMs ?? POLL_INTERVAL_MS;
    this.completionHoldMs = options.completionHoldMs ?? COMPLETION_HOLD_MS;
    this.fadeOutDurationMs = options.fadeOutDurationMs ?? FADE_OUT_DURATION_MS;
    this.fetchImpl =
      options.fetchImpl ?? ((input, init) => globalThis.fetch(input, init));
    this.webSocketFactory =
      options.webSocketFactory ??
      ((url: string) => new WebSocket(url) as unknown as WebSocketLike);
    this.eventSourceFactory =
      options.eventSourceFactory ??
      (typeof EventSource === "function"
        ? (url: string) => new EventSource(url) as unknown as EventSourceLike
        : undefined);
    this.onHotSwap = options.onHotSwap;
    this.onConfigPersisted = options.onConfigPersisted;

    this.downloader = new ResumableRangeDownloader({
      serverUrl: this.serverUrl,
      authToken: this.authToken,
      store: this.store,
      fetchImpl: this.fetchImpl,
    });

    this.hotSwapRuntime = new HotSwapRuntime({
      store: this.store,
      container: options.appContainer,
      importModule: options.importModule,
      createObjectURL: options.createObjectURL,
      revokeObjectURL: options.revokeObjectURL,
    });

    this.overlay.setCallbacks({
      onRetry: () => {
        void this.checkNow("manual", true);
      },
      onGetConfig: () => this.getConfig(),
      onSaveConfig: async (nextUrl, nextToken) => {
        await this.updateConfig(nextUrl, nextToken);
        await this.checkNow("manual", true);
      },
      onTestConnection: (candidateUrl, candidateToken) =>
        this.testConnection(candidateUrl, candidateToken),
    });
  }

  getActiveManifest(): UpdateManifest | null {
    return this.activeManifest;
  }

  getConfig(): ShellConfig {
    return {
      serverUrl: this.serverUrl,
      authToken: this.authToken,
    };
  }

  async bootAndStart(): Promise<void> {
    const cached = await this.store.getActiveManifest();
    let mountedCached = false;

    if (cached) {
      try {
        const validated = validateWebManifest(cached);
        const allPresent = await this.hasAllWebBlobs(validated);
        if (allPresent) {
          await this.executeHotSwap(validated);
          this.activeManifest = validated;
          mountedCached = true;
        }
      } catch {
        this.activeManifest = null;
        mountedCached = false;
      }
    }

    this.start();

    if (!mountedCached && !this.authToken) {
      this.overlay.showSetupModal(
        this.getConfig(),
        "İlk kurulum: Pi 4 sunucu adresinizi ve App Token anahtarını girin.",
      );
      return;
    }

    if (!mountedCached) {
      this.overlay.render({
        phase: "checking",
        version: null,
        buildNumber: null,
        currentFile: "manifest.json",
        filesCompleted: 0,
        totalFiles: 0,
        downloadedBytes: 0,
        totalBytes: 0,
        percent: 0,
        speedBytesPerSec: 0,
        statusText: "Pi 4 üzerinden güncel paket kontrol ediliyor...",
        storageBackend: this.store.backend,
        transportMode: this.transportMode,
      });
    }

    await this.checkNow("boot");
  }

  start(): void {
    if (this.started) {
      return;
    }
    this.started = true;
    this.reconnectAttempt = 0;
    this.consecutiveWsFailures = 0;

    // 1. Active 5000ms cache-busted polling
    this.pollTimer = setInterval(() => {
      void this.checkNow("poll");
    }, this.pollIntervalMs);

    // 2. Foreground visibilitychange + window.focus triggers
    if (typeof document !== "undefined") {
      const onVisibility = () => {
        if (document.visibilityState === "visible") {
          this.triggerResumeCheck();
        }
      };
      document.addEventListener("visibilitychange", onVisibility);
      this.listenerCleanups.push(() =>
        document.removeEventListener("visibilitychange", onVisibility),
      );
    }

    if (typeof window !== "undefined") {
      const onFocus = () => {
        this.triggerResumeCheck();
      };
      window.addEventListener("focus", onFocus);
      this.listenerCleanups.push(() =>
        window.removeEventListener("focus", onFocus),
      );
    }

    // 3. WebSocket with exponential backoff + SSE fallback
    this.connectWebSocket();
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
    if (this.fadeOutTimer !== null) {
      clearTimeout(this.fadeOutTimer);
      this.fadeOutTimer = null;
    }
    this.disconnectRealtimeChannels();

    for (const cleanup of this.listenerCleanups) {
      try {
        cleanup();
      } catch {
        // Ignore teardown listener failures
      }
    }
    this.listenerCleanups = [];
  }

  async updateConfig(nextServerUrl: string, nextAuthToken: string): Promise<void> {
    const cleanedUrl = normalizeServerUrl(nextServerUrl);
    const cleanedToken = nextAuthToken.trim();
    if (!/^https?:\/\/.+/i.test(cleanedUrl)) {
      throw new Error(`Geçersiz sunucu adresi: ${nextServerUrl}`);
    }

    const changed =
      cleanedUrl !== this.serverUrl || cleanedToken !== this.authToken;
    this.serverUrl = cleanedUrl;
    this.authToken = cleanedToken;
    this.downloader.updateConfig(cleanedUrl, cleanedToken);

    const cfg: ShellConfig = {
      serverUrl: cleanedUrl,
      authToken: cleanedToken,
    };
    await this.store.setConfig(cfg);
    this.onConfigPersisted?.(cfg);

    if (this.started && changed) {
      this.disconnectRealtimeChannels();
      this.reconnectAttempt = 0;
      this.consecutiveWsFailures = 0;
      this.connectWebSocket();
    }
  }

  async testConnection(
    candidateUrl: string,
    candidateToken: string,
  ): Promise<{ ok: boolean; message: string }> {
    const cleanedUrl = normalizeServerUrl(candidateUrl);
    if (!/^https?:\/\/.+/i.test(cleanedUrl)) {
      return {
        ok: false,
        message: "Sunucu adresi http:// veya https:// ile başlamalıdır.",
      };
    }

    try {
      const healthRes = await this.fetchImpl(`${cleanedUrl}/health`, {
        method: "GET",
        cache: "no-store",
      });
      if (!healthRes.ok) {
        return {
          ok: false,
          message: `Pi 4 sağlık kontrolü HTTP ${healthRes.status} döndürdü.`,
        };
      }
      const healthBody = (await healthRes.json()) as { version?: string };

      const headers: Record<string, string> = {
        "Cache-Control": "no-store, no-cache",
      };
      if (candidateToken.trim()) {
        headers["X-Auth-Token"] = candidateToken.trim();
      }
      const manifestRes = await this.fetchImpl(
        `${cleanedUrl}/updates/manifest.json?t=${Date.now()}`,
        {
          method: "GET",
          cache: "no-store",
          headers,
        },
      );
      if (manifestRes.status === 401 || manifestRes.status === 403) {
        return {
          ok: false,
          message: "Sunucuya ulaşıldı ancak App Token hatalı (HTTP 401).",
        };
      }
      if (manifestRes.status === 404) {
        return {
          ok: true,
          message: `Pi 4 bağlantısı başarılı (v${healthBody.version ?? "1.0.0"}). Henüz paket yayınlanmamış.`,
        };
      }
      if (!manifestRes.ok) {
        return {
          ok: false,
          message: `Manifest kontrolü HTTP ${manifestRes.status} hatası verdi.`,
        };
      }

      return {
        ok: true,
        message: `Pi 4 sunucusu ve yetki doğrulandı (v${healthBody.version ?? "1.0.0"}).`,
      };
    } catch (err) {
      return {
        ok: false,
        message:
          err instanceof Error
            ? `Sunucuya erişilemedi: ${err.message}`
            : "Sunucuya erişilemedi.",
      };
    }
  }

  async checkNow(
    _reason: UpdateCheckReason,
    force = false,
  ): Promise<UpdateApplyResult> {
    if (this.inFlightPromise) {
      return this.inFlightPromise;
    }

    const runPromise = this.executeSingleFlightCheck(force);
    this.inFlightPromise = runPromise;
    try {
      return await runPromise;
    } finally {
      this.inFlightPromise = null;
    }
  }

  async applyManifest(manifest: UpdateManifest): Promise<UpdateApplyResult> {
    const validated = validateWebManifest(manifest);
    const web = validated.platforms.web!;

    this.cancelPendingFadeOut();

    const changedFiles: ManifestFileEntry[] = [];
    let skippedFiles = 0;
    let totalReleaseBytes = 0;

    for (const file of web.files) {
      totalReleaseBytes += file.size;
      const exists = await this.store.hasBlob(file.sha256);
      if (exists) {
        skippedFiles += 1;
      } else {
        changedFiles.push(file);
      }
    }

    let deltaTotalBytes = 0;
    let initialPartialBytes = 0;
    for (const file of changedFiles) {
      deltaTotalBytes += file.size;
      const partial = await this.store.readPartial(file.sha256);
      if (partial && partial.byteLength <= file.size) {
        initialPartialBytes += partial.byteLength;
      }
    }

    const displayTotalBytes =
      changedFiles.length > 0 ? deltaTotalBytes : totalReleaseBytes;
    let completedFiles = 0;
    let accumulatedBaseBytes = 0;

    if (changedFiles.length > 0) {
      this.overlay.render({
        phase: "downloading",
        version: validated.version,
        buildNumber: validated.buildNumber,
        currentFile: changedFiles[0].path,
        filesCompleted: 0,
        totalFiles: changedFiles.length,
        downloadedBytes: initialPartialBytes,
        totalBytes: displayTotalBytes,
        percent:
          displayTotalBytes > 0
            ? Math.min(99, (initialPartialBytes / displayTotalBytes) * 100)
            : 0,
        speedBytesPerSec: 0,
        statusText: `${changedFiles.length} değişen dosya indiriliyor...`,
        storageBackend: this.store.backend,
        transportMode: this.transportMode,
      });
    }

    try {
      for (const file of changedFiles) {
        const result = await this.downloader.downloadFile(file, (progress) => {
          const totalDownloaded = Math.min(
            displayTotalBytes,
            accumulatedBaseBytes + progress.fileBytesDownloaded,
          );
          const pct =
            displayTotalBytes > 0
              ? Math.min(99, (totalDownloaded / displayTotalBytes) * 100)
              : 99;
          this.overlay.render({
            phase: "downloading",
            version: validated.version,
            buildNumber: validated.buildNumber,
            currentFile: file.path,
            filesCompleted: completedFiles,
            totalFiles: changedFiles.length,
            downloadedBytes: totalDownloaded,
            totalBytes: displayTotalBytes,
            percent: pct,
            speedBytesPerSec: progress.speedBytesPerSec,
            statusText: "SHA-256 doğrulamalı delta indiriliyor...",
            storageBackend: this.store.backend,
            transportMode: this.transportMode,
          });
        });

        accumulatedBaseBytes += result.bytes.byteLength;
        completedFiles += 1;

        this.overlay.render({
          phase: "verifying",
          version: validated.version,
          buildNumber: validated.buildNumber,
          currentFile: file.path,
          filesCompleted: completedFiles,
          totalFiles: changedFiles.length,
          downloadedBytes: accumulatedBaseBytes,
          totalBytes: displayTotalBytes,
          percent:
            displayTotalBytes > 0
              ? Math.min(99, (accumulatedBaseBytes / displayTotalBytes) * 100)
              : 99,
          speedBytesPerSec: 0,
          statusText: `${file.path} SHA-256 doğrulandı`,
          storageBackend: this.store.backend,
          transportMode: this.transportMode,
        });
      }

      // Display 100% completion banner and hold for exact 2000ms before zero-F5 swap
      this.overlay.render({
        phase: "completed",
        version: validated.version,
        buildNumber: validated.buildNumber,
        currentFile:
          changedFiles[changedFiles.length - 1]?.path ?? web.entryHtml,
        filesCompleted: changedFiles.length,
        totalFiles: changedFiles.length,
        downloadedBytes: displayTotalBytes,
        totalBytes: displayTotalBytes,
        percent: 100,
        speedBytesPerSec: 0,
        statusText: "✨ Güncelleme Tamamlandı!",
        storageBackend: this.store.backend,
        transportMode: this.transportMode,
      });

      await delay(this.completionHoldMs);

      await this.executeHotSwap(validated);

      // Commit active manifest ONLY after every file has passed SHA-256 check AND hot-swap mount succeeded
      await this.store.setActiveManifest(validated);
      this.activeManifest = validated;

      this.overlay.beginFadeOut();
      this.scheduleOverlayHideAfterFadeOut();

      return {
        updated: true,
        version: validated.version,
        buildNumber: validated.buildNumber,
        downloadedFiles: changedFiles.length,
        skippedFiles,
      };
    } catch (err) {
      const errorMessage =
        err instanceof Sha256MismatchError
          ? `${err.message} Önceki kararlı sürüm korundu.`
          : err instanceof Error
            ? err.message
            : "Güncelleme uygulanırken beklenmeyen bir hata oluştu.";

      this.overlay.render({
        phase: "error",
        version: validated.version,
        buildNumber: validated.buildNumber,
        currentFile: changedFiles[completedFiles]?.path ?? null,
        filesCompleted: completedFiles,
        totalFiles: changedFiles.length,
        downloadedBytes: accumulatedBaseBytes,
        totalBytes: displayTotalBytes,
        percent:
          displayTotalBytes > 0
            ? Math.round((accumulatedBaseBytes / displayTotalBytes) * 100)
            : 0,
        speedBytesPerSec: 0,
        statusText: "Güncelleme doğrulaması başarısız",
        errorMessage,
        storageBackend: this.store.backend,
        transportMode: this.transportMode,
      });

      throw err;
    }
  }

  private async executeSingleFlightCheck(
    force: boolean,
  ): Promise<UpdateApplyResult> {
    const currentVersion = this.activeManifest?.version ?? "0.0.0";
    const currentBuild = this.activeManifest?.buildNumber ?? 0;

    if (!this.serverUrl || (!force && this.overlay.isSetupOpen())) {
      return {
        updated: false,
        version: currentVersion,
        buildNumber: currentBuild,
        downloadedFiles: 0,
        skippedFiles: 0,
      };
    }

    const headers: Record<string, string> = {
      "Cache-Control": "no-store, no-cache",
      Pragma: "no-cache",
    };
    if (this.authToken) {
      headers["X-Auth-Token"] = this.authToken;
    }

    let response: Response;
    try {
      response = await this.fetchImpl(
        `${this.serverUrl}/updates/manifest.json?t=${Date.now()}`,
        {
          method: "GET",
          cache: "no-store",
          headers,
        },
      );
    } catch (err) {
      if (!this.activeManifest || force) {
        this.overlay.render({
          phase: "error",
          version: this.activeManifest?.version ?? null,
          buildNumber: this.activeManifest?.buildNumber ?? null,
          currentFile: null,
          filesCompleted: 0,
          totalFiles: 0,
          downloadedBytes: 0,
          totalBytes: 0,
          percent: 0,
          speedBytesPerSec: 0,
          statusText: "Pi 4 sunucusuna ulaşılamadı",
          errorMessage:
            err instanceof Error
              ? `Bağlantı hatası: ${err.message}`
              : "Pi 4 sunucusu çevrimdışı.",
          storageBackend: this.store.backend,
          transportMode: this.transportMode,
        });
      }
      return {
        updated: false,
        version: currentVersion,
        buildNumber: currentBuild,
        downloadedFiles: 0,
        skippedFiles: 0,
      };
    }

    if (response.status === 404) {
      if (!this.activeManifest || force) {
        this.overlay.render({
          phase: "error",
          version: this.activeManifest?.version ?? null,
          buildNumber: this.activeManifest?.buildNumber ?? null,
          currentFile: null,
          filesCompleted: 0,
          totalFiles: 0,
          downloadedBytes: 0,
          totalBytes: 0,
          percent: 0,
          speedBytesPerSec: 0,
          statusText: "Henüz yayınlanmış web paketi yok",
          errorMessage:
            "Sunucuda henüz yayınlanmış sürüm bulunamadı (npm run publish çalıştırın).",
          storageBackend: this.store.backend,
          transportMode: this.transportMode,
        });
      } else if (this.activeManifest) {
        this.overlay.hide();
      }
      return {
        updated: false,
        version: currentVersion,
        buildNumber: currentBuild,
        downloadedFiles: 0,
        skippedFiles: 0,
      };
    }

    if (response.status === 401 || response.status === 403) {
      if ((!this.activeManifest && !this.overlay.isSetupOpen()) || force) {
        this.overlay.showSetupModal(
          this.getConfig(),
          "Erişim anahtarı (App Token) geçersiz veya eksik (HTTP 401).",
          true,
        );
      }
      return {
        updated: false,
        version: currentVersion,
        buildNumber: currentBuild,
        downloadedFiles: 0,
        skippedFiles: 0,
      };
    }

    if (!response.ok) {
      if (!this.activeManifest || force) {
        this.overlay.render({
          phase: "error",
          version: this.activeManifest?.version ?? null,
          buildNumber: this.activeManifest?.buildNumber ?? null,
          currentFile: null,
          filesCompleted: 0,
          totalFiles: 0,
          downloadedBytes: 0,
          totalBytes: 0,
          percent: 0,
          speedBytesPerSec: 0,
          statusText: "Güncelleme denetimi başarısız",
          errorMessage: `Pi 4 sunucusu HTTP ${response.status} yanıtı döndürdü.`,
          storageBackend: this.store.backend,
          transportMode: this.transportMode,
        });
      }
      return {
        updated: false,
        version: currentVersion,
        buildNumber: currentBuild,
        downloadedFiles: 0,
        skippedFiles: 0,
      };
    }

    let parsedManifest: UpdateManifest;
    try {
      const rawJson = await response.json();
      parsedManifest = validateWebManifest(rawJson);
    } catch (err) {
      if (!this.activeManifest || force) {
        this.overlay.render({
          phase: "error",
          version: this.activeManifest?.version ?? null,
          buildNumber: this.activeManifest?.buildNumber ?? null,
          currentFile: "manifest.json",
          filesCompleted: 0,
          totalFiles: 0,
          downloadedBytes: 0,
          totalBytes: 0,
          percent: 0,
          speedBytesPerSec: 0,
          statusText: "Manifest doğrulama hatası",
          errorMessage:
            err instanceof Error ? err.message : "Geçersiz manifest yanıtı.",
          storageBackend: this.store.backend,
          transportMode: this.transportMode,
        });
      }
      return {
        updated: false,
        version: currentVersion,
        buildNumber: currentBuild,
        downloadedFiles: 0,
        skippedFiles: 0,
      };
    }

    const sameHash =
      this.activeManifest !== null &&
      parsedManifest.releaseHash === this.activeManifest.releaseHash;
    const allBlobsPresent = sameHash
      ? await this.hasAllWebBlobs(parsedManifest)
      : false;

    if (sameHash && allBlobsPresent && !force) {
      return {
        updated: false,
        version: parsedManifest.version,
        buildNumber: parsedManifest.buildNumber,
        downloadedFiles: 0,
        skippedFiles: parsedManifest.platforms.web?.files.length ?? 0,
      };
    }

    if (sameHash && allBlobsPresent && force) {
      this.overlay.hide();
      return {
        updated: false,
        version: parsedManifest.version,
        buildNumber: parsedManifest.buildNumber,
        downloadedFiles: 0,
        skippedFiles: parsedManifest.platforms.web?.files.length ?? 0,
      };
    }

    try {
      return await this.applyManifest(parsedManifest);
    } catch {
      return {
        updated: false,
        version: currentVersion,
        buildNumber: currentBuild,
        downloadedFiles: 0,
        skippedFiles: 0,
      };
    }
  }

  private async hasAllWebBlobs(manifest: UpdateManifest): Promise<boolean> {
    const files = manifest.platforms.web?.files ?? [];
    if (files.length === 0) {
      return false;
    }
    for (const file of files) {
      if (!(await this.store.hasBlob(file.sha256))) {
        return false;
      }
    }
    return true;
  }

  private async executeHotSwap(manifest: UpdateManifest): Promise<void> {
    if (this.onHotSwap) {
      await this.onHotSwap(manifest, this.store);
      return;
    }

    await this.hotSwapRuntime.mountManifest(manifest, {
      serverUrl: this.serverUrl,
      authToken: this.authToken,
      checkForUpdatesNow: (force = false) => this.checkNow("manual", force),
      onConfigChanged: (nextUrl, nextToken) => {
        void this.updateConfig(nextUrl, nextToken);
      },
      onMarkHealthy: () => {
        // Web bundle mounted cleanly without throwing
      },
    });
  }

  private cancelPendingFadeOut(): void {
    this.fadeOutGeneration += 1;
    if (this.fadeOutTimer !== null) {
      clearTimeout(this.fadeOutTimer);
      this.fadeOutTimer = null;
    }
  }

  private scheduleOverlayHideAfterFadeOut(): void {
    this.cancelPendingFadeOut();
    const token = this.fadeOutGeneration;
    this.fadeOutTimer = setTimeout(() => {
      this.fadeOutTimer = null;
      if (token === this.fadeOutGeneration) {
        this.overlay.hide();
      }
    }, this.fadeOutDurationMs);
  }

  private triggerResumeCheck(): void {
    const now = Date.now();
    if (now - this.lastResumeTriggerAt < 500) {
      return;
    }
    this.lastResumeTriggerAt = now;
    void this.checkNow("resume");
  }

  private connectWebSocket(): void {
    if (!this.started || !this.serverUrl || !this.authToken) {
      this.transportMode = "poll";
      return;
    }
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }

    const wsBase = this.serverUrl
      .replace(/^https:\/\//i, "wss://")
      .replace(/^http:\/\//i, "ws://");
    const wsUrl = `${wsBase}/updates/ws?token=${encodeURIComponent(this.authToken)}`;

    let socket: WebSocketLike;
    try {
      socket = this.webSocketFactory(wsUrl);
    } catch {
      this.consecutiveWsFailures += 1;
      if (this.consecutiveWsFailures >= SSE_FALLBACK_THRESHOLD) {
        this.connectSseFallback();
      }
      this.scheduleWsReconnect();
      return;
    }

    this.activeSocket = socket;

    const onOpen = () => {
      if (this.activeSocket !== socket || !this.started) {
        return;
      }
      this.reconnectAttempt = 0;
      this.consecutiveWsFailures = 0;
      this.transportMode = "ws";
      this.closeSseFallback();
    };

    const onMessage = (event: { data?: unknown }) => {
      if (this.activeSocket !== socket || !this.started) {
        return;
      }
      if (typeof event?.data !== "string") {
        return;
      }
      try {
        const parsed = JSON.parse(event.data) as { type?: string };
        if (parsed?.type === "UPDATE_AVAILABLE") {
          void this.checkNow("ws");
        }
      } catch {
        // Ignore malformed WS payloads
      }
    };

    const onCloseOrError = () => {
      if (this.activeSocket !== socket) {
        return;
      }
      this.activeSocket = null;
      this.consecutiveWsFailures += 1;
      if (this.started) {
        if (this.consecutiveWsFailures >= SSE_FALLBACK_THRESHOLD) {
          this.connectSseFallback();
        } else {
          this.transportMode = "poll";
        }
        this.scheduleWsReconnect();
      }
    };

    socket.addEventListener("open", onOpen);
    socket.addEventListener("message", onMessage);
    socket.addEventListener("close", onCloseOrError);
    socket.addEventListener("error", onCloseOrError);
  }

  private connectSseFallback(): void {
    if (
      !this.started ||
      this.activeEventSource ||
      !this.eventSourceFactory ||
      !this.serverUrl ||
      !this.authToken
    ) {
      return;
    }

    const sseUrl = `${this.serverUrl}/updates/events?token=${encodeURIComponent(this.authToken)}`;
    try {
      const es = this.eventSourceFactory(sseUrl);
      this.activeEventSource = es;
      this.transportMode = "sse";

      es.addEventListener("message", (event: { data?: unknown }) => {
        if (this.activeEventSource !== es || !this.started) {
          return;
        }
        if (typeof event?.data !== "string") {
          return;
        }
        try {
          const parsed = JSON.parse(event.data) as { type?: string };
          if (parsed?.type === "UPDATE_AVAILABLE") {
            void this.checkNow("sse");
          }
        } catch {
          // Ignore malformed SSE frames
        }
      });

      es.addEventListener("error", () => {
        if (this.activeEventSource === es) {
          this.closeSseFallback();
        }
      });
    } catch {
      this.transportMode = "poll";
    }
  }

  private closeSseFallback(): void {
    const es = this.activeEventSource;
    this.activeEventSource = null;
    if (es) {
      try {
        es.close();
      } catch {
        // Ignore close failures
      }
    }
    if (this.transportMode === "sse") {
      this.transportMode = "poll";
    }
  }

  private scheduleWsReconnect(): void {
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

  private disconnectRealtimeChannels(): void {
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    const socket = this.activeSocket;
    this.activeSocket = null;
    if (socket) {
      try {
        socket.close();
      } catch {
        // Ignore close errors
      }
    }
    this.closeSseFallback();
    this.transportMode = "poll";
  }
}
