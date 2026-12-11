#!/usr/bin/env node
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DEFAULT_REPO_ROOT = path.resolve(__dirname, "..");

const ALLOWED_BUMPS = new Set(["patch", "minor", "major"]);
const SEMVER_RE = /^(\d+)\.(\d+)\.(\d+)(?:[-+][A-Za-z0-9._-]+)?$/;
const SAFE_VERSION_RE = /^[A-Za-z0-9._+-]+$/;
const SHA256_RE = /^[0-9a-f]{64}$/;

const MIME_TYPES = {
  ".js": "application/javascript",
  ".mjs": "application/javascript",
  ".cjs": "application/javascript",
  ".jsbundle": "application/javascript",
  ".hbc": "application/octet-stream",
  ".css": "text/css",
  ".html": "text/html",
  ".htm": "text/html",
  ".json": "application/json",
  ".map": "application/json",
  ".webmanifest": "application/manifest+json",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".otf": "font/otf",
  ".wasm": "application/wasm",
  ".txt": "text/plain",
};

export function assertNoAndroidOrApk(value, label) {
  if (typeof value !== "string" || !value.trim()) {
    throw new Error(`${label} must be a non-empty string`);
  }
  const normalized = value.trim().replace(/\\/g, "/");
  const lower = normalized.toLowerCase();
  if (lower.includes("\0")) {
    throw new Error(`${label} contains invalid null byte`);
  }
  if (
    lower.endsWith(".apk") ||
    lower.includes(".apk/") ||
    lower.includes(".apk?") ||
    lower.includes(".apk#")
  ) {
    throw new Error(`Forbidden .apk artifact detected in ${label}: ${value}`);
  }
  const segments = normalized.split("/").filter(Boolean);
  if (segments.some((seg) => seg === "..")) {
    throw new Error(`${label} must not contain '..' path traversal: ${value}`);
  }
  if (segments.some((seg) => seg.toLowerCase() === "android")) {
    throw new Error(
      `Forbidden 'android' path or platform detected in ${label}: ${value}`,
    );
  }
  return normalized;
}

export function validateSafeVersion(rawVersion, label = "version") {
  const cleaned = String(rawVersion ?? "").trim();
  if (!cleaned) {
    throw new Error(`${label} must not be empty`);
  }
  if (
    cleaned.startsWith(".") ||
    cleaned.includes("..") ||
    cleaned.includes("/") ||
    cleaned.includes("\\") ||
    cleaned.includes("\0") ||
    !SAFE_VERSION_RE.test(cleaned)
  ) {
    throw new Error(`Invalid ${label}: ${cleaned}`);
  }
  assertNoAndroidOrApk(cleaned, label);
  return cleaned;
}

export function bumpSemver(currentVersion, bumpMode = "patch") {
  if (!ALLOWED_BUMPS.has(bumpMode)) {
    throw new Error(
      `Invalid --bump value '${bumpMode}'; expected patch, minor, or major`,
    );
  }
  const cleaned = validateSafeVersion(currentVersion, "currentVersion");
  const match = SEMVER_RE.exec(cleaned);
  if (!match) {
    throw new Error(
      `Cannot auto-bump non-semver version '${cleaned}'; pass --version explicitly`,
    );
  }
  const major = Number.parseInt(match[1], 10);
  const minor = Number.parseInt(match[2], 10);
  const patch = Number.parseInt(match[3], 10);
  if (bumpMode === "major") {
    return `${major + 1}.0.0`;
  }
  if (bumpMode === "minor") {
    return `${major}.${minor + 1}.0`;
  }
  return `${major}.${minor}.${patch + 1}`;
}

function inferMimeType(filePath) {
  const ext = path.posix.extname(filePath).toLowerCase();
  return MIME_TYPES[ext] || "application/octet-stream";
}

function sha256Hex(buffer) {
  return createHash("sha256").update(buffer).digest("hex");
}

