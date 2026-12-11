import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { describe, expect, it } from "vitest";

const APP_ROOT = path.resolve(__dirname, "..", "..", "..");
const REPO_ROOT = path.resolve(APP_ROOT, "..");
const require = createRequire(import.meta.url);

function readUtf8(absPath: string): string {
  return fs.readFileSync(absPath, "utf8");
}

function assertBalancedBraces(source: string, label: string): void {
  let curly = 0;
  let paren = 0;
  let inString = false;
  let inLineComment = false;
  let inBlockComment = false;
  for (let i = 0; i < source.length; i += 1) {
    const ch = source[i];
    const next = source[i + 1] ?? "";
    if (inLineComment) {
      if (ch === "\n") inLineComment = false;
      continue;
    }
    if (inBlockComment) {
      if (ch === "*" && next === "/") {
        inBlockComment = false;
        i += 1;
      }
      continue;
    }
    if (inString) {
      if (ch === "\\") {
        i += 1;
        continue;
      }
      if (ch === '"') inString = false;
      continue;
    }
    if (ch === "/" && next === "/") {
      inLineComment = true;
      i += 1;
      continue;
    }
    if (ch === "/" && next === "*") {
      inBlockComment = true;
      i += 1;
      continue;
    }
    if (ch === '"') {
      inString = true;
      continue;
    }
    if (ch === "{") curly += 1;
    if (ch === "}") curly -= 1;
    if (ch === "(") paren += 1;
    if (ch === ")") paren -= 1;
    expect(curly, `${label} negative brace balance at index ${i}`).toBeGreaterThanOrEqual(0);
    expect(paren, `${label} negative paren balance at index ${i}`).toBeGreaterThanOrEqual(0);
  }
  expect(curly, `${label} unclosed curly brace`).toBe(0);
  expect(paren, `${label} unclosed parenthesis`).toBe(0);
}

