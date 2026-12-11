import "fake-indexeddb/auto";
import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { computeSha256Hex, utf8ToBytes } from "../sha256";
import { createPersistentStore, type PersistentFileStore } from "../storage";
import { ResumableRangeDownloader, Sha256MismatchError } from "../downloader";
import { PatcherOverlayController } from "../patcher-ui";
import {
  COMPLETION_HOLD_MS,
  HotSwapRuntime,
  WebPatcherEngine,
  registerServiceWorkerIfSupported,
  type UpdateManifest,
} from "../patcher";

function sha256Node(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function getHeaderCaseInsensitive(
  headersInit: HeadersInit | undefined,
  name: string,
): string | null {
  if (!headersInit) {
    return null;
  }
  const target = name.toLowerCase();
  if (typeof (headersInit as Headers).get === "function") {
    return (headersInit as Headers).get(name);
  }
  if (Array.isArray(headersInit)) {
    for (const [k, v] of headersInit) {
      if (k.toLowerCase() === target) {
        return v;
      }
    }
    return null;
  }
  for (const [k, v] of Object.entries(headersInit)) {
    if (k.toLowerCase() === target) {
      return String(v);
    }
  }
  return null;
}

function makeWebManifest(
  version: string,
  buildNumber: number,
  files: Array<{ path: string; bytes: Uint8Array; mimeType: string }>,
  options?: { stylesheets?: string[]; entryPoint?: string | null },
): UpdateManifest {
  const entries = files.map((file) => {
    const sha256 = sha256Node(file.bytes);
    return {
      path: file.path,
      url: `/updates/packages/sha256/${sha256}/${file.path}`,
      sha256,
      size: file.bytes.byteLength,
      mimeType: file.mimeType,
    };
  });
  const releaseHash = sha256Node(
    utf8ToBytes(
      `${version}:${buildNumber}:${entries.map((e) => e.sha256).join(",")}`,
    ),
  );
  return {
    schemaVersion: 1,
    version,
    buildNumber,
    releasedAt: "2026-12-11T19:30:00Z",
    releaseHash,
    minNativeShellVersion: "1.0.0",
    releaseNotes: `Web Release ${version}`,
    platforms: {
      web: {
        entryHtml: "index.html",
        entryPoint: options?.entryPoint ?? "assets/index.web-test.js",
        stylesheets: options?.stylesheets ?? [],
        files: entries,
      },
    },
  };
}

class MockWebSocket {
  readonly url: string;
  readyState = 0;
  closed = false;
  private listeners = new Map<string, Set<(event: any) => void>>();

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

describe("Task 8 Web/PWA Shell & Live Patcher", () => {
  beforeEach(() => {
    document.body.innerHTML = "";
    document.head.innerHTML = "";
    localStorage.clear();
    vi.useRealTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    delete (window as { __KARTPILOT_APP__?: unknown }).__KARTPILOT_APP__;
    delete (window as { __KARTPILOT_MOUNT__?: unknown }).__KARTPILOT_MOUNT__;
    delete (window as { __KARTPILOT_DISABLE_AUTO_MOUNT__?: unknown })
      .__KARTPILOT_DISABLE_AUTO_MOUNT__;
  });

  it("test_sha256_pure_fallback_matches_known_vectors", async () => {
    // Simulate plain Pi 4 LAN HTTP where window.crypto.subtle is undefined
    vi.stubGlobal("crypto", { subtle: undefined });

    expect(await computeSha256Hex(utf8ToBytes(""))).toBe(
      "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
    );
    expect(await computeSha256Hex(utf8ToBytes("abc"))).toBe(
      "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
    );
    expect(
      await computeSha256Hex(
        utf8ToBytes("abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq"),
      ),
    ).toBe("248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1");

    const multiBlock = utf8ToBytes(
      "abcdefghbcdefghicdefghijdefghijkefghijklfghijklmghijklmnhijklmnoijklmnopjklmnopqklmnopqrlmnopqrsmnopqrstnopqrstu",
    );
    expect(await computeSha256Hex(multiBlock)).toBe(
      "cf5b16a778af8380036ce59e7b0492370b249b11e8f07a51afac45037afee9d1",
    );

    // Larger binary payload across multiple 64-byte blocks
    const binaryPayload = new Uint8Array(4097);
    for (let i = 0; i < binaryPayload.length; i += 1) {
      binaryPayload[i] = (i * 31 + 7) & 0xff;
    }
    expect(await computeSha256Hex(binaryPayload)).toBe(
      sha256Node(binaryPayload),
    );
  });

  it("test_non_secure_context_falls_back_to_indexeddb", async () => {
    const store = await createPersistentStore({
      isSecureContext: false,
      getDirectory: undefined,
      dbName: `kartpilot-test-idb-${Date.now()}-${Math.random()}`,
    });

    expect(store.backend).toBe("indexeddb");

    const payload = new Uint8Array([10, 20, 30, 40, 50, 60]);
    const digest = sha256Node(payload);
    expect(await store.hasBlob(digest)).toBe(false);

    await store.writeBlob(digest, payload);
    expect(await store.hasBlob(digest)).toBe(true);
    const readBack = await store.readBlob(digest);
    expect(readBack).toEqual(payload);

    await store.appendPartial(digest, new Uint8Array([1, 2, 3]));
    await store.appendPartial(digest, new Uint8Array([4, 5]));
    expect(await store.readPartial(digest)).toEqual(
      new Uint8Array([1, 2, 3, 4, 5]),
    );
    await store.deletePartial(digest);
    expect(await store.readPartial(digest)).toBeNull();

    const manifest = makeWebManifest("1.0.0", 1, [
      { path: "assets/index.web-test.js", bytes: payload, mimeType: "application/javascript" },
    ]);
    await store.setActiveManifest(manifest);
    expect(await store.getActiveManifest()).toEqual(manifest);

    await store.setConfig({
      serverUrl: "http://192.168.1.44:8420",
      authToken: "lan-secret",
    });
    expect(await store.getConfig()).toEqual({
      serverUrl: "http://192.168.1.44:8420",
      authToken: "lan-secret",
    });

    // Service Worker must be skipped cleanly in non-Secure Contexts without throwing
    const swRegistered = await registerServiceWorkerIfSupported({
      isSecureContext: false,
    });
    expect(swRegistered).toBe(false);
  });

  it("test_tampered_download_rejected_and_active_preserved", async () => {
    const store = await createPersistentStore({
      isSecureContext: false,
      dbName: `kartpilot-test-range-${Date.now()}-${Math.random()}`,
    });

    // Commit an existing active v1.0.0 release
    const v1Bytes = utf8ToBytes("console.log('v1');");
    const v1Manifest = makeWebManifest("1.0.0", 1, [
      {
        path: "assets/index.web-test.js",
        bytes: v1Bytes,
        mimeType: "application/javascript",
      },
    ]);
    await store.writeBlob(v1Manifest.platforms.web!.files[0].sha256, v1Bytes);
    await store.setActiveManifest(v1Manifest);

    // Prepare a 2-chunk payload for Range resume testing
    const fullBytes = new Uint8Array(512);
    for (let i = 0; i < fullBytes.length; i += 1) {
      fullBytes[i] = (i * 17 + 3) & 0xff;
    }
    const chunk1 = fullBytes.slice(0, 256);
    const chunk2 = fullBytes.slice(256);
    const expectedHash = sha256Node(fullBytes);
    const targetEntry = {
      path: "assets/index.web-v2.js",
      url: `/updates/packages/sha256/${expectedHash}/assets/index.web-v2.js`,
      sha256: expectedHash,
      size: fullBytes.byteLength,
      mimeType: "application/javascript",
    };

    // Seed partial chunk 1 in persistent store
    await store.appendPartial(expectedHash, chunk1);
    const seededPartial = await store.readPartial(expectedHash);
    expect(seededPartial?.byteLength).toBe(256);

    // 1) Clean HTTP Range resume (206 Partial Content) succeeds and verifies SHA-256
    const rangeHeadersSeen: string[] = [];
    const cleanFetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const range = getHeaderCaseInsensitive(init?.headers, "Range") ?? "";
      rangeHeadersSeen.push(range);
      expect(range).toBe("bytes=256-");
      return new Response(chunk2, {
        status: 206,
        headers: {
          "Content-Range": `bytes 256-${fullBytes.byteLength - 1}/${fullBytes.byteLength}`,
          "Content-Length": String(chunk2.byteLength),
          "X-Content-SHA256": expectedHash,
        },
      });
    });

    const cleanDownloader = new ResumableRangeDownloader({
      serverUrl: "http://192.168.1.44:8420",
      authToken: "secret-token",
      store,
      fetchImpl: cleanFetch,
    });
    const cleanResult = await cleanDownloader.downloadFile(targetEntry);
    expect(rangeHeadersSeen).toEqual(["bytes=256-"]);
    expect(cleanResult.bytes).toEqual(fullBytes);
    expect(await store.hasBlob(expectedHash)).toBe(true);
    expect(await store.readPartial(expectedHash)).toBeNull();

    // 2) Flip 1 byte in chunk 2 during a WebPatcherEngine update -> rejects & preserves v1.0.0
    const badChunk1 = utf8ToBytes("export const v = 2; // part1 ");
    const badChunk2 = utf8ToBytes("part2-clean-bytes-here-123456");
    const badFull = new Uint8Array(badChunk1.length + badChunk2.length);
    badFull.set(badChunk1, 0);
    badFull.set(badChunk2, badChunk1.length);
    const v2Manifest = makeWebManifest("1.0.1", 2, [
      {
        path: "assets/index.web-test.js",
        bytes: badFull,
        mimeType: "application/javascript",
      },
    ]);
    const v2Entry = v2Manifest.platforms.web!.files[0];

    await store.appendPartial(v2Entry.sha256, badChunk1);
    const tamperedChunk2 = badChunk2.slice();
    tamperedChunk2[tamperedChunk2.length - 1] ^= 0xff; // Flip 1 bit/byte

    const tamperedFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes("/updates/manifest.json")) {
        return new Response(JSON.stringify(v2Manifest), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      const range = getHeaderCaseInsensitive(init?.headers, "Range");
      expect(range).toBe(`bytes=${badChunk1.length}-`);
      return new Response(tamperedChunk2, {
        status: 206,
        headers: {
          "Content-Range": `bytes ${badChunk1.length}-${badFull.length - 1}/${badFull.length}`,
          "Content-Length": String(tamperedChunk2.length),
        },
      });
    });

    const overlayRoot = document.createElement("div");
    document.body.appendChild(overlayRoot);
    const appRoot = document.createElement("div");
    document.body.appendChild(appRoot);
    const overlay = new PatcherOverlayController(overlayRoot);
    const onHotSwap = vi.fn();

    const engine = new WebPatcherEngine({
      serverUrl: "http://192.168.1.44:8420",
      authToken: "secret-token",
      store,
      overlay,
      appContainer: appRoot,
      fetchImpl: tamperedFetch,
      webSocketFactory: (url) => new MockWebSocket(url),
      onHotSwap,
    });

    await expect(engine.applyManifest(v2Manifest)).rejects.toThrow(
      Sha256MismatchError,
    );

    // Corrupted partial must be discarded, corrupted blob not committed, v1.0.0 untouched
    expect(await store.readPartial(v2Entry.sha256)).toBeNull();
    expect(await store.hasBlob(v2Entry.sha256)).toBe(false);
    expect(await store.getActiveManifest()).toEqual(v1Manifest);
    expect(onHotSwap).not.toHaveBeenCalled();
  });

  it("test_completion_overlay_holds_exact_2000ms_before_hotswap", async () => {
    vi.useFakeTimers({
      toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"],
    });
    expect(COMPLETION_HOLD_MS).toBe(2000);

    const store = await createPersistentStore({
      isSecureContext: false,
      dbName: `kartpilot-test-hold-${Date.now()}-${Math.random()}`,
    });

    const jsBytes = utf8ToBytes("window.__KARTPILOT_TEST_LOADED__ = true;");
    const cssBytes = utf8ToBytes("body { background: #000000; }");
    const manifest = makeWebManifest(
      "1.0.2",
      3,
      [
        {
          path: "assets/index.web-test.js",
          bytes: jsBytes,
          mimeType: "application/javascript",
        },
        {
          path: "assets/app.css",
          bytes: cssBytes,
          mimeType: "text/css",
        },
      ],
      { stylesheets: ["assets/app.css"] },
    );

    const blobByUrl = new Map<string, Uint8Array>();
    for (const entry of manifest.platforms.web!.files) {
      blobByUrl.set(
        entry.url,
        entry.path.endsWith(".js") ? jsBytes : cssBytes,
      );
    }

    const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input));
      if (url.pathname === "/updates/manifest.json") {
        return new Response(JSON.stringify(manifest), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      const bytes = blobByUrl.get(url.pathname);
      if (!bytes) {
        return new Response("Not Found", { status: 404 });
      }
      return new Response(bytes, {
        status: 200,
        headers: { "Content-Length": String(bytes.byteLength) },
      });
    });

    const overlayRoot = document.createElement("div");
    document.body.appendChild(overlayRoot);
    const appRoot = document.createElement("div");
    document.body.appendChild(appRoot);
    const overlay = new PatcherOverlayController(overlayRoot);
    const onHotSwap = vi.fn();

    const engine = new WebPatcherEngine({
      serverUrl: "http://192.168.1.44:8420",
      authToken: "secret-token",
      store,
      overlay,
      appContainer: appRoot,
      fetchImpl,
      webSocketFactory: (url) => new MockWebSocket(url),
      onHotSwap,
    });

    const updatePromise = engine.checkNow("manual");

    for (let i = 0; i < 40; i += 1) {
      if (overlayRoot.textContent?.includes("✨ Güncelleme Tamamlandı!")) {
        break;
      }
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
    expect(overlayRoot.textContent).toContain("✨ Güncelleme Tamamlandı!");
    expect(overlayRoot.textContent).toContain("100%");
    expect(overlay.isVisible()).toBe(true);
    expect(onHotSwap).not.toHaveBeenCalled();

    // At t + 1900ms, overlay MUST still be visible and hot-swap MUST NOT have fired
    await vi.advanceTimersByTimeAsync(1900);
    expect(overlayRoot.textContent).toContain("✨ Güncelleme Tamamlandı!");
    expect(overlay.isVisible()).toBe(true);
    expect(onHotSwap).not.toHaveBeenCalled();

    // Cross exact 2000ms hold threshold -> fade-out & zero-F5 hot-swap mounts
    await vi.advanceTimersByTimeAsync(100);
    await updatePromise;

    expect(onHotSwap).toHaveBeenCalledTimes(1);
    expect(onHotSwap.mock.calls[0][0].version).toBe("1.0.2");
    expect(await store.getActiveManifest()).toEqual(manifest);

    // Fade-out transition completes smoothly
    await vi.advanceTimersByTimeAsync(350);
    expect(overlay.isVisible()).toBe(false);
  });

  it("test_rejects_android_and_apk_manifests_and_skips_unchanged_delta_blobs", async () => {
    const store: PersistentFileStore = await createPersistentStore({
      isSecureContext: false,
      dbName: `kartpilot-test-delta-${Date.now()}-${Math.random()}`,
    });

    const unchangedBytes = utf8ToBytes("/* unchanged css */");
    const changedBytes = utf8ToBytes("console.log('delta v2');");
    const manifest = makeWebManifest(
      "1.0.3",
      4,
      [
        {
          path: "assets/style.css",
          bytes: unchangedBytes,
          mimeType: "text/css",
        },
        {
          path: "assets/index.web-test.js",
          bytes: changedBytes,
          mimeType: "application/javascript",
        },
      ],
      { stylesheets: ["assets/style.css"] },
    );

    // Pre-seed unchanged CSS blob so delta loader must NOT request it
    const cssEntry = manifest.platforms.web!.files[0];
    await store.writeBlob(cssEntry.sha256, unchangedBytes);

    const requestedPaths: string[] = [];
    const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input));
      requestedPaths.push(url.pathname);
      if (url.pathname.endsWith("assets/index.web-test.js")) {
        return new Response(changedBytes, {
          status: 200,
          headers: { "Content-Length": String(changedBytes.byteLength) },
        });
      }
      return new Response("Unexpected request", { status: 500 });
    });

    const overlayRoot = document.createElement("div");
    const appRoot = document.createElement("div");
    document.body.append(overlayRoot, appRoot);
    const overlay = new PatcherOverlayController(overlayRoot);
    const onHotSwap = vi.fn();

    const engine = new WebPatcherEngine({
      serverUrl: "http://192.168.1.44:8420",
      authToken: "secret-token",
      store,
      overlay,
      appContainer: appRoot,
      fetchImpl,
      webSocketFactory: (url) => new MockWebSocket(url),
      onHotSwap,
      completionHoldMs: 0,
    });

    // Reject android platform
    const androidManifest = {
      ...manifest,
      platforms: {
        ...manifest.platforms,
        android: { files: [] },
      },
    } as unknown as UpdateManifest;
    await expect(engine.applyManifest(androidManifest)).rejects.toThrow(/android/i);

    // Reject .apk file path
    const apkManifest = makeWebManifest("1.0.3", 4, [
      {
        path: "releases/kartpilot.apk",
        bytes: changedBytes,
        mimeType: "application/vnd.android.package-archive",
      },
    ]);
    await expect(engine.applyManifest(apkManifest)).rejects.toThrow(/\.apk/i);

    // Clean delta update requests ONLY changed JS file, skipping cached CSS
    const result = await engine.applyManifest(manifest);
    expect(result.downloadedFiles).toBe(1);
    expect(result.skippedFiles).toBe(1);
    expect(requestedPaths).toEqual([manifest.platforms.web!.files[1].url]);
    expect(onHotSwap).toHaveBeenCalledTimes(1);
  });

  it("test_hotswap_runtime_injects_css_and_calls_webentry_mount_unmount", async () => {
    const store = await createPersistentStore({
      isSecureContext: false,
      dbName: `kartpilot-test-hotswap-${Date.now()}-${Math.random()}`,
    });

    const cssBytes = utf8ToBytes(".kp-test { color: #38bdf8; }");
    const jsBytes = utf8ToBytes("export const loaded = true;");
    const manifest = makeWebManifest(
      "1.0.4",
      5,
      [
        { path: "assets/theme.css", bytes: cssBytes, mimeType: "text/css" },
        {
          path: "assets/index.web-test.js",
          bytes: jsBytes,
          mimeType: "application/javascript",
        },
      ],
      { stylesheets: ["assets/theme.css"] },
    );

    for (const entry of manifest.platforms.web!.files) {
      await store.writeBlob(
        entry.sha256,
        entry.path.endsWith(".css") ? cssBytes : jsBytes,
      );
    }

    const appContainer = document.createElement("div");
    document.body.appendChild(appContainer);

    const prevUnmount = vi.fn();
    const mountCalls: Array<{ container: HTMLElement; ctx: any }> = [];
    const unmountCalls = vi.fn();

    (window as any).__KARTPILOT_APP__ = {
      mountKartPilot: vi.fn((container: HTMLElement, ctx: any) => {
        mountCalls.push({ container, ctx });
        container.innerHTML = `<div data-version="${ctx.version}">Mounted</div>`;
        return unmountCalls;
      }),
      unmountKartPilot: prevUnmount,
    };

    const createObjectURL = vi.fn(() => "blob:http://192.168.1.44:8420/mock-js");
    const revokeObjectURL = vi.fn();
    const checkForUpdatesNow = vi.fn(async () => ({
      updated: false,
      version: "1.0.4",
      buildNumber: 5,
      downloadedFiles: 0,
      skippedFiles: 2,
    }));
    const onConfigChanged = vi.fn();

    const runtime = new HotSwapRuntime({
      store,
      container: appContainer,
      createObjectURL,
      revokeObjectURL,
      importModule: async (blobUrl) => {
        expect(blobUrl).toBe("blob:http://192.168.1.44:8420/mock-js");
        expect((window as any).__KARTPILOT_DISABLE_AUTO_MOUNT__).toBe(true);
        return {};
      },
    });

    const count1 = await runtime.mountManifest(manifest, {
      serverUrl: "http://192.168.1.44:8420",
      authToken: "tok-123",
      checkForUpdatesNow,
      onConfigChanged,
    });

    expect(count1).toBe(1);
    expect(prevUnmount).toHaveBeenCalledTimes(1);
    expect(mountCalls).toHaveLength(1);
    expect(mountCalls[0].container).toBe(appContainer);
    expect(mountCalls[0].ctx).toMatchObject({
      serverUrl: "http://192.168.1.44:8420",
      authToken: "tok-123",
      version: "1.0.4",
      currentVersion: "1.0.4",
      buildNumber: 5,
      releaseHash: manifest.releaseHash,
      storageBackend: "indexeddb",
      hotSwapCount: 1,
    });
    expect(document.head.querySelectorAll("style[data-kartpilot-hotswap]").length).toBe(1);
    expect(revokeObjectURL).toHaveBeenCalledWith(
      "blob:http://192.168.1.44:8420/mock-js",
    );

    // Second hot-swap unmounts first cleanly without F5 reload
    const count2 = await runtime.mountManifest(manifest, {
      serverUrl: "http://192.168.1.44:8420",
      authToken: "tok-123",
      checkForUpdatesNow,
      onConfigChanged,
    });
    expect(count2).toBe(2);
    expect(unmountCalls).toHaveBeenCalledTimes(1);
    expect(mountCalls[1].ctx.hotSwapCount).toBe(2);
  });

  it("test_416_range_not_satisfiable_restarts_cleanly_from_byte_zero", async () => {
    const store = await createPersistentStore({
      isSecureContext: false,
      dbName: `kartpilot-test-416-${Date.now()}-${Math.random()}`,
    });

    const fullBytes = utf8ToBytes("fresh-restart-payload-0123456789");
    const expectedHash = sha256Node(fullBytes);
    const entry = {
      path: "assets/index.web-416.js",
      url: `/updates/packages/sha256/${expectedHash}/assets/index.web-416.js`,
      sha256: expectedHash,
      size: fullBytes.byteLength,
      mimeType: "application/javascript",
    };

    // Seed stale partial offset < size so first call sends Range, server responds 416
    await store.appendPartial(expectedHash, utf8ToBytes("stale-prefix"));

    const rangeCalls: Array<string | null> = [];
    const fetchImpl = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const range = getHeaderCaseInsensitive(init?.headers, "Range");
      rangeCalls.push(range);
      if (rangeCalls.length === 1) {
        return new Response(null, {
          status: 416,
          headers: { "Content-Range": `bytes */${fullBytes.byteLength}` },
        });
      }
      return new Response(fullBytes, {
        status: 200,
        headers: { "Content-Length": String(fullBytes.byteLength) },
      });
    });

    const downloader = new ResumableRangeDownloader({
      serverUrl: "http://192.168.1.44:8420",
      authToken: "tok",
      store,
      fetchImpl,
    });

    const result = await downloader.downloadFile(entry);
    expect(rangeCalls).toEqual(["bytes=12-", null]);
    expect(result.bytes).toEqual(fullBytes);
    expect(await store.hasBlob(expectedHash)).toBe(true);
    expect(await store.readPartial(expectedHash)).toBeNull();
  });

  it("test_3way_detector_ws_poll_focus_visibility_and_sse_fallback", async () => {
    vi.useFakeTimers({
      toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"],
    });
    vi.setSystemTime(new Date("2026-12-11T19:30:00Z"));

    const store = await createPersistentStore({
      isSecureContext: false,
      dbName: `kartpilot-test-3way-${Date.now()}-${Math.random()}`,
    });

    const v1Bytes = utf8ToBytes("export const v = 1;");
    const v2Bytes = utf8ToBytes("export const v = 2;");
    const v1Manifest = makeWebManifest("1.0.0", 1, [
      {
        path: "assets/index.web-test.js",
        bytes: v1Bytes,
        mimeType: "application/javascript",
      },
    ]);
    const v2Manifest = makeWebManifest("1.0.1", 2, [
      {
        path: "assets/index.web-test.js",
        bytes: v2Bytes,
        mimeType: "application/javascript",
      },
    ]);

    await store.writeBlob(v1Manifest.platforms.web!.files[0].sha256, v1Bytes);
    await store.setActiveManifest(v1Manifest);

    let currentServerManifest = v1Manifest;
    const manifestRequests: Array<{ url: string; init?: RequestInit }> = [];

    const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      if (url.pathname === "/updates/manifest.json") {
        manifestRequests.push({ url: String(input), init });
        return new Response(JSON.stringify(currentServerManifest), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (url.pathname === v2Manifest.platforms.web!.files[0].url) {
        return new Response(v2Bytes, {
          status: 200,
          headers: { "Content-Length": String(v2Bytes.byteLength) },
        });
      }
      return new Response("Not Found", { status: 404 });
    });

    const sockets: MockWebSocket[] = [];
    const sseSources: MockWebSocket[] = [];
    const overlayRoot = document.createElement("div");
    const appRoot = document.createElement("div");
    document.body.append(overlayRoot, appRoot);
    const overlay = new PatcherOverlayController(overlayRoot);
    const onHotSwap = vi.fn();

    const engine = new WebPatcherEngine({
      serverUrl: "http://192.168.1.44:8420",
      authToken: "secret-3way",
      store,
      overlay,
      appContainer: appRoot,
      pollIntervalMs: 5000,
      completionHoldMs: 0,
      fetchImpl,
      webSocketFactory: (url) => {
        const ws = new MockWebSocket(url);
        sockets.push(ws);
        return ws;
      },
      eventSourceFactory: (url) => {
        const es = new MockWebSocket(url);
        sseSources.push(es);
        return es;
      },
      onHotSwap,
    });

    await engine.bootAndStart();
    expect(onHotSwap).toHaveBeenCalledTimes(1); // Booted cached v1.0.0 offline-first
    const bootCount = manifestRequests.length;
    expect(sockets).toHaveLength(1);
    expect(sockets[0].url).toBe(
      "ws://192.168.1.44:8420/updates/ws?token=secret-3way",
    );

    // 5000ms poll fires automatically with no-store
    await vi.advanceTimersByTimeAsync(5000);
    expect(manifestRequests.length).toBe(bootCount + 1);
    const lastPoll = manifestRequests[manifestRequests.length - 1];
    expect(lastPoll.init?.cache).toBe("no-store");
    expect(
      getHeaderCaseInsensitive(lastPoll.init?.headers, "Cache-Control"),
    ).toContain("no-store");
    expect(
      getHeaderCaseInsensitive(lastPoll.init?.headers, "X-Auth-Token"),
    ).toBe("secret-3way");

    // Simulate WS dropping twice -> exponential backoff + SSE fallback opens
    sockets[0].emit("close", {});
    await vi.advanceTimersByTimeAsync(1000);
    expect(sockets).toHaveLength(2);
    sockets[1].emit("close", {});
    expect(sseSources).toHaveLength(1);
    expect(sseSources[0].url).toBe(
      "http://192.168.1.44:8420/updates/events?token=secret-3way",
    );

    // Simultaneous SSE UPDATE_AVAILABLE + visibilitychange + window.focus deduplicated
    currentServerManifest = v2Manifest;
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      get: () => "visible",
    });
    sseSources[0].emit("message", {
      data: JSON.stringify({ type: "UPDATE_AVAILABLE", version: "1.0.1" }),
    });
    document.dispatchEvent(new Event("visibilitychange"));
    window.dispatchEvent(new Event("focus"));

    for (let i = 0; i < 40; i += 1) {
      if (onHotSwap.mock.calls.length >= 2) {
        break;
      }
      await new Promise<void>((resolve) => setImmediate(resolve));
    }

    expect(onHotSwap).toHaveBeenCalledTimes(2);
    expect(onHotSwap.mock.calls[1][0].version).toBe("1.0.1");

    engine.stop();
  });

  it("test_opfs_used_in_secure_context_and_falls_back_to_indexeddb_on_error", async () => {
    class MemoryFileHandle {
      private data = new Uint8Array(0);
      async getFile() {
        const snapshot = new Uint8Array(this.data);
        return {
          size: snapshot.byteLength,
          arrayBuffer: async () => snapshot.buffer,
          text: async () => new TextDecoder().decode(snapshot),
        };
      }
      async createWritable(opts?: { keepExistingData?: boolean }) {
        if (!opts?.keepExistingData) {
          this.data = new Uint8Array(0);
        }
        const self = this;
        return {
          async write(
            chunk:
              | ArrayBuffer
              | string
              | { type: string; position: number; data: ArrayBuffer },
          ) {
            if (typeof chunk === "string") {
              self.data = utf8ToBytes(chunk);
              return;
            }
            if (chunk instanceof ArrayBuffer) {
              self.data = new Uint8Array(chunk);
              return;
            }
            const incoming = new Uint8Array(chunk.data);
            const nextLen = Math.max(
              self.data.byteLength,
              chunk.position + incoming.byteLength,
            );
            const merged = new Uint8Array(nextLen);
            merged.set(self.data, 0);
            merged.set(incoming, chunk.position);
            self.data = merged;
          },
          async close() {},
        };
      }
    }

    class MemoryDirHandle {
      private dirs = new Map<string, MemoryDirHandle>();
      private files = new Map<string, MemoryFileHandle>();
      async getDirectoryHandle(name: string, opts?: { create?: boolean }) {
        let dir = this.dirs.get(name);
        if (!dir) {
          if (!opts?.create) {
            throw new DOMException("Missing dir", "NotFoundError");
          }
          dir = new MemoryDirHandle();
          this.dirs.set(name, dir);
        }
        return dir as unknown as FileSystemDirectoryHandle;
      }
      async getFileHandle(name: string, opts?: { create?: boolean }) {
        let fh = this.files.get(name);
        if (!fh) {
          if (!opts?.create) {
            throw new DOMException("Missing file", "NotFoundError");
          }
          fh = new MemoryFileHandle();
          this.files.set(name, fh);
        }
        return fh as unknown as FileSystemFileHandle;
      }
      async removeEntry(name: string) {
        if (!this.files.delete(name) && !this.dirs.delete(name)) {
          throw new DOMException("Missing entry", "NotFoundError");
        }
      }
    }

    const opfsRoot = new MemoryDirHandle() as unknown as FileSystemDirectoryHandle;
    const opfsStore = await createPersistentStore({
      isSecureContext: true,
      getDirectory: async () => opfsRoot,
    });
    expect(opfsStore.backend).toBe("opfs");

    const sample = utf8ToBytes("opfs-blob-data");
    const sampleHash = sha256Node(sample);
    await opfsStore.appendPartial(sampleHash, sample.slice(0, 4));
    await opfsStore.appendPartial(sampleHash, sample.slice(4));
    expect(await opfsStore.readPartial(sampleHash)).toEqual(sample);
    await opfsStore.writeBlob(sampleHash, sample);
    await opfsStore.deletePartial(sampleHash);
    expect(await opfsStore.hasBlob(sampleHash)).toBe(true);
    expect(await opfsStore.readBlob(sampleHash)).toEqual(sample);

    // If OPFS throws even when isSecureContext is true, fall back cleanly to IndexedDB
    const fallbackStore = await createPersistentStore({
      isSecureContext: true,
      getDirectory: async () => {
        throw new Error("Private browsing OPFS blocked");
      },
      dbName: `kartpilot-test-opfs-fallback-${Date.now()}-${Math.random()}`,
    });
    expect(fallbackStore.backend).toBe("indexeddb");
  });

  it("test_setup_save_with_invalid_401_token_keeps_setup_form_visible_with_error", async () => {
    const store = await createPersistentStore({
      isSecureContext: false,
      dbName: `kartpilot-test-401-setup-${Date.now()}-${Math.random()}`,
    });

    const jsBytes = utf8ToBytes("export const ok = true;");
    const manifest = makeWebManifest("1.0.5", 6, [
      {
        path: "assets/index.web-test.js",
        bytes: jsBytes,
        mimeType: "application/javascript",
      },
    ]);

    const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      const token = getHeaderCaseInsensitive(init?.headers, "X-Auth-Token");
      if (url.pathname === "/updates/manifest.json") {
        if (token !== "valid-secret") {
          return new Response(JSON.stringify({ detail: "Unauthorized" }), {
            status: 401,
            headers: { "Content-Type": "application/json" },
          });
        }
        return new Response(JSON.stringify(manifest), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (url.pathname === manifest.platforms.web!.files[0].url) {
        return new Response(jsBytes, {
          status: 200,
          headers: { "Content-Length": String(jsBytes.byteLength) },
        });
      }
      return new Response("Not Found", { status: 404 });
    });

    const overlayRoot = document.createElement("div");
    const appRoot = document.createElement("div");
    document.body.append(overlayRoot, appRoot);
    const overlay = new PatcherOverlayController(overlayRoot);
    const onHotSwap = vi.fn();

    const engine = new WebPatcherEngine({
      serverUrl: "http://192.168.1.44:8420",
      authToken: "",
      store,
      overlay,
      appContainer: appRoot,
      completionHoldMs: 0,
      fadeOutDurationMs: 0,
      fetchImpl,
      webSocketFactory: (url) => new MockWebSocket(url),
      onHotSwap,
    });

    await engine.bootAndStart();
    expect(overlay.isVisible()).toBe(true);
    expect(overlay.isSetupOpen()).toBe(true);

    const urlInput = overlayRoot.querySelector('input[type="url"]') as HTMLInputElement;
    const tokenInput = overlayRoot.querySelector('input[type="password"]') as HTMLInputElement;
    const saveBtn = Array.from(overlayRoot.querySelectorAll("button")).find(
      (btn) => btn.textContent === "Kaydet ve Bağlan",
    ) as HTMLButtonElement;

    urlInput.value = "http://192.168.1.44:8420";
    tokenInput.value = "wrong-token";
    saveBtn.click();

    await vi.waitFor(() => {
      expect(overlayRoot.textContent).toContain("HTTP 401");
    });

    // Setup section must stay open and usable (not trapped on a blank card)
    const setupSection = overlayRoot.querySelector(".kp-setup-section") as HTMLDivElement;
    expect(overlay.isVisible()).toBe(true);
    expect(overlay.isSetupOpen()).toBe(true);
    expect(setupSection.classList.contains("kp-is-visible")).toBe(true);
    expect(urlInput.value).toBe("http://192.168.1.44:8420");
    expect(tokenInput.value).toBe("wrong-token");
    expect(saveBtn.disabled).toBe(false);
    expect(onHotSwap).not.toHaveBeenCalled();

    // Correcting the token and re-saving must succeed and hot-swap cleanly
    tokenInput.value = "valid-secret";
    saveBtn.click();

    await vi.waitFor(() => {
      expect(onHotSwap).toHaveBeenCalledTimes(1);
    });
    expect(overlay.isSetupOpen()).toBe(false);
    expect(setupSection.classList.contains("kp-is-visible")).toBe(false);

    engine.stop();
  });

  it("test_first_boot_404_transitions_from_checking_to_error_with_actions", async () => {
    const store = await createPersistentStore({
      isSecureContext: false,
      dbName: `kartpilot-test-404-boot-${Date.now()}-${Math.random()}`,
    });

    const fetchImpl = vi.fn(async () => {
      return new Response(JSON.stringify({ detail: "No release published yet" }), {
        status: 404,
        headers: { "Content-Type": "application/json" },
      });
    });

    const overlayRoot = document.createElement("div");
    const appRoot = document.createElement("div");
    document.body.append(overlayRoot, appRoot);
    const overlay = new PatcherOverlayController(overlayRoot);

    const engine = new WebPatcherEngine({
      serverUrl: "http://192.168.1.44:8420",
      authToken: "valid-secret",
      store,
      overlay,
      appContainer: appRoot,
      fetchImpl,
      webSocketFactory: (url) => new MockWebSocket(url),
    });

    await engine.bootAndStart();

    expect(overlay.isVisible()).toBe(true);
    expect(overlayRoot.textContent).toContain("Henüz yayınlanmış web paketi yok");
    const errorBox = overlayRoot.querySelector(".kp-error-box") as HTMLDivElement;
    expect(errorBox.classList.contains("kp-is-visible")).toBe(true);
    expect(errorBox.textContent).toContain("Tekrar Dene");
    expect(errorBox.textContent).toContain("Pi 4 Ayarları");
    expect(errorBox.textContent).toContain("Kapat");

    engine.stop();
  });

  it("test_error_settings_button_preserves_configured_lan_url_and_token", async () => {
    const store = await createPersistentStore({
      isSecureContext: false,
      dbName: `kartpilot-test-err-settings-${Date.now()}-${Math.random()}`,
    });

    const fetchImpl = vi.fn(async () => {
      throw new TypeError("Failed to fetch");
    });

    const overlayRoot = document.createElement("div");
    const appRoot = document.createElement("div");
    document.body.append(overlayRoot, appRoot);
    const overlay = new PatcherOverlayController(overlayRoot);

    const engine = new WebPatcherEngine({
      serverUrl: "http://192.168.1.44:8420",
      authToken: "bootstrapped-lan-token",
      store,
      overlay,
      appContainer: appRoot,
      fetchImpl,
      webSocketFactory: (url) => new MockWebSocket(url),
    });

    await engine.bootAndStart();

    const errorBox = overlayRoot.querySelector(".kp-error-box") as HTMLDivElement;
    expect(errorBox.classList.contains("kp-is-visible")).toBe(true);

    const settingsBtn = Array.from(errorBox.querySelectorAll("button")).find(
      (btn) => btn.textContent === "Pi 4 Ayarları",
    ) as HTMLButtonElement;
    settingsBtn.click();

    expect(overlay.isSetupOpen()).toBe(true);
    const urlInput = overlayRoot.querySelector('input[type="url"]') as HTMLInputElement;
    const tokenInput = overlayRoot.querySelector('input[type="password"]') as HTMLInputElement;
    expect(urlInput.value).toBe("http://192.168.1.44:8420");
    expect(tokenInput.value).toBe("bootstrapped-lan-token");

    engine.stop();
  });

  it("test_throwing_execute_hotswap_preserves_prior_active_manifest_and_clears_failed_boot", async () => {
    const store = await createPersistentStore({
      isSecureContext: false,
      dbName: `kartpilot-test-hotswap-rollback-${Date.now()}-${Math.random()}`,
    });

    const v1Bytes = utf8ToBytes("export const v = 1;");
    const v2Bytes = utf8ToBytes("throw new Error('broken v2 bundle');");
    const v1Manifest = makeWebManifest("1.0.0", 1, [
      {
        path: "assets/index.web-test.js",
        bytes: v1Bytes,
        mimeType: "application/javascript",
      },
    ]);
    const v2Manifest = makeWebManifest("1.0.1", 2, [
      {
        path: "assets/index.web-test.js",
        bytes: v2Bytes,
        mimeType: "application/javascript",
      },
    ]);

    await store.writeBlob(v1Manifest.platforms.web!.files[0].sha256, v1Bytes);
    await store.setActiveManifest(v1Manifest);

    const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input));
      if (url.pathname === "/updates/manifest.json") {
        return new Response(JSON.stringify(v1Manifest), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (url.pathname === v2Manifest.platforms.web!.files[0].url) {
        return new Response(v2Bytes, {
          status: 200,
          headers: { "Content-Length": String(v2Bytes.byteLength) },
        });
      }
      if (url.pathname === v1Manifest.platforms.web!.files[0].url) {
        return new Response(v1Bytes, {
          status: 200,
          headers: { "Content-Length": String(v1Bytes.byteLength) },
        });
      }
      return new Response("Not Found", { status: 404 });
    });

    const overlayRoot = document.createElement("div");
    const appRoot = document.createElement("div");
    document.body.append(overlayRoot, appRoot);
    const overlay = new PatcherOverlayController(overlayRoot);

    // 1) Cached boot mount fails once -> activeManifest must stay null so checkNow('boot') recovers
    let bootCalls = 0;
    const onHotSwapBoot = vi.fn(async (manifest: UpdateManifest) => {
      bootCalls += 1;
      if (bootCalls === 1) {
        throw new Error("Cached boot mount crashed");
      }
      if (manifest.version === "1.0.1") {
        throw new Error("Broken v2 mount");
      }
    });

    const engine = new WebPatcherEngine({
      serverUrl: "http://192.168.1.44:8420",
      authToken: "secret-token",
      store,
      overlay,
      appContainer: appRoot,
      completionHoldMs: 0,
      fadeOutDurationMs: 0,
      fetchImpl,
      webSocketFactory: (url) => new MockWebSocket(url),
      onHotSwap: onHotSwapBoot,
    });

    await engine.bootAndStart();
    // First boot cached mount threw, so checkNow('boot') was NOT skipped and re-mounted v1Manifest cleanly
    expect(onHotSwapBoot).toHaveBeenCalledTimes(2);
    expect(engine.getActiveManifest()).toEqual(v1Manifest);
    expect(await store.getActiveManifest()).toEqual(v1Manifest);

    // 2) Applying v2Manifest whose executeHotSwap throws must preserve prior v1Manifest in store and memory
    await expect(engine.applyManifest(v2Manifest)).rejects.toThrow("Broken v2 mount");
    expect(engine.getActiveManifest()).toEqual(v1Manifest);
    expect(await store.getActiveManifest()).toEqual(v1Manifest);
    expect(overlayRoot.textContent).toContain("Broken v2 mount");

    engine.stop();
  });
});