function normalizeServerUrl(raw) {
  const trimmed = String(raw ?? "")
    .trim()
    .replace(/\/+$/, "");
  if (!trimmed) {
    throw new Error("Server URL must not be empty");
  }
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`Invalid server URL: ${raw}`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`Server URL must use http:// or https://, got ${raw}`);
  }
  return trimmed;
}

function loadPublishConfigFile(repoRoot) {
  const configPath = path.join(repoRoot, ".kartpilot-publish.json");
  if (!fs.existsSync(configPath)) {
    return {};
  }
  const raw = fs.readFileSync(configPath, "utf8");
  if (!raw.trim()) {
    return {};
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new Error(
      `Invalid JSON in ${configPath}: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error(`${configPath} must contain a JSON object`);
  }
  return parsed;
}

function runNpm(args, cwd, { quiet = false } = {}) {
  const stdio = quiet ? "pipe" : "inherit";
  const formatFailure = (res) => {
    const output = [res.stdout, res.stderr].filter(Boolean).join("\n").trim();
    return output
      ? `npm ${args.join(" ")} failed with exit code ${res.status}:\n${output}`
      : `npm ${args.join(" ")} failed with exit code ${res.status}`;
  };

  const npmExecPath = process.env.npm_execpath;
  if (
    npmExecPath &&
    /\.(?:c?js|mjs)$/i.test(npmExecPath) &&
    fs.existsSync(npmExecPath)
  ) {
    const res = spawnSync(process.execPath, [npmExecPath, ...args], {
      cwd,
      stdio,
      encoding: "utf8",
      env: process.env,
    });
    if (res.error) throw res.error;
    if (res.status !== 0) {
      throw new Error(formatFailure(res));
    }
    return;
  }

  const candidateCliPaths =
    process.platform === "win32"
      ? [
          path.join(
            path.dirname(process.execPath),
            "node_modules",
            "npm",
            "bin",
            "npm-cli.js",
          ),
        ]
      : [
          path.resolve(
            path.dirname(process.execPath),
            "..",
            "lib",
            "node_modules",
            "npm",
            "bin",
            "npm-cli.js",
          ),
        ];

  const foundCli = candidateCliPaths.find((p) => fs.existsSync(p));
  if (foundCli) {
    const res = spawnSync(process.execPath, [foundCli, ...args], {
      cwd,
      stdio,
      encoding: "utf8",
      env: process.env,
    });
    if (res.error) throw res.error;
    if (res.status !== 0) {
      throw new Error(formatFailure(res));
    }
    return;
  }

  if (process.platform === "win32") {
    const comspec = process.env.ComSpec || "cmd.exe";
    const res = spawnSync(comspec, ["/d", "/c", "npm.cmd", ...args], {
      cwd,
      stdio,
      encoding: "utf8",
      env: process.env,
    });
    if (res.error) throw res.error;
    if (res.status !== 0) {
      throw new Error(formatFailure(res));
    }
    return;
  }

  const res = spawnSync("npm", args, {
    cwd,
    stdio,
    encoding: "utf8",
    env: process.env,
  });
  if (res.error) throw res.error;
  if (res.status !== 0) {
    throw new Error(formatFailure(res));
  }
}

function collectDistFiles(rootDir, platformPrefix) {
  assertNoAndroidOrApk(platformPrefix, "platformPrefix");
  if (!fs.existsSync(rootDir)) {
    throw new Error(`Build output directory does not exist: ${rootDir}`);
  }

  const entries = [];
  function walk(currentDir) {
    const dirItems = fs
      .readdirSync(currentDir, { withFileTypes: true })
      .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

    for (const item of dirItems) {
      assertNoAndroidOrApk(item.name, "build artifact name");
      const fullPath = path.join(currentDir, item.name);
      if (item.isDirectory()) {
        walk(fullPath);
      } else if (item.isFile()) {
        const relNative = path.relative(rootDir, fullPath);
        const relPosix = relNative.split(path.sep).join("/");
        const manifestPath = assertNoAndroidOrApk(
          `${platformPrefix}/${relPosix}`,
          `${platformPrefix} artifact path`,
        );
        const bytes = fs.readFileSync(fullPath);
        const sha256 = sha256Hex(bytes);
        const baseName = path.posix.basename(manifestPath);
        assertNoAndroidOrApk(baseName, "artifact basename");
        entries.push({
          path: manifestPath,
          url: `/updates/packages/sha256/${sha256}/${baseName}`,
          sha256,
          size: bytes.length,
          mimeType: inferMimeType(manifestPath),
          bytes,
        });
      }
    }
  }

  walk(rootDir);
  if (entries.length === 0) {
    throw new Error(`No files found in ${rootDir}`);
  }
  entries.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return entries;
}

function parseAttributes(tagText) {
  const attrs = {};
  const attrRe = /([A-Za-z0-9_:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/g;
  let m;
  while ((m = attrRe.exec(tagText)) !== null) {
    attrs[m[1].toLowerCase()] = m[2] ?? m[3] ?? m[4] ?? "";
  }
  return attrs;
}

function toWebManifestAssetPath(rawRef, htmlDirPrefix = "web") {
  const trimmed = String(rawRef ?? "").trim();
  if (!trimmed || /^(?:https?:|data:|blob:|\/\/)/i.test(trimmed)) {
    return null;
  }
  const withoutQuery = trimmed.split(/[?#]/, 1)[0];
  if (!withoutQuery) {
    return null;
  }
  if (withoutQuery.startsWith("/")) {
    throw new Error(`Web HTML references non-relative asset path: ${trimmed}`);
  }
  const normalizedRel = path.posix.normalize(withoutQuery).replace(/^\.\//, "");
  const combined = `${htmlDirPrefix}/${normalizedRel}`;
  return assertNoAndroidOrApk(combined, "web HTML asset reference");
}

function inspectWebEntryHtml(distWebDir, webEntries) {
  const entryHtmlPath = path.join(distWebDir, "index.html");
  if (!fs.existsSync(entryHtmlPath)) {
    throw new Error(`Missing web entry HTML at ${entryHtmlPath}`);
  }
  const html = fs.readFileSync(entryHtmlPath, "utf8");
  const webPathSet = new Set(webEntries.map((entry) => entry.path));

  const scripts = [];
  const scriptTagRe = /<script\b[^>]*>/gi;
  let scriptMatch;
  while ((scriptMatch = scriptTagRe.exec(html)) !== null) {
    const attrs = parseAttributes(scriptMatch[0]);
    if (!attrs.src) continue;
    const resolved = toWebManifestAssetPath(attrs.src, "web");
    if (resolved) {
      scripts.push(resolved);
    }
  }

  const stylesheets = [];
  const linkTagRe = /<link\b[^>]*>/gi;
  let linkMatch;
  while ((linkMatch = linkTagRe.exec(html)) !== null) {
    const attrs = parseAttributes(linkMatch[0]);
    const rel = String(attrs.rel ?? "").toLowerCase();
    if (!rel.split(/\s+/).includes("stylesheet") || !attrs.href) {
      continue;
    }
    const resolved = toWebManifestAssetPath(attrs.href, "web");
    if (resolved) {
      stylesheets.push(resolved);
    }
  }

  const entryPoint =
    scripts[0] ??
    webEntries.find(
      (entry) => entry.path.endsWith(".js") || entry.path.endsWith(".mjs"),
    )?.path ??
    null;

  if (!entryPoint) {
    throw new Error("Could not determine web entryPoint JS bundle in dist-web");
  }
  if (!webPathSet.has(entryPoint)) {
    throw new Error(
      `Web entryPoint '${entryPoint}' referenced by index.html was not found in dist-web`,
    );
  }
  for (const cssPath of stylesheets) {
    if (!webPathSet.has(cssPath)) {
      throw new Error(
        `Web stylesheet '${cssPath}' referenced by index.html was not found in dist-web`,
      );
    }
  }

  return {
    entryHtml: "web/index.html",
    entryPoint,
    stylesheets,
  };
}

export function computeReleaseHash(allEntries) {
  const sorted = [...allEntries].sort((a, b) =>
    a.path < b.path ? -1 : a.path > b.path ? 1 : 0,
  );
  const seed = sorted
    .map((entry) => `${entry.path}:${entry.sha256}:${entry.size}\n`)
    .join("");
  const digest = createHash("sha256").update(seed, "utf8").digest("hex");
  if (!SHA256_RE.test(digest)) {
    throw new Error(`Invalid generated releaseHash: ${digest}`);
  }
  return digest;
}

function collectManifestHashes(manifest) {
  const hashes = new Set();
  const platforms = manifest?.platforms;
  if (!platforms || typeof platforms !== "object") {
    return hashes;
  }
  for (const platformKey of ["ios", "web"]) {
    const files = platforms[platformKey]?.files;
    if (!Array.isArray(files)) continue;
    for (const file of files) {
      if (typeof file?.sha256 === "string" && SHA256_RE.test(file.sha256)) {
        hashes.add(file.sha256);
      }
    }
  }
  return hashes;
}

async function fetchActiveManifest({ serverUrl, appToken, publishSecret, dryRun }) {
  if (!appToken && !publishSecret) {
    return null;
  }
  const url = `${serverUrl}/updates/manifest.json?t=${Date.now()}`;
  const headers = {
    Accept: "application/json",
    "Cache-Control": "no-store, no-cache",
  };
  if (publishSecret) {
    headers["X-Publish-Secret"] = publishSecret;
  }
  if (appToken) {
    headers["X-Auth-Token"] = appToken;
  }
  let response;
  try {
    response = await fetch(url, {
      method: "GET",
      headers,
    });
  } catch (err) {
    if (dryRun) {
      console.warn(
        `[publish] Uyarı: Mevcut manifest alınamadı (--dry-run devam ediyor): ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
      return null;
    }
    throw new Error(
      `Failed to query existing manifest at ${serverUrl}: ${
        err instanceof Error ? err.message : String(err)
      }`,
    );
  }

  if (response.status === 404) {
    return null;
  }
  if (response.status === 401 || response.status === 403) {
    const authHint = publishSecret ? "Publish secret / app token" : "App token";
    throw new Error(
      `${authHint} rejected by ${serverUrl}/updates/manifest.json (HTTP ${response.status})`,
    );
  }
  if (!response.ok) {
    const detail = await response.text().catch(() => response.statusText);
    throw new Error(
      `Unexpected HTTP ${response.status} from ${serverUrl}/updates/manifest.json: ${detail}`,
    );
  }
  return await response.json();
}