describe("Task 6 Native iOS Shell Contracts", () => {
  it("test_app_config_is_strictly_ios_only", async () => {
    const mod = await import("../../../app.config");
    const rawExport = mod.default;
    const config =
      typeof rawExport === "function"
        ? rawExport({
            projectRoot: APP_ROOT,
            staticConfigPath: null,
            packageJsonPath: path.join(APP_ROOT, "package.json"),
            config: { name: "KartPilot", slug: "kartpilot" },
          })
        : rawExport;

    expect(config.name).toBe("KartPilot");
    expect(config.slug).toBe("kartpilot");
    expect(config.platforms).toEqual(["ios"]);
    expect("android" in config).toBe(false);
    expect(JSON.stringify(config).toLowerCase()).not.toContain("android");
    expect(JSON.stringify(config).toLowerCase()).not.toContain(".apk");

    expect(config.ios?.bundleIdentifier).toBe("com.kartpilot.personal");
    expect(config.ios?.supportsTablet).toBe(false);
    expect(config.ios?.infoPlist?.NSAllowsLocalNetworking).toBe(true);
    expect(config.ios?.infoPlist?.NSAppTransportSecurity).toEqual({
      NSAllowsLocalNetworking: true,
      NSAllowsArbitraryLoads: false,
    });

    const localNetDesc = String(config.ios?.infoPlist?.NSLocalNetworkUsageDescription ?? "");
    const photoDesc = String(config.ios?.infoPlist?.NSPhotoLibraryUsageDescription ?? "");
    const cameraDesc = String(config.ios?.infoPlist?.NSCameraUsageDescription ?? "");
    const faceIdDesc = String(config.ios?.infoPlist?.NSFaceIDUsageDescription ?? "");
    expect(localNetDesc.length).toBeGreaterThan(15);
    expect(photoDesc.length).toBeGreaterThan(15);
    expect(cameraDesc.length).toBeGreaterThan(15);
    expect(faceIdDesc.length).toBeGreaterThan(15);
    expect(localNetDesc).toMatch(/Raspberry Pi|ev ağ|sunucu/i);
    expect(photoDesc).toMatch(/ekran görüntü|fotoğraf|galeri/i);
    expect(faceIdDesc).toMatch(/Face ID/i);

    expect(config.plugins).toContain("./plugins/withSelfHostedPatcher");
  });

  it("test_config_plugin_patches_appdelegate_bundle_url", () => {
    const pluginPath = path.join(APP_ROOT, "plugins", "withSelfHostedPatcher.js");
    const plugin = require(pluginPath);

    expect(typeof plugin).toBe("function");
    expect(typeof plugin.patchSwiftAppDelegate).toBe("function");
    expect(typeof plugin.patchObjcAppDelegate).toBe("function");
    expect(typeof plugin.applyDefaultServerUrlInfoPlist).toBe("function");
    expect(plugin.DEFAULT_SERVER_URL).toBe("http://raspberrypi.local:8420");

    const sampleSwiftAppDelegate = `import Expo
import React
import ReactAppDependencyProvider

@UIApplicationMain
public class AppDelegate: ExpoAppDelegate {
  public override func application(
    _ application: UIApplication,
    didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]? = nil
  ) -> Bool {
    return super.application(application, didFinishLaunchingWithOptions: launchOptions)
  }

  public override func bundleURL() -> URL? {
#if DEBUG
    return RCTBundleURLProvider.sharedSettings().jsBundleURL(forBundleRoot: ".expo/.virtual-metro-entry")
#else
    return Bundle.main.url(forResource: "main", withExtension: "jsbundle")
#endif
  }
}
`;

    const patchedOnce = plugin.patchSwiftAppDelegate(sampleSwiftAppDelegate);
    expect(patchedOnce).toContain("import SelfHostedPatcher");
    expect(patchedOnce).toContain("SelfHostedPatcherStorage.resolveActiveBundleURL()");
    expect(patchedOnce).toContain("SelfHostedPatcherStorage.registerDidBecomeActiveObserver()");
    expect(patchedOnce).toContain('Bundle.main.url(forResource: "main", withExtension: "jsbundle")');

    // Idempotency guarantee
    const patchedTwice = plugin.patchSwiftAppDelegate(patchedOnce);
    expect(patchedTwice).toBe(patchedOnce);
    expect(patchedTwice.match(/import SelfHostedPatcher/g)?.length).toBe(1);
    expect(patchedTwice.match(/SelfHostedPatcherStorage\.resolveActiveBundleURL\(\)/g)?.length).toBe(1);

    const sampleObjcAppDelegate = `#import "AppDelegate.h"
#import <React/RCTBundleURLProvider.h>

@implementation AppDelegate

- (BOOL)application:(UIApplication *)application didFinishLaunchingWithOptions:(NSDictionary *)launchOptions
{
  return [super application:application didFinishLaunchingWithOptions:launchOptions];
}

- (NSURL *)sourceURLForBridge:(RCTBridge *)bridge
{
  return [self bundleURL];
}

- (NSURL *)bundleURL
{
#if DEBUG
  return [[RCTBundleURLProvider sharedSettings] jsBundleURLForBundleRoot:@".expo/.virtual-metro-entry"];
#else
  return [[NSBundle mainBundle] URLForResource:@"main" withExtension:@"jsbundle"];
#endif
}

@end
`;

    const objcOnce = plugin.patchObjcAppDelegate(sampleObjcAppDelegate);
    expect(objcOnce).toContain("SelfHostedPatcher-Swift.h");
    expect(objcOnce).toContain("[SelfHostedPatcherStorage resolveActiveBundleURL]");
    expect(objcOnce).toContain("[SelfHostedPatcherStorage registerDidBecomeActiveObserver]");
    expect(plugin.patchObjcAppDelegate(objcOnce)).toBe(objcOnce);

    const plist = plugin.applyDefaultServerUrlInfoPlist({}, "http://192.168.1.44:8420");
    expect(plist.KartPilotDefaultServerURL).toBe("http://192.168.1.44:8420");
    expect(plist.NSAllowsLocalNetworking).toBe(true);
  });

  it("test_ios_patcher_watchdog_and_backup_exclusion_contracts", () => {
    const modelsPath = path.join(APP_ROOT, "modules", "self-hosted-patcher", "ios", "PatcherModels.swift");
    const overlayPath = path.join(APP_ROOT, "modules", "self-hosted-patcher", "ios", "PatcherOverlayView.swift");
    const patcherPath = path.join(APP_ROOT, "modules", "self-hosted-patcher", "ios", "SelfHostedPatcherModule.swift");
    const visionPath = path.join(APP_ROOT, "modules", "apple-vision-ocr", "ios", "AppleVisionOCRModule.swift");

    const patcherConfigPath = path.join(APP_ROOT, "modules", "self-hosted-patcher", "expo-module.config.json");
    const patcherPodspecPath = path.join(APP_ROOT, "modules", "self-hosted-patcher", "SelfHostedPatcher.podspec");
    const visionConfigPath = path.join(APP_ROOT, "modules", "apple-vision-ocr", "expo-module.config.json");
    const visionPodspecPath = path.join(APP_ROOT, "modules", "apple-vision-ocr", "AppleVisionOCR.podspec");
    const workflowPath = path.join(REPO_ROOT, ".github", "workflows", "build-ios-ipa.yml");

    const modelsSrc = readUtf8(modelsPath);
    const overlaySrc = readUtf8(overlayPath);
    const patcherSrc = readUtf8(patcherPath);
    const visionSrc = readUtf8(visionPath);

    for (const [label, src] of [
      ["PatcherModels.swift", modelsSrc],
      ["PatcherOverlayView.swift", overlaySrc],
      ["SelfHostedPatcherModule.swift", patcherSrc],
      ["AppleVisionOCRModule.swift", visionSrc],
    ] as const) {
      assertBalancedBraces(src, label);
      expect(src).not.toMatch(/\b(TODO|FIXME)\b/);
    }

    // Persistent ApplicationSupport/LiveBundle storage & iCloud backup exclusion
    expect(patcherSrc).toContain("applicationSupportDirectory");
    expect(patcherSrc).toContain("LiveBundle");
    expect(patcherSrc).toContain("isExcludedFromBackup = true");

    // HTTP Range resume & CryptoKit SHA-256 verification
    expect(patcherSrc).toContain('"Range"');
    expect(patcherSrc).toContain("bytes=");
    expect(patcherSrc).toContain("206");
    expect(patcherSrc).toContain("200");
    expect(patcherSrc).toContain("CryptoKit");
    expect(patcherSrc).toContain("SHA256");

    // 2-strike 5s Boot Watchdog rollback
    expect(patcherSrc).toContain("markBundleHealthy");
    expect(patcherSrc).toContain("previousVersion");
    expect(patcherSrc).toContain("rolledBackFrom");
    expect(patcherSrc).toContain("attempts >= 2");
    expect(patcherSrc).toContain("DispatchWorkItem");
    expect(patcherSrc).toContain("5.0");

    // Strictly forbids Android / .apk in manifest & files
    expect(modelsSrc).toContain('"android"');
    expect(modelsSrc).toContain('".apk"');

    // Editable Pi 4 URL & token via UserDefaults + didBecomeActiveNotification + live reload
    expect(patcherSrc).toContain("UserDefaults");
    expect(patcherSrc).toContain("didBecomeActiveNotification");
    expect(patcherSrc).toContain("RCTTriggerReloadCommandListeners");
    expect(patcherSrc).toContain("SelfHostedHotUpdate");

    // Native module exposed API & PatcherProgressSnapshot alignment with domain/types.ts
    for (const token of [
      'Name("SelfHostedPatcher")',
      'Events("onPatcherProgress")',
      'Function("getServerConfig")',
      'Function("setServerConfig")',
      'AsyncFunction("checkAndApplyUpdate")',
      'Function("markBundleHealthy")',
      'AsyncFunction("rollbackToPrevious")',
      'Function("openServerConfigOverlay")',
    ]) {
      expect(patcherSrc).toContain(token);
    }

    for (const field of [
      '"phase"',
      '"version"',
      '"buildNumber"',
      '"currentFile"',
      '"filesCompleted"',
      '"totalFiles"',
      '"downloadedBytes"',
      '"totalBytes"',
      '"percent"',
      '"speedBytesPerSec"',
      '"statusText"',
      '"errorMessage"',
    ]) {
      expect(modelsSrc).toContain(field);
    }

    // SwiftUI Glassmorphism Overlay contracts + iOS 15.1 availability regressions
    expect(overlaySrc).toContain(".ultraThinMaterial");
    expect(overlaySrc).toContain("✨ Güncelleme Tamamlandı!");
    expect(overlaySrc).toContain("MB/s");
    expect(overlaySrc).toContain("MB");
    expect(overlaySrc).toContain("gearshape");
    expect(overlaySrc).toContain("2_000_000_000");
    expect(overlaySrc).toContain(".fill(accentGradient)");
    expect(overlaySrc).not.toContain("accentGradient.opacity(");
    expect(overlaySrc).not.toContain(".autocorrectionDisabled(");

    // Fix Round 1 regressions: 416 isolated retry, anti-loop rollback hash, and manifest.version path safety
    expect(patcherSrc).toContain("RangeTransferAttempt");
    expect(patcherSrc).toContain("session === self.session");
    expect(patcherSrc).toContain("callingSession === self.session");
    expect(patcherSrc).toMatch(/lock\.unlock\(\)\s*(?:\r?\n\s*)?if let openError[\s\S]*completionHandler\(\.allow\)/);
    expect(modelsSrc).toContain("rolledBackReleaseHash");
    expect(patcherSrc).toContain("rolledBackReleaseHash");
    expect(patcherSrc).toContain("isKnownBrokenRollback");
    expect(modelsSrc).toContain("validateVersion");
    expect(patcherSrc).toContain("UpdateManifest.validateVersion(");

    // Final Review Fix Wave regressions: JSI Void return, finite crop bounds, isolated release directories, and CocoaPods git source
    expect(patcherSrc).toMatch(
      /Function\("openServerConfigOverlay"\)\s*\{\s*\(\)\s*->\s*Void\s+in[\s\S]*?_ = Task\s*\{/,
    );
    expect(patcherSrc).toContain(
      String.raw`"\(safeVersion)-b\(buildNumber)-\(releaseHash.prefix(8))"`,
    );
    expect(patcherSrc).toContain("previousState.releaseHash != manifest.releaseHash");
    expect(patcherSrc).toContain("nonisolated private static func computePercentStatic");
    expect(visionSrc).toContain("x.isFinite && y.isFinite && w.isFinite && h.isFinite");

    // Apple Vision OCR contracts
    expect(visionSrc).toContain('Name("AppleVisionOCR")');
    expect(visionSrc).toContain("VNRecognizeTextRequest");
    expect(visionSrc).toContain(".accurate");
    expect(visionSrc).toContain('"tr-TR"');
    expect(visionSrc).toContain("usesLanguageCorrection = false");
    expect(visionSrc).toContain("1.0 - Double(box.maxY)");
    expect(visionSrc).toContain("cropRegion");
    expect(visionSrc).toContain("data:image/png;base64,");
    expect(visionSrc).toContain('"source_image_index"');

    // Expo module configs & podspecs strictly iOS/Apple only
    const patcherConfig = JSON.parse(readUtf8(patcherConfigPath));
    const visionConfig = JSON.parse(readUtf8(visionConfigPath));
    expect(patcherConfig.platforms).toEqual(["apple"]);
    expect(visionConfig.platforms).toEqual(["apple"]);
    expect(patcherConfig.apple?.podspecPath).toBe("SelfHostedPatcher.podspec");
    expect(visionConfig.apple?.podspecPath).toBe("AppleVisionOCR.podspec");
    expect(JSON.stringify(patcherConfig).toLowerCase()).not.toContain("android");
    expect(JSON.stringify(visionConfig).toLowerCase()).not.toContain("android");

    const patcherPodspec = readUtf8(patcherPodspecPath);
    const visionPodspec = readUtf8(visionPodspecPath);
    expect(patcherPodspec).toContain("s.platform = :ios");
    expect(visionPodspec).toContain("s.platform = :ios");
    expect(patcherPodspec).toMatch(/s\.source\s*=\s*\{\s*:git\s*=>\s*''\s*\}/);
    expect(visionPodspec).toMatch(/s\.source\s*=\s*\{\s*:git\s*=>\s*''\s*\}/);
    expect(patcherPodspec).not.toContain(":path =>");
    expect(visionPodspec).not.toContain(":path =>");
    expect(patcherPodspec.toLowerCase()).not.toContain("android");
    expect(visionPodspec.toLowerCase()).not.toContain("android");

    // GitHub Actions Unsigned .ipa Workflow contracts
    const workflowSrc = readUtf8(workflowPath);
    expect(workflowSrc).toContain("workflow_dispatch");
    expect(workflowSrc).toContain("default_server_url");
    expect(workflowSrc).toMatch(/macos-(15-intel|latest|15|14)/);
    expect(workflowSrc).toContain("24");
    expect(workflowSrc).toContain("npm --prefix app install");
    expect(workflowSrc).toContain("expo prebuild --platform ios");
    expect(workflowSrc).toContain("pod install");
    expect(workflowSrc).toContain("CODE_SIGNING_ALLOWED=NO");
    expect(workflowSrc).toContain("CODE_SIGNING_REQUIRED=NO");
    expect(workflowSrc).toContain('CODE_SIGN_IDENTITY=""');
    expect(workflowSrc).toContain("Payload/KartPilot.app");
    expect(workflowSrc).toContain("KartPilot-Shell-unsigned.ipa");
    expect(workflowSrc).toContain("actions/upload-artifact@v4");
    expect(workflowSrc.toLowerCase()).not.toContain("android");
    expect(workflowSrc.toLowerCase()).not.toContain(".apk");
  });
});
