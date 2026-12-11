import type {
  OcrBbox,
  OcrTextBlock,
  PatcherProgressSnapshot,
} from "../domain/types";

export interface ServerConfigState {
  serverUrl: string;
  authToken: string;
  currentVersion: string | null;
  buildNumber: number | null;
  releaseHash: string | null;
  rolledBackFrom: string | null;
  rolledBackReleaseHash: string | null;
  storagePath: string;
}

export interface UpdateApplyResult {
  updated: boolean;
  version: string;
  buildNumber: number;
  downloadedFiles: number;
  skippedFiles: number;
}

export interface VisionRecognizeResult {
  blocks: OcrTextBlock[];
  width: number;
  height: number;
}

export interface ProgressSubscription {
  remove(): void;
}

export interface WebShellBridgeContext {
  serverUrl?: string;
  authToken?: string;
  currentVersion?: string | null;
  buildNumber?: number | null;
  releaseHash?: string | null;
  rolledBackFrom?: string | null;
  rolledBackReleaseHash?: string | null;
  onConfigChanged?: (serverUrl: string, authToken: string) => void;
  onRequestUpdateCheck?: (force?: boolean) => Promise<UpdateApplyResult>;
  onMarkHealthy?: () => void;
}

interface NativeSelfHostedPatcherModule {
  getServerConfig(): ServerConfigState;
  setServerConfig(serverUrl: string, authToken: string): boolean;
  checkAndApplyUpdate(force?: boolean): Promise<UpdateApplyResult>;
  markBundleHealthy(): boolean;
  rollbackToPrevious(): Promise<boolean>;
  openServerConfigOverlay(): void;
  addListener?(
    eventName: string,
    listener: (snapshot: PatcherProgressSnapshot) => void,
  ): ProgressSubscription;
}

interface NativeAppleVisionOcrModule {
  recognizeImage(localUri: string): Promise<VisionRecognizeResult>;
  cropRegion(
    localUri: string,
    x: number,
    y: number,
    w: number,
    h: number,
  ): Promise<string>;
}

const STORAGE_SERVER_URL_KEY = "kartpilot.patcher.serverUrl.v1";
const STORAGE_AUTH_TOKEN_KEY = "kartpilot.patcher.authToken.v1";
const FALLBACK_SERVER_URL = "http://raspberrypi.local:8420";

let memoryServerUrl: string | null = null;
let memoryAuthToken: string | null = null;
let webShellContext: WebShellBridgeContext | null = null;
const jsProgressListeners = new Set<(snapshot: PatcherProgressSnapshot) => void>();

function normalizeServerUrl(raw: string): string {
  return raw.trim().replace(/\/+$/, "");
}

function inferDefaultWebServerUrl(): string {
  if (
    typeof window !== "undefined" &&
    window.location &&
    /^https?:$/i.test(window.location.protocol) &&
    window.location.hostname &&
    window.location.hostname !== "localhost" &&
    window.location.hostname !== "127.0.0.1"
  ) {
    return normalizeServerUrl(window.location.origin);
  }
  return FALLBACK_SERVER_URL;
}

function readLocalValue(key: string): string | null {
  try {
    if (typeof globalThis.localStorage !== "undefined") {
      return globalThis.localStorage.getItem(key);
    }
  } catch {
    // Ignore storage access restrictions
  }
  return null;
}

function writeLocalValue(key: string, value: string): void {
  try {
    if (typeof globalThis.localStorage !== "undefined") {
      globalThis.localStorage.setItem(key, value);
    }
  } catch {
    // Ignore storage access restrictions
  }
}

function isReactNativeRuntime(): boolean {
  return typeof navigator !== "undefined" && navigator.product === "ReactNative";
}

function resolveOptionalNativeModule<T>(moduleName: string): T | null {
  if (!isReactNativeRuntime()) {
    return null;
  }

  try {
    const expoObj = (
      globalThis as { expo?: { modules?: Record<string, unknown> } }
    ).expo;
    const jsiMod = expoObj?.modules?.[moduleName];
    if (jsiMod) {
      return jsiMod as T;
    }
  } catch {
    // Fallback to requireOptionalNativeModule
  }

  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const core = require("expo-modules-core") as {
      requireOptionalNativeModule?: <M>(name: string) => M | null;
    };
    if (typeof core.requireOptionalNativeModule === "function") {
      return core.requireOptionalNativeModule<T>(moduleName);
    }
  } catch {
    // Native module not installed in current host
  }
  return null;
}