function assertManifestHasZeroAndroid(manifest) {
  const platformKeys = Object.keys(manifest.platforms ?? {});
  for (const key of platformKeys) {
    if (key.toLowerCase() === "android") {
      throw new Error("Forbidden 'android' platform key in manifest");
    }
    if (key !== "ios" && key !== "web") {
      throw new Error(`Unsupported platform key in manifest: ${key}`);
    }
  }
  if (!manifest.platforms?.ios || !manifest.platforms?.web) {
    throw new Error("Manifest must define both 'ios' and 'web' platforms");
  }
  for (const entry of manifest.platforms.ios.files) {
    assertNoAndroidOrApk(entry.path, "ios.files[].path");
    assertNoAndroidOrApk(entry.url, "ios.files[].url");
  }
  for (const entry of manifest.platforms.web.files) {
    assertNoAndroidOrApk(entry.path, "web.files[].path");
    assertNoAndroidOrApk(entry.url, "web.files[].url");
  }
}

export async function publishRelease(rawOptions = {}) {
  const repoRoot = path.resolve(rawOptions.repoRoot || DEFAULT_REPO_ROOT);
  const fileConfig = loadPublishConfigFile(repoRoot);

  const serverUrl = normalizeServerUrl(
    rawOptions.serverUrl ??
      rawOptions.server ??
      process.env.KARTPILOT_SERVER_URL ??
      fileConfig.serverUrl ??
      "http://127.0.0.1:8420",
  );
  const publishSecret = String(
    rawOptions.publishSecret ??
      rawOptions.secret ??
      process.env.KARTPILOT_PUBLISH_SECRET ??
      fileConfig.publishSecret ??
      "",
  ).trim();
  const appToken = String(
    rawOptions.appToken ??
      process.env.KARTPILOT_APP_TOKEN ??
      fileConfig.appToken ??
      "",
  ).trim();

  const bumpMode = String(rawOptions.bump ?? "patch").trim().toLowerCase();
  if (!ALLOWED_BUMPS.has(bumpMode)) {
    throw new Error(
      `Invalid --bump value '${bumpMode}'; expected patch, minor, or major`,
    );
  }

  const explicitVersion =
    rawOptions.version !== undefined && rawOptions.version !== null
      ? validateSafeVersion(rawOptions.version, "--version")
      : null;

  let explicitBuildNumber = null;
  if (rawOptions.buildNumber !== undefined && rawOptions.buildNumber !== null) {
    const parsedBuild = Number(rawOptions.buildNumber);
    if (!Number.isInteger(parsedBuild) || parsedBuild < 1) {
      throw new Error(
        `Invalid --build-number '${rawOptions.buildNumber}'; must be a positive integer`,
      );
    }
    explicitBuildNumber = parsedBuild;
  }

  const minNativeShellVersion = validateSafeVersion(
    rawOptions.minShell ?? rawOptions.minNativeShellVersion ?? "1.0.0",
    "--min-shell",
  );
  const releaseNotes = String(rawOptions.notes ?? rawOptions.releaseNotes ?? "");
  const skipBuild = Boolean(rawOptions.skipBuild);
  const dryRun = Boolean(rawOptions.dryRun);
  const quiet = Boolean(rawOptions.quiet);

  if (!dryRun && !publishSecret) {
    throw new Error(
      "Missing publish secret. Provide --secret <secret>, KARTPILOT_PUBLISH_SECRET, or .kartpilot-publish.json",
    );
  }

  const appDir = path.join(repoRoot, "app");
  const distIosDir = path.join(appDir, "dist-ios");
  const distWebDir = path.join(appDir, "dist-web");

  if (!skipBuild) {
    if (!quiet) {
      console.log("[publish] Building iOS Metro bundle and Web bundle...");
    }
    fs.rmSync(distIosDir, { recursive: true, force: true });
    fs.mkdirSync(distIosDir, { recursive: true });
    runNpm(["--prefix", "app", "run", "build:ios-bundle"], repoRoot, { quiet });
    runNpm(["--prefix", "app", "run", "build:web"], repoRoot, { quiet });
  }

  const iosEntries = collectDistFiles(distIosDir, "ios");
  const webEntries = collectDistFiles(distWebDir, "web");

  if (!iosEntries.some((entry) => entry.path === "ios/main.ios.jsbundle")) {
    throw new Error(
      "Missing required iOS entry bundle 'ios/main.ios.jsbundle' in app/dist-ios/",
    );
  }
  const webHtmlMeta = inspectWebEntryHtml(distWebDir, webEntries);

  const allEntries = [...iosEntries, ...webEntries];
  const releaseHash = computeReleaseHash(allEntries);

  const activeManifest = await fetchActiveManifest({
    serverUrl,
    appToken,
    publishSecret,
    dryRun,
  });
  const knownServerHashes = collectManifestHashes(activeManifest);

  const currentBuild = Number(activeManifest?.buildNumber);
  const buildNumber =
    explicitBuildNumber ??
    (Number.isInteger(currentBuild) && currentBuild >= 0 ? currentBuild + 1 : 1);

  let version;
  if (explicitVersion) {
    version = explicitVersion;
  } else if (
    typeof activeManifest?.version === "string" &&
    activeManifest.version.trim()
  ) {
    version = bumpSemver(activeManifest.version.trim(), bumpMode);
  } else {
    version = "1.0.0";
  }

  const toPublicEntry = ({ bytes: _bytes, ...publicMeta }) => publicMeta;
  const manifest = {
    schemaVersion: 1,
    version,
    buildNumber,
    releasedAt: new Date().toISOString().replace(/\.\d{3}Z$/, "Z"),
    releaseHash,
    minNativeShellVersion,
    releaseNotes,
    platforms: {
      ios: {
        entryBundle: "ios/main.ios.jsbundle",
        files: iosEntries.map(toPublicEntry),
      },
      web: {
        entryHtml: webHtmlMeta.entryHtml,
        entryPoint: webHtmlMeta.entryPoint,
        stylesheets: webHtmlMeta.stylesheets,
        files: webEntries.map(toPublicEntry),
      },
    },
  };

  assertManifestHasZeroAndroid(manifest);

  const seenUploadHashes = new Set();
  const deltaUploads = [];
  let reusedCount = 0;
  let totalBytes = 0;
  let uploadedBytes = 0;

  for (const entry of allEntries) {
    totalBytes += entry.size;
    if (knownServerHashes.has(entry.sha256) || seenUploadHashes.has(entry.sha256)) {
      reusedCount += 1;
      continue;
    }
    seenUploadHashes.add(entry.sha256);
    deltaUploads.push(entry);
    uploadedBytes += entry.size;
  }

  const savedBytes = Math.max(0, totalBytes - uploadedBytes);
  const stats = {
    version,
    buildNumber,
    releaseHash,
    totalFiles: allEntries.length,
    uploadedDeltaFiles: deltaUploads.length,
    reusedFiles: reusedCount,
    totalBytes,
    uploadedBytes,
    savedBytes,
    savedMegabytes: Number((savedBytes / (1024 * 1024)).toFixed(3)),
  };

  if (dryRun) {
    if (!quiet) {
      printPublishSummary({
        serverUrl,
        dryRun: true,
        stats,
        notifiedClients: 0,
      });
    }
    return {
      dryRun: true,
      manifest,
      stats,
      serverResponse: null,
    };
  }

  const form = new FormData();
  form.append("manifest", JSON.stringify(manifest));
  for (const blobEntry of deltaUploads) {
    const filename = path.posix.basename(blobEntry.path);
    form.append(
      "files",
      new Blob([blobEntry.bytes], { type: blobEntry.mimeType }),
      filename,
    );
  }

  const publishRes = await fetch(`${serverUrl}/admin/publish`, {
    method: "POST",
    headers: {
      "X-Publish-Secret": publishSecret,
    },
    body: form,
  });

  if (!publishRes.ok) {
    const detail = await publishRes.text().catch(() => publishRes.statusText);
    throw new Error(
      `Publish failed with HTTP ${publishRes.status} from ${serverUrl}/admin/publish: ${detail}`,
    );
  }

  const serverResponse = await publishRes.json();
  if (!quiet) {
    printPublishSummary({
      serverUrl,
      dryRun: false,
      stats,
      notifiedClients: serverResponse.notifiedClients ?? 0,
    });
  }

  return {
    dryRun: false,
    manifest,
    stats,
    serverResponse,
  };
}

