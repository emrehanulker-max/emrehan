"use strict";

const { withAppDelegate, withInfoPlist } = require("@expo/config-plugins");

const DEFAULT_SERVER_URL = "http://raspberrypi.local:8420";
const SWIFT_IMPORT = "import SelfHostedPatcher";
const SWIFT_BUNDLE_MARKER = "SelfHostedPatcherStorage.resolveActiveBundleURL()";
const SWIFT_OBSERVER_CALL =
  "SelfHostedPatcherStorage.registerDidBecomeActiveObserver()";

const OBJC_IMPORT_BLOCK = [
  "#if __has_include(<SelfHostedPatcher/SelfHostedPatcher-Swift.h>)",
  "#import <SelfHostedPatcher/SelfHostedPatcher-Swift.h>",
  '#elif __has_include("SelfHostedPatcher-Swift.h")',
  '#import "SelfHostedPatcher-Swift.h"',
  "#endif",
].join("\n");
const OBJC_BUNDLE_MARKER = "[SelfHostedPatcherStorage resolveActiveBundleURL]";
const OBJC_OBSERVER_CALL =
  "[SelfHostedPatcherStorage registerDidBecomeActiveObserver];";

function resolveDefaultServerUrl(overrideUrl) {
  const candidate =
    typeof overrideUrl === "string" && overrideUrl.trim().length > 0
      ? overrideUrl.trim()
      : process.env.KARTPILOT_DEFAULT_SERVER_URL;
  if (typeof candidate === "string" && candidate.trim().length > 0) {
    return candidate.trim().replace(/\/+$/, "");
  }
  return DEFAULT_SERVER_URL;
}

function applyDefaultServerUrlInfoPlist(infoPlist, overrideUrl) {
  const next = { ...(infoPlist || {}) };
  const resolvedUrl = resolveDefaultServerUrl(overrideUrl);
  next.KartPilotDefaultServerURL = resolvedUrl;
  next.NSAllowsLocalNetworking = true;
  const ats =
    next.NSAppTransportSecurity &&
    typeof next.NSAppTransportSecurity === "object"
      ? { ...next.NSAppTransportSecurity }
      : {};
  ats.NSAllowsLocalNetworking = true;
  if (typeof ats.NSAllowsArbitraryLoads !== "boolean") {
    ats.NSAllowsArbitraryLoads = false;
  }
  next.NSAppTransportSecurity = ats;
  return next;
}

