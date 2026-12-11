import "./patcher.css";
import {
  WebPatcherEngine,
  registerServiceWorkerIfSupported,
} from "./patcher";
import { PatcherOverlayController } from "./patcher-ui";
import { createPersistentStore, type ShellConfig } from "./storage";

const LS_SERVER_URL_KEY = "kartpilot.patcher.serverUrl.v1";
const LS_AUTH_TOKEN_KEY = "kartpilot.patcher.authToken.v1";

function normalizeUrl(raw: string): string {
  return raw.trim().replace(/\/+$/, "");
}

function inferDefaultServerUrl(): string {
  if (
    typeof window !== "undefined" &&
    window.location &&
    /^https?:$/i.test(window.location.protocol)
  ) {
    const { hostname, port, protocol, origin } = window.location;
    if (port === "8420" || (protocol === "https:" && !port)) {
      return normalizeUrl(origin);
    }
    if (hostname && hostname !== "localhost" && hostname !== "127.0.0.1") {
      return `${protocol}//${hostname}:8420`;
    }
    return `http://${hostname || "localhost"}:8420`;
  }
  return "http://localhost:8420";
}

function readLocalStorage(key: string): string | null {
  try {
    return window.localStorage.getItem(key);
  } catch {
    return null;
  }
}

function writeLocalStorage(key: string, value: string): void {
  try {
    window.localStorage.setItem(key, value);
  } catch {
    // Ignore storage quota / privacy mode restrictions
  }
}

function extractBootstrapTokenFromLocation(): string | null {
  if (typeof window === "undefined") {
    return null;
  }
  try {
    const hashParams = new URLSearchParams(
      window.location.hash.replace(/^#/, ""),
    );
    const searchParams = new URLSearchParams(window.location.search);
    const token =
      hashParams.get("token")?.trim() ||
      searchParams.get("token")?.trim() ||
      null;
    if (token && window.history?.replaceState) {
      const cleanUrl = `${window.location.pathname}`;
      window.history.replaceState(null, "", cleanUrl);
    }
    return token;
  } catch {
    return null;
  }
}

declare global {
  interface Window {
    __KARTPILOT_SHELL__?: {
      openSettings: () => void;
      checkForUpdatesNow: () => Promise<unknown>;
      getStorageBackend: () => string;
    };
  }
}

async function bootstrapWebShell(): Promise<void> {
  // Register Service Worker strictly in Secure Contexts (HTTPS / localhost).
  // Plain Raspberry Pi 4 LAN HTTP (http://192.168.x.x:8420) skips SW with zero errors.
  await registerServiceWorkerIfSupported();

  const store = await createPersistentStore();

  const overlayRoot =
    document.getElementById("patcher-overlay-root") ?? document.body;
  const appContainer =
    document.getElementById("kartpilot-root") ?? document.body;

  const storedConfig = await store.getConfig();
  const urlToken = extractBootstrapTokenFromLocation();
  const initialConfig: ShellConfig = {
    serverUrl: normalizeUrl(
      storedConfig?.serverUrl ||
        readLocalStorage(LS_SERVER_URL_KEY) ||
        inferDefaultServerUrl(),
    ),
    authToken: (
      urlToken ||
      storedConfig?.authToken ||
      readLocalStorage(LS_AUTH_TOKEN_KEY) ||
      ""
    ).trim(),
  };

  if (urlToken) {
    await store.setConfig(initialConfig);
    writeLocalStorage(LS_SERVER_URL_KEY, initialConfig.serverUrl);
    writeLocalStorage(LS_AUTH_TOKEN_KEY, initialConfig.authToken);
  }

  const overlay = new PatcherOverlayController(overlayRoot);
  const engine = new WebPatcherEngine({
    serverUrl: initialConfig.serverUrl,
    authToken: initialConfig.authToken,
    store,
    overlay,
    appContainer,
    onConfigPersisted: (cfg) => {
      writeLocalStorage(LS_SERVER_URL_KEY, cfg.serverUrl);
      writeLocalStorage(LS_AUTH_TOKEN_KEY, cfg.authToken);
    },
  });

  window.__KARTPILOT_SHELL__ = {
    openSettings: () => overlay.showSetupModal(engine.getConfig()),
    checkForUpdatesNow: () => engine.checkNow("manual", true),
    getStorageBackend: () => store.backend,
  };

  await engine.bootAndStart();
}

void bootstrapWebShell();