function formatMb(bytes) {
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function printPublishSummary({ serverUrl, dryRun, stats, notifiedClients }) {
  const modeLabel = dryRun ? "DRY-RUN (no upload)" : "PUBLISHED (iOS + Web)";
  console.log("");
  console.log(`[KartPilot Publish] ${modeLabel}`);
  console.log(`  Server         : ${serverUrl}`);
  console.log(`  Version        : v${stats.version} (build #${stats.buildNumber})`);
  console.log(`  Release Hash   : ${stats.releaseHash}`);
  console.log(
    `  Manifest Files : ${stats.totalFiles} total (${formatMb(stats.totalBytes)})`,
  );
  console.log(
    `  Delta Upload   : ${stats.uploadedDeltaFiles} uploaded (${formatMb(stats.uploadedBytes)}), ${stats.reusedFiles} reused (saved ${formatMb(stats.savedBytes)})`,
  );
  if (!dryRun) {
    console.log(`  Live Clients   : ${notifiedClients} notified via WS/SSE`);
  }
  console.log("");
}

function printHelp() {
  console.log(`KartPilot One-Command Auto-Publisher (iOS + Web ONLY)

Usage:
  npm run publish -- [options]
  node scripts/publish.mjs [options]

Options:
  --server <url>          Server base URL (env: KARTPILOT_SERVER_URL, default: http://127.0.0.1:8420)
  --secret <secret>       Publish secret (env: KARTPILOT_PUBLISH_SECRET)
  --app-token <token>     App token for delta diff & auto-bump (env: KARTPILOT_APP_TOKEN)
  --bump <mode>           Semver bump when auto-versioning: patch | minor | major (default: patch)
  --version <semver>      Explicit version override (e.g. 1.0.0)
  --build-number <int>    Explicit positive integer buildNumber override
  --min-shell <semver>    Minimum native shell version (default: 1.0.0)
  --notes <text>          Release notes string
  --skip-build            Package existing app/dist-ios & app/dist-web without rebuilding
  --dry-run               Compute manifest & delta stats without uploading
  --json                  Print structured JSON summary to stdout
  -h, --help              Show this help message
`);
}

export function parseCliArgs(argv) {
  const options = {};
  const takeValue = (flag, idx) => {
    const next = argv[idx + 1];
    if (next === undefined) {
      throw new Error(`Missing value after ${flag}`);
    }
    return next;
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "-h" || arg === "--help") {
      options.help = true;
      continue;
    }
    if (arg === "--skip-build") {
      options.skipBuild = true;
      continue;
    }
    if (arg === "--dry-run") {
      options.dryRun = true;
      continue;
    }
    if (arg === "--json") {
      options.json = true;
      continue;
    }
    if (arg === "--android" || arg.startsWith("--android=")) {
      throw new Error("Android/.apk targets are strictly forbidden in KartPilot");
    }

    const eqIdx = arg.indexOf("=");
    const flag = eqIdx >= 0 ? arg.slice(0, eqIdx) : arg;
    const inlineVal = eqIdx >= 0 ? arg.slice(eqIdx + 1) : null;
    const readVal = () => {
      if (inlineVal !== null) return inlineVal;
      const val = takeValue(flag, i);
      i += 1;
      return val;
    };

    switch (flag) {
      case "--server":
        options.serverUrl = readVal();
        break;
      case "--secret":
        options.publishSecret = readVal();
        break;
      case "--app-token":
        options.appToken = readVal();
        break;
      case "--bump":
        options.bump = readVal();
        break;
      case "--version":
        options.version = readVal();
        break;
      case "--build-number":
        options.buildNumber = readVal();
        break;
      case "--min-shell":
        options.minShell = readVal();
        break;
      case "--notes":
        options.notes = readVal();
        break;
      case "--platform": {
        const val = readVal();
        if (val.toLowerCase() === "android") {
          throw new Error("Android/.apk targets are strictly forbidden in KartPilot");
        }
        throw new Error(
          `--platform is unsupported; KartPilot always publishes both ios and web`,
        );
      }
      default:
        throw new Error(`Unknown CLI argument: ${arg}`);
    }
  }
  return options;
}

async function main() {
  const cli = parseCliArgs(process.argv.slice(2));
  if (cli.help) {
    printHelp();
    return;
  }
  const result = await publishRelease({
    ...cli,
    quiet: Boolean(cli.json),
  });
  if (cli.json) {
    console.log(
      JSON.stringify(
        {
          dryRun: result.dryRun,
          stats: result.stats,
          serverResponse: result.serverResponse,
        },
        null,
        2,
      ),
    );
  }
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  main().catch((err) => {
    console.error(`[publish] ERROR: ${err instanceof Error ? err.message : String(err)}`);
    process.exitCode = 1;
  });
}