function patchSwiftAppDelegate(contents) {
  let updated = contents;

  if (!updated.includes(SWIFT_IMPORT)) {
    if (/^import\s+Expo\b/m.test(updated)) {
      updated = updated.replace(
        /^import\s+Expo\b.*$/m,
        (match) => `${match}\n${SWIFT_IMPORT}`,
      );
    } else if (/^import\s+\w+/m.test(updated)) {
      updated = updated.replace(
        /^import\s+\w+.*$/m,
        (match) => `${match}\n${SWIFT_IMPORT}`,
      );
    } else {
      updated = `${SWIFT_IMPORT}\n${updated}`;
    }
  }

  if (!updated.includes(SWIFT_OBSERVER_CALL)) {
    const launchSignatureRegex =
      /(didFinishLaunchingWithOptions[\s\S]*?->\s*Bool\s*\{)/m;
    if (launchSignatureRegex.test(updated)) {
      updated = updated.replace(
        launchSignatureRegex,
        `$1\n    ${SWIFT_OBSERVER_CALL}`,
      );
    }
  }

  if (!updated.includes(SWIFT_BUNDLE_MARKER)) {
    const swiftBundleLineRegex =
      /^([ \t]*)(return\s+)?Bundle\.main\.url\(\s*forResource:\s*"main"\s*,\s*withExtension:\s*"jsbundle"\s*\)/m;
    if (!swiftBundleLineRegex.test(updated)) {
      throw new Error(
        "withSelfHostedPatcher: unable to locate embedded main.jsbundle return inside Swift AppDelegate.bundleURL()",
      );
    }
    updated = updated.replace(swiftBundleLineRegex, (_full, indent) => {
      return [
        `${indent}if let liveBundleURL = ${SWIFT_BUNDLE_MARKER} {`,
        `${indent}  return liveBundleURL`,
        `${indent}}`,
        `${indent}return Bundle.main.url(forResource: "main", withExtension: "jsbundle")`,
      ].join("\n");
    });
  }

  return updated;
}

function patchObjcAppDelegate(contents) {
  let updated = contents;

  if (!updated.includes("SelfHostedPatcher-Swift.h")) {
    if (/^#import\s+"AppDelegate\.h"/m.test(updated)) {
      updated = updated.replace(
        /^#import\s+"AppDelegate\.h".*$/m,
        (match) => `${match}\n${OBJC_IMPORT_BLOCK}`,
      );
    } else if (/^#import\s+.*$/m.test(updated)) {
      updated = updated.replace(
        /^#import\s+.*$/m,
        (match) => `${match}\n${OBJC_IMPORT_BLOCK}`,
      );
    } else {
      updated = `${OBJC_IMPORT_BLOCK}\n${updated}`;
    }
  }

  if (!updated.includes(OBJC_OBSERVER_CALL)) {
    const objcLaunchRegex =
      /(-\s*\(BOOL\)\s*application:\s*\(UIApplication\s*\*\)application\s+didFinishLaunchingWithOptions:[\s\S]*?\{)/m;
    if (objcLaunchRegex.test(updated)) {
      updated = updated.replace(
        objcLaunchRegex,
        `$1\n  ${OBJC_OBSERVER_CALL}`,
      );
    }
  }

  if (!updated.includes(OBJC_BUNDLE_MARKER)) {
    const objcBundleLineRegex =
      /^([ \t]*)return\s+\[\[\s*NSBundle\s+mainBundle\s*\]\s+URLForResource:@"main"\s+withExtension:@"jsbundle"\s*\];/m;
    if (!objcBundleLineRegex.test(updated)) {
      throw new Error(
        "withSelfHostedPatcher: unable to locate embedded main.jsbundle return inside ObjC AppDelegate.mm",
      );
    }
    updated = updated.replace(objcBundleLineRegex, (_full, indent) => {
      return [
        `${indent}NSURL *liveBundleURL = ${OBJC_BUNDLE_MARKER};`,
        `${indent}if (liveBundleURL != nil) {`,
        `${indent}  return liveBundleURL;`,
        `${indent}}`,
        `${indent}return [[NSBundle mainBundle] URLForResource:@"main" withExtension:@"jsbundle"];`,
      ].join("\n");
    });
  }

  return updated;
}

function withSelfHostedPatcher(config, options = {}) {
  const defaultServerUrl = resolveDefaultServerUrl(options?.defaultServerUrl);

  let nextConfig = withInfoPlist(config, (modConfig) => {
    modConfig.modResults = applyDefaultServerUrlInfoPlist(
      modConfig.modResults,
      defaultServerUrl,
    );
    return modConfig;
  });

  nextConfig = withAppDelegate(nextConfig, (modConfig) => {
    const { language, contents } = modConfig.modResults;
    if (language === "swift") {
      modConfig.modResults.contents = patchSwiftAppDelegate(contents);
    } else if (language === "objcpp" || language === "objc") {
      modConfig.modResults.contents = patchObjcAppDelegate(contents);
    } else {
      throw new Error(
        `withSelfHostedPatcher: unsupported AppDelegate language "${language}"`,
      );
    }
    return modConfig;
  });

  return nextConfig;
}

module.exports = withSelfHostedPatcher;
module.exports.DEFAULT_SERVER_URL = DEFAULT_SERVER_URL;
module.exports.resolveDefaultServerUrl = resolveDefaultServerUrl;
module.exports.applyDefaultServerUrlInfoPlist = applyDefaultServerUrlInfoPlist;
module.exports.patchSwiftAppDelegate = patchSwiftAppDelegate;
module.exports.patchObjcAppDelegate = patchObjcAppDelegate;