function getPatcherModule(): NativeSelfHostedPatcherModule | null {
  return resolveOptionalNativeModule<NativeSelfHostedPatcherModule>(
    "SelfHostedPatcher",
  );
}

function getAppleVisionModule(): NativeAppleVisionOcrModule | null {
  return resolveOptionalNativeModule<NativeAppleVisionOcrModule>(
    "AppleVisionOCR",
  );
}

function unpackBbox(
  bbox: OcrBbox | { x: number; y: number; w: number; h: number },
): [number, number, number, number] {
  if (Array.isArray(bbox)) {
    return [bbox[0], bbox[1], bbox[2], bbox[3]];
  }
  return [bbox.x, bbox.y, bbox.w, bbox.h];
}

async function cropRegionOnWebCanvas(
  uri: string,
  x: number,
  y: number,
  w: number,
  h: number,
): Promise<string | null> {
  if (typeof document === "undefined" || typeof Image === "undefined") {
    return null;
  }
  if (!(w > 0 && h > 0)) {
    return null;
  }

  return new Promise((resolve) => {
    const img = new Image();
    img.crossOrigin = "anonymous";
    img.onload = () => {
      try {
        const width = img.naturalWidth || img.width;
        const height = img.naturalHeight || img.height;
        if (!width || !height) {
          resolve(null);
          return;
        }
        const paddingX = 0.04;
        const paddingY = 0.015;
        let x1 = Math.max(0, x - paddingX);
        const y1 = Math.max(0, y - paddingY);
        let x2 = Math.min(1, x + w + paddingX);
        const y2 = Math.min(1, y + h + paddingY);

        if (w < 0.4 && h <= 0.08) {
          x1 = Math.min(x1, 0.04);
          x2 = Math.max(x2, 0.96);
        }

        const px1 = Math.max(0, Math.min(width - 1, Math.round(x1 * width)));
        const py1 = Math.max(0, Math.min(height - 1, Math.round(y1 * height)));
        const px2 = Math.max(px1 + 1, Math.min(width, Math.round(x2 * width)));
        const py2 = Math.max(py1 + 1, Math.min(height, Math.round(y2 * height)));

        const cropW = px2 - px1;
        const cropH = py2 - py1;
        const canvas = document.createElement("canvas");
        canvas.width = cropW;
        canvas.height = cropH;
        const ctx = canvas.getContext("2d");
        if (!ctx) {
          resolve(null);
          return;
        }
        ctx.drawImage(img, px1, py1, cropW, cropH, 0, 0, cropW, cropH);
        resolve(canvas.toDataURL("image/png"));
      } catch {
        resolve(null);
      }
    };
    img.onerror = () => resolve(null);
    img.src = uri;
  });
}

