import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { UpdateManifest } from "../../domain/types";
import {
  UpdateWatcher,
  runManualUpdateCheck,
  shouldStartAppUpdateWatcher,
  type WebSocketLike,
} from "../UpdateWatcher";
import { PatcherBridge } from "../PatcherBridge";

function makeManifest(version: string, buildNumber: number, releaseHash: string): UpdateManifest {
  return {
    schemaVersion: 1,
    version,
    buildNumber,
    releasedAt: "2026-12-11T19:00:00Z",
    releaseHash,
    minNativeShellVersion: "1.0.0",
    releaseNotes: `Release ${version}`,
    platforms: {
      ios: {
        entryBundle: "main.ios.jsbundle",
        files: [
          {
            path: "main.ios.jsbundle",
            url: `/updates/packages/sha256/${releaseHash}/main.ios.jsbundle`,
            sha256: releaseHash,
            size: 102400,
            mimeType: "application/javascript",
          },
        ],
      },
      web: {
        entryHtml: "index.html",
        entryPoint: "assets/index.js",
        stylesheets: [],
        files: [
          {
            path: "index.html",
            url: `/updates/packages/sha256/${releaseHash}/index.html`,
            sha256: releaseHash,
            size: 1024,
            mimeType: "text/html",
          },
        ],
      },
    },
  };
}

class MockWebSocket implements WebSocketLike {
  readonly url: string;
  readyState = 0;
  private listeners = new Map<string, Set<(event: any) => void>>();
  closed = false;

  constructor(url: string) {
    this.url = url;
  }

  addEventListener(type: string, listener: (event: any) => void): void {
    let bucket = this.listeners.get(type);
    if (!bucket) {
      bucket = new Set();
      this.listeners.set(type, bucket);
    }
    bucket.add(listener);
  }

  removeEventListener(type: string, listener: (event: any) => void): void {
    this.listeners.get(type)?.delete(listener);
  }

  close(): void {
    this.closed = true;
    this.readyState = 3;
    this.emit("close", {});
  }

  emit(type: string, event: any): void {
    if (type === "open") {
      this.readyState = 1;
    } else if (type === "close") {
      this.readyState = 3;
    }
    for (const cb of this.listeners.get(type) ?? []) {
      cb(event);
    }
  }
}