export const PatcherBridge = {
  isNativeAvailable(): boolean {
    return getPatcherModule() !== null;
  },

  isAppleVisionAvailable(): boolean {
    return getAppleVisionModule() !== null;
  },

  registerWebShellContext(context: WebShellBridgeContext | null): void {
    webShellContext = context;
    if (context?.serverUrl) {
      const cleaned = normalizeServerUrl(context.serverUrl);
      if (cleaned) {
        memoryServerUrl = cleaned;
        writeLocalValue(STORAGE_SERVER_URL_KEY, cleaned);
      }
    }
    if (context?.authToken !== undefined) {
      const cleanedTok = context.authToken.trim();
      memoryAuthToken = cleanedTok;
      writeLocalValue(STORAGE_AUTH_TOKEN_KEY, cleanedTok);
    }
  },

  getServerConfig(): ServerConfigState {
    const nativeMod = getPatcherModule();
    if (nativeMod) {
      try {
        return nativeMod.getServerConfig();
      } catch {
        // Fallback cleanly if native invocation fails unexpectedly
      }
    }

    const storedUrl =
      memoryServerUrl ??
      readLocalValue(STORAGE_SERVER_URL_KEY) ??
      webShellContext?.serverUrl ??
      inferDefaultWebServerUrl();
    const storedToken =
      memoryAuthToken ??
      readLocalValue(STORAGE_AUTH_TOKEN_KEY) ??
      webShellContext?.authToken ??
      "";

    return {
      serverUrl: normalizeServerUrl(storedUrl),
      authToken: storedToken.trim(),
      currentVersion: webShellContext?.currentVersion ?? "1.0.0",
      buildNumber: webShellContext?.buildNumber ?? 1,
      releaseHash: webShellContext?.releaseHash ?? null,
      rolledBackFrom: webShellContext?.rolledBackFrom ?? null,
      rolledBackReleaseHash: webShellContext?.rolledBackReleaseHash ?? null,
      storagePath: "web-local-storage",
    };
  },

  setServerConfig(serverUrl: string, authToken: string): boolean {
    const cleanedUrl = normalizeServerUrl(serverUrl);
    const cleanedToken = authToken.trim();
    if (!cleanedUrl || !/^https?:\/\/.+/i.test(cleanedUrl)) {
      throw new Error(`Geçersiz sunucu adresi: ${serverUrl}`);
    }

    const nativeMod = getPatcherModule();
    if (nativeMod) {
      return nativeMod.setServerConfig(cleanedUrl, cleanedToken);
    }

    memoryServerUrl = cleanedUrl;
    memoryAuthToken = cleanedToken;
    writeLocalValue(STORAGE_SERVER_URL_KEY, cleanedUrl);
    writeLocalValue(STORAGE_AUTH_TOKEN_KEY, cleanedToken);
    webShellContext?.onConfigChanged?.(cleanedUrl, cleanedToken);
    return true;
  },

  async checkAndApplyUpdate(force = false): Promise<UpdateApplyResult> {
    const nativeMod = getPatcherModule();
    if (nativeMod) {
      return nativeMod.checkAndApplyUpdate(force);
    }
    if (webShellContext?.onRequestUpdateCheck) {
      return webShellContext.onRequestUpdateCheck(force);
    }
    const cfg = this.getServerConfig();
    return {
      updated: false,
      version: cfg.currentVersion ?? "1.0.0",
      buildNumber: cfg.buildNumber ?? 1,
      downloadedFiles: 0,
      skippedFiles: 0,
    };
  },

  markBundleHealthy(): boolean {
    const nativeMod = getPatcherModule();
    if (nativeMod) {
      try {
        return nativeMod.markBundleHealthy();
      } catch {
        return false;
      }
    }
    webShellContext?.onMarkHealthy?.();
    return true;
  },

  async rollbackToPrevious(): Promise<boolean> {
    const nativeMod = getPatcherModule();
    if (nativeMod) {
      return nativeMod.rollbackToPrevious();
    }
    return false;
  },

  openServerConfigOverlay(): void {
    const nativeMod = getPatcherModule();
    if (nativeMod && typeof nativeMod.openServerConfigOverlay === "function") {
      nativeMod.openServerConfigOverlay();
    }
  },

  emitProgress(snapshot: PatcherProgressSnapshot): void {
    for (const listener of jsProgressListeners) {
      try {
        listener(snapshot);
      } catch {
        // Isolate subscriber failures
      }
    }
  },

  subscribeProgress(
    cb: (snapshot: PatcherProgressSnapshot) => void,
  ): ProgressSubscription {
    jsProgressListeners.add(cb);
    let nativeSub: ProgressSubscription | null = null;
    const nativeMod = getPatcherModule();
    if (nativeMod && typeof nativeMod.addListener === "function") {
      try {
        nativeSub = nativeMod.addListener("onPatcherProgress", cb);
      } catch {
        nativeSub = null;
      }
    }
    return {
      remove() {
        jsProgressListeners.delete(cb);
        nativeSub?.remove();
        nativeSub = null;
      },
    };
  },

  async recognizeImageNative(
    localUri: string,
  ): Promise<VisionRecognizeResult | null> {
    const visionMod = getAppleVisionModule();
    if (!visionMod) {
      return null;
    }
    return visionMod.recognizeImage(localUri);
  },

  async cropRegionNative(
    localUri: string,
    bbox: OcrBbox | { x: number; y: number; w: number; h: number },
  ): Promise<string | null> {
    const [x, y, w, h] = unpackBbox(bbox);
    const visionMod = getAppleVisionModule();
    if (visionMod) {
      return visionMod.cropRegion(localUri, x, y, w, h);
    }
    return cropRegionOnWebCanvas(localUri, x, y, w, h);
  },
};