describe("Task 7 UpdateWatcher & PatcherBridge", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-11T19:00:00Z"));
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("test_polls_every_5000ms_with_no_store_and_timestamp", async () => {
    const hashV1 = "a".repeat(64);
    const hashV2 = "b".repeat(64);
    let pollCount = 0;
    const calls: Array<{ url: string; init?: RequestInit }> = [];

    const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      calls.push({ url, init });
      pollCount += 1;
      const manifest =
        pollCount >= 3
          ? makeManifest("1.0.1", 2, hashV2)
          : makeManifest("1.0.0", 1, hashV1);
      return new Response(JSON.stringify(manifest), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    });

    const onUpdateDetected = vi.fn();
    const sockets: MockWebSocket[] = [];

    const watcher = new UpdateWatcher({
      serverUrl: "http://192.168.1.44:8420/",
      authToken: "secret-pin-token",
      currentReleaseHash: hashV1,
      pollIntervalMs: 5000,
      onUpdateDetected,
      fetchImpl,
      webSocketFactory: (url) => {
        const ws = new MockWebSocket(url);
        sockets.push(ws);
        return ws;
      },
      addAppStateListener: () => () => {},
      addVisibilityListener: () => () => {},
      addFocusListener: () => () => {},
    });

    watcher.start();

    await vi.advanceTimersByTimeAsync(5000);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(onUpdateDetected).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(5000);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(onUpdateDetected).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(5000);
    expect(fetchImpl).toHaveBeenCalledTimes(3);
    expect(onUpdateDetected).toHaveBeenCalledTimes(1);
    expect(onUpdateDetected.mock.calls[0][0].releaseHash).toBe(hashV2);
    expect(onUpdateDetected.mock.calls[0][1]).toBe("poll");

    for (const call of calls) {
      expect(call.url).toMatch(
        /^http:\/\/192\.168\.1\.44:8420\/updates\/manifest\.json\?t=\d+$/,
      );
      expect(call.init?.cache).toBe("no-store");
      const headers = call.init?.headers as Record<string, string>;
      expect(headers["Cache-Control"]).toContain("no-store");
      expect(headers["Pragma"]).toBe("no-cache");
      expect(headers["X-Auth-Token"]).toBe("secret-pin-token");
    }

    const timestamps = calls.map((c) => Number(new URL(c.url).searchParams.get("t")));
    expect(timestamps[1] - timestamps[0]).toBe(5000);
    expect(timestamps[2] - timestamps[1]).toBe(5000);

    expect(sockets[0].url).toBe(
      "ws://192.168.1.44:8420/updates/ws?token=secret-pin-token",
    );

    watcher.stop();
  });

  it("test_ws_update_available_and_foreground_trigger_deduplicated_by_mutex", async () => {
    const hashV1 = "1".repeat(64);
    const hashV2 = "2".repeat(64);

    let resolveFetch!: (resp: Response) => void;
    const fetchImpl = vi.fn(
      () =>
        new Promise<Response>((resolve) => {
          resolveFetch = resolve;
        }),
    );

    let resolveUpdateCallback!: () => void;
    const onUpdateDetected = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveUpdateCallback = resolve;
        }),
    );

    const sockets: MockWebSocket[] = [];
    const listeners: {
      appState: ((nextState: string) => void) | null;
      visibility: ((visible: boolean) => void) | null;
      focus: (() => void) | null;
    } = {
      appState: null,
      visibility: null,
      focus: null,
    };

    const watcher = new UpdateWatcher({
      serverUrl: "https://pi.evim.local:8420",
      authToken: "tok/123",
      currentReleaseHash: hashV1,
      pollIntervalMs: 5000,
      onUpdateDetected,
      fetchImpl,
      webSocketFactory: (url) => {
        const ws = new MockWebSocket(url);
        sockets.push(ws);
        return ws;
      },
      addAppStateListener: (cb) => {
        listeners.appState = cb;
        return () => {
          listeners.appState = null;
        };
      },
      addVisibilityListener: (cb) => {
        listeners.visibility = cb;
        return () => {
          listeners.visibility = null;
        };
      },
      addFocusListener: (cb) => {
        listeners.focus = cb;
        return () => {
          listeners.focus = null;
        };
      },
    });

    watcher.start();
    expect(sockets).toHaveLength(1);
    expect(sockets[0].url).toBe("wss://pi.evim.local:8420/updates/ws?token=tok%2F123");

    sockets[0].emit("open", {});
    expect(watcher.getStatus().wsConnected).toBe(true);

    // Fire WS UPDATE_AVAILABLE + AppState: active + visibilitychange + focus simultaneously
    sockets[0].emit("message", {
      data: JSON.stringify({
        type: "UPDATE_AVAILABLE",
        version: "1.0.2",
        buildNumber: 3,
        releaseHash: hashV2,
      }),
    });
    listeners.appState?.("active");
    listeners.visibility?.(true);
    listeners.focus?.();

    expect(watcher.getStatus().checkInFlight).toBe(true);
    expect(fetchImpl).toHaveBeenCalledTimes(1);

    resolveFetch(
      new Response(JSON.stringify(makeManifest("1.0.2", 3, hashV2)), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
    );

    await vi.waitFor(() => {
      expect(onUpdateDetected).toHaveBeenCalledTimes(1);
    });

    // Triggering manual/poll while onUpdateDetected is still executing must stay deduplicated
    const secondCheckPromise = watcher.checkNow("manual");
    expect(fetchImpl).toHaveBeenCalledTimes(1);

    resolveUpdateCallback();
    await secondCheckPromise;

    expect(onUpdateDetected).toHaveBeenCalledTimes(1);
    expect(watcher.getStatus().checkInFlight).toBe(false);
    expect(watcher.getStatus().lastCheckedAt).toBeTruthy();

    // Verify exponential backoff reconnect on WS close: 1s -> 2s -> 4s -> 8s -> 15s cap
    const expectedDelays = [1000, 2000, 4000, 8000, 15000, 15000];
    for (let i = 0; i < expectedDelays.length; i += 1) {
      const currentWs = sockets[sockets.length - 1];
      currentWs.emit("close", {});
      expect(watcher.getStatus().wsConnected).toBe(false);

      const delay = expectedDelays[i];
      await vi.advanceTimersByTimeAsync(delay - 1);
      expect(sockets).toHaveLength(i + 1);

      await vi.advanceTimersByTimeAsync(1);
      expect(sockets).toHaveLength(i + 2);
    }

    // Opening resets backoff back to 1000ms
    const recoveredWs = sockets[sockets.length - 1];
    recoveredWs.emit("open", {});
    expect(watcher.getStatus().wsConnected).toBe(true);
    recoveredWs.emit("close", {});
    await vi.advanceTimersByTimeAsync(999);
    expect(sockets).toHaveLength(expectedDelays.length + 1);
    await vi.advanceTimersByTimeAsync(1);
    expect(sockets).toHaveLength(expectedDelays.length + 2);

    watcher.stop();
    expect(listeners.appState).toBeNull();
    expect(listeners.visibility).toBeNull();
    expect(listeners.focus).toBeNull();
  });

  it("test_patcher_bridge_safe_fallback_in_non_native_runtime", async () => {
    expect(PatcherBridge.isNativeAvailable()).toBe(false);
    expect(PatcherBridge.markBundleHealthy()).toBe(true);

    const saved = PatcherBridge.setServerConfig("http://192.168.1.99:8420/", "my-token");
    expect(saved).toBe(true);

    const cfg = PatcherBridge.getServerConfig();
    expect(cfg.serverUrl).toBe("http://192.168.1.99:8420");
    expect(cfg.authToken).toBe("my-token");

    const updateRes = await PatcherBridge.checkAndApplyUpdate(false);
    expect(updateRes.updated).toBe(false);

    const sub = PatcherBridge.subscribeProgress(() => {});
    expect(typeof sub.remove).toBe("function");
    sub.remove();

    expect(await PatcherBridge.recognizeImageNative("file:///tmp/test.png")).toBeNull();
    expect(
      await PatcherBridge.cropRegionNative("file:///tmp/test.png", [0.1, 0.2, 0.5, 0.05]),
    ).toBeNull();
  });

  it("test_update_config_restarts_ws_and_handles_http_errors_gracefully", async () => {
    const hashV1 = "c".repeat(64);
    const sockets: MockWebSocket[] = [];
    const fetchImpl = vi.fn(async () => {
      return new Response(JSON.stringify({ detail: "No release yet" }), {
        status: 404,
        headers: { "Content-Type": "application/json" },
      });
    });

    const watcher = new UpdateWatcher({
      serverUrl: "http://192.168.1.50:8420",
      authToken: "token-a",
      currentReleaseHash: hashV1,
      pollIntervalMs: 5000,
      onUpdateDetected: vi.fn(),
      fetchImpl,
      webSocketFactory: (url) => {
        const ws = new MockWebSocket(url);
        sockets.push(ws);
        return ws;
      },
      addAppStateListener: () => () => {},
      addVisibilityListener: () => () => {},
      addFocusListener: () => () => {},
    });

    watcher.start();
    expect(sockets).toHaveLength(1);
    expect(sockets[0].url).toBe("ws://192.168.1.50:8420/updates/ws?token=token-a");

    const manualRes = await watcher.checkNow("manual");
    expect(manualRes).toBeNull();
    expect(watcher.getStatus().checkInFlight).toBe(false);
    expect(watcher.getStatus().lastError).toBeNull();

    watcher.updateConfig({
      serverUrl: "https://pi.home.arpa:8420/",
      authToken: "token-b",
    });

    expect(sockets[0].closed).toBe(true);
    expect(sockets).toHaveLength(2);
    expect(sockets[1].url).toBe("wss://pi.home.arpa:8420/updates/ws?token=token-b");

    watcher.stop();
    expect(sockets[1].closed).toBe(true);
  });

  it("test_skips_duplicate_watcher_and_double_manual_check_inside_web_shell", async () => {
    const onRequestUpdateCheck = vi.fn(async () => ({
      updated: false,
      version: "1.0.2",
      buildNumber: 3,
      downloadedFiles: 0,
      skippedFiles: 2,
    }));

    expect(shouldStartAppUpdateWatcher({ onRequestUpdateCheck })).toBe(false);
    expect(shouldStartAppUpdateWatcher(null)).toBe(true);
    expect(shouldStartAppUpdateWatcher({})).toBe(true);

    PatcherBridge.registerWebShellContext({
      serverUrl: "http://192.168.1.44:8420",
      authToken: "tok-shell",
      currentVersion: "1.0.2",
      buildNumber: 3,
      onRequestUpdateCheck,
    });

    const watcherCheckNow = vi.fn(async () => makeManifest("1.0.2", 3, "d".repeat(64)));
    const webShellMsg = await runManualUpdateCheck({
      isNativeAvailable: PatcherBridge.isNativeAvailable(),
      hasWebShellUpdater: !shouldStartAppUpdateWatcher({ onRequestUpdateCheck }),
      checkAndApplyUpdate: (force) => PatcherBridge.checkAndApplyUpdate(force),
      watcherCheckNow,
    });

    expect(onRequestUpdateCheck).toHaveBeenCalledTimes(1);
    expect(onRequestUpdateCheck).toHaveBeenCalledWith(true);
    expect(watcherCheckNow).not.toHaveBeenCalled();
    expect(webShellMsg).toContain("v1.0.2 (#3)");

    // Standalone web (without web-shell context) performs a single watcher check without duplicate bridge call
    PatcherBridge.registerWebShellContext(null);
    const checkBridgeSpy = vi.fn(async () => ({
      updated: false,
      version: "1.0.2",
      buildNumber: 3,
      downloadedFiles: 0,
      skippedFiles: 0,
    }));
    const standaloneMsg = await runManualUpdateCheck({
      isNativeAvailable: false,
      hasWebShellUpdater: false,
      checkAndApplyUpdate: checkBridgeSpy,
      watcherCheckNow,
    });
    expect(watcherCheckNow).toHaveBeenCalledTimes(1);
    expect(checkBridgeSpy).not.toHaveBeenCalled();
    expect(standaloneMsg).toContain("v1.0.2 (#3)");

    // Pin App.tsx wiring so web-shell never instantiates a second UpdateWatcher
    const appSrc = fs.readFileSync(
      path.resolve(__dirname, "..", "..", "App.tsx"),
      "utf8",
    );
    expect(appSrc).toContain("Boolean(webContext?.onRequestUpdateCheck)");
    expect(appSrc).toContain("shouldStartAppUpdateWatcher");
    expect(appSrc).toContain("runManualUpdateCheck");
  });

  it("test_never_dynamically_imports_react_native_barrel_which_crashes_ios_via_push_notification_getter", () => {
    // Regression for iOS launch SIGABRT:
    // Metro compiles `import("react-native")` to `r.importAll(rn)`, which invokes
    // every lazy getter in react-native/index.js — including removed `PushNotificationIOS`,
    // which calls `new NativeEventEmitter(null)` and triggers a fatal Invariant Violation on iOS.
    const srcRoot = path.resolve(__dirname, "..", "..");
    const stack = [srcRoot];
    const dynamicRnImports: string[] = [];

    while (stack.length > 0) {
      const dir = stack.pop()!;
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          if (entry.name !== "__tests__") {
            stack.push(full);
          }
          continue;
        }
        if (!entry.name.endsWith(".ts") && !entry.name.endsWith(".tsx")) {
          continue;
        }
        const content = fs.readFileSync(full, "utf8");
        if (/\bimport\s*\(\s*["']react-native["']\s*\)/.test(content)) {
          dynamicRnImports.push(path.relative(srcRoot, full));
        }
      }
    }

    expect(dynamicRnImports).toEqual([]);

    const appSrc = fs.readFileSync(path.join(srcRoot, "App.tsx"), "utf8");
    expect(appSrc).toContain("addAppStateListener:");

    const apiClientSrc = fs.readFileSync(
      path.join(srcRoot, "services", "apiClient.ts"),
      "utf8",
    );
    expect(apiClientSrc).not.toContain("new URLSearchParams(");
  });
});
