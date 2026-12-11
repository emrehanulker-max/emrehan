#!/usr/bin/env node
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, "..");
const PUBLISH_SCRIPT = path.join(REPO_ROOT, "scripts", "publish.mjs");
const PNG_MAGIC_HEX = "89504e470d0a1a0a";

function resolvePythonExecutable() {
  const venvPython =
    process.platform === "win32"
      ? path.join(REPO_ROOT, "server", ".venv", "Scripts", "python.exe")
      : path.join(REPO_ROOT, "server", ".venv", "bin", "python");
  if (!fs.existsSync(venvPython)) {
    throw new Error(`Missing Python virtual environment at ${venvPython}`);
  }
  return venvPython;
}

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      if (!addr || typeof addr === "string") {
        srv.close();
        reject(new Error("Could not allocate free TCP port"));
        return;
      }
      const { port } = addr;
      srv.close((err) => {
        if (err) reject(err);
        else resolve(port);
      });
    });
  });
}

function sha256Hex(buffer) {
  return createHash("sha256").update(buffer).digest("hex");
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function assertValidPngDataUri(uri, label) {
  assert.equal(typeof uri, "string", `${label} crop_data_uri must be a string`);
  const prefix = "data:image/png;base64,";
  assert.ok(
    uri.startsWith(prefix),
    `${label} crop_data_uri must start with ${prefix}`,
  );
  const decoded = Buffer.from(uri.slice(prefix.length), "base64");
  assert.ok(decoded.length > 64, `${label} decoded PNG crop is unexpectedly small`);
  assert.equal(
    decoded.subarray(0, 8).toString("hex"),
    PNG_MAGIC_HEX,
    `${label} decoded crop is not a valid PNG signature`,
  );
}

async function waitForServerHealth(serverUrl, serverProc, getLogs) {
  const deadline = Date.now() + 25_000;
  let lastError = "server not polled yet";
  while (Date.now() < deadline) {
    if (serverProc.exitCode !== null) {
      throw new Error(
        `FastAPI server exited prematurely with code ${serverProc.exitCode}.\nLogs:\n${getLogs()}`,
      );
    }
    try {
      const res = await fetch(`${serverUrl}/health`);
      if (res.status === 200) {
        const body = await res.json();
        if (body?.status === "ok" && body?.service === "kartpilot-server") {
          return body;
        }
      }
      lastError = `HTTP ${res.status}`;
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err);
    }
    await delay(250);
  }
  throw new Error(
    `Timed out waiting for ${serverUrl}/health (${lastError}).\nLogs:\n${getLogs()}`,
  );
}

async function stopServerProcess(serverProc) {
  if (!serverProc || serverProc.exitCode !== null) {
    return;
  }
  const waitForExit = (timeoutMs) =>
    new Promise((resolve) => {
      if (serverProc.exitCode !== null) {
        resolve(true);
        return;
      }
      const timer = setTimeout(() => {
        serverProc.removeListener("exit", onExit);
        resolve(false);
      }, timeoutMs);
      const onExit = () => {
        clearTimeout(timer);
        resolve(true);
      };
      serverProc.once("exit", onExit);
    });

  serverProc.kill("SIGTERM");
  const exitedGracefully = await waitForExit(3000);
  if (exitedGracefully) {
    return;
  }

  if (process.platform === "win32" && serverProc.pid) {
    spawnSync("taskkill", ["/PID", String(serverProc.pid), "/T", "/F"], {
      stdio: "ignore",
    });
  } else {
    serverProc.kill("SIGKILL");
  }
  await waitForExit(3000);
}

function runPublishCliAsync(args) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [PUBLISH_SCRIPT, ...args], {
      cwd: REPO_ROOT,
      env: process.env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => {
      stdout += chunk.toString("utf8");
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk.toString("utf8");
    });
    child.on("error", reject);
    child.on("close", (code) => {
      if (code !== 0) {
        reject(
          new Error(
            `publish.mjs exited with code ${code}\nSTDOUT:\n${stdout}\nSTDERR:\n${stderr}`,
          ),
        );
        return;
      }
      resolve({ stdout, stderr });
    });
  });
}

function generateSyntheticBankScreenshots(pythonExe) {
  const pyScript = `
import base64, io, json
from pathlib import Path
from PIL import Image, ImageDraw, ImageFont

def load_font(size):
    for p in (
        Path("C:/Windows/Fonts/arial.ttf"),
        Path("C:/Windows/Fonts/segoeui.ttf"),
        Path("/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf"),
        Path("/usr/share/fonts/truetype/liberation/LiberationSans-Regular.ttf"),
    ):
        if p.is_file():
            return ImageFont.truetype(str(p), size=size)
    return ImageFont.load_default(size=size)

def render(header, rows, bg_rgb, fg_rgb, header_bg_rgb=None, width=1080, height=1440):
    img = Image.new("RGB", (width, height), bg_rgb)
    draw = ImageDraw.Draw(img)
    title_font = load_font(38)
    row_font = load_font(30)
    if header_bg_rgb is not None:
        draw.rectangle([0, 0, width, 150], fill=header_bg_rgb)
    draw.text((56, 52), header, fill=fg_rgb, font=title_font)
    for idx, (label, val) in enumerate(rows):
        y = 200 + idx * 104
        draw.text((56, y), label, fill=fg_rgb, font=row_font)
        bbox = draw.textbbox((0, 0), val, font=row_font)
        tw = bbox[2] - bbox[0]
        draw.text((width - 56 - tw, y), val, fill=fg_rgb, font=row_font)
    buf = io.BytesIO()
    img.save(buf, format="PNG")
    return base64.b64encode(buf.getvalue()).decode("ascii")

garanti_b64 = render(
    header="Garanti BBVA BonusFlaş",
    bg_rgb=(8, 10, 14),
    fg_rgb=(244, 246, 250),
    header_bg_rgb=(0, 110, 74),
    rows=[
        ("Bonus Bakiye", "950,25 TL"),
        ("Ekstre Borcu", "18.500,00 TL"),
        ("Kalan Ekstre Borcu", "18.500,00 TL"),
        ("Asgari Ödeme Tutarı", "7.400,00 TL"),
        ("Dönem İçi Harcama", "1.240,50 TL"),
        ("Hesap Kesim Tarihi", "05 Aralık 2026"),
        ("Son Ödeme Tarihi", "15 Aralık 2026"),
        ("Kullanılabilir Limit", "60.259,50 TL"),
        ("Kart Limiti", "80.000,00 TL"),
    ],
)

ziraat_b64 = render(
    header="Ziraat Mobil Bankkart",
    bg_rgb=(250, 250, 250),
    fg_rgb=(22, 22, 24),
    rows=[
        ("Vadesiz Hesap Bakiyesi", "48.200,00 TL"),
        ("Bankkart Lira", "320,50 TL"),
        ("Dönem Borcu", "12.450,75 TL"),
        ("Asgari Ödeme Tutarı", "4.980,30 TL"),
        ("Güncel Dönem İçi Harcamalar", "750,00 TL"),
        ("Hesap Kesim Tarihi", "05.12.2026"),
        ("Son Ödeme Tarihi", "15.12.2026"),
        ("Kullanılabilir Limit", "66.799,25 TL"),
        ("Kart Limiti", "80.000,00 TL"),
    ],
)

print(json.dumps({"garanti": garanti_b64, "ziraat": ziraat_b64}))
`.trim();

  const res = spawnSync(pythonExe, ["-c", pyScript], {
    cwd: REPO_ROOT,
    encoding: "utf8",
  });
  if (res.error) throw res.error;
  if (res.status !== 0) {
    throw new Error(
      `Failed to generate synthetic screenshots via Pillow:\n${res.stderr}`,
    );
  }
  const parsed = JSON.parse(res.stdout);
  return {
    garantiPng: Buffer.from(parsed.garanti, "base64"),
    ziraatPng: Buffer.from(parsed.ziraat, "base64"),
  };
}

async function apiJson(serverUrl, appToken, method, urlPath, body) {
  const headers = {
    Accept: "application/json",
    "X-Auth-Token": appToken,
  };
  const init = { method, headers };
  if (body !== undefined) {
    headers["Content-Type"] = "application/json";
    init.body = JSON.stringify(body);
  }
  const res = await fetch(`${serverUrl}${urlPath}`, init);
  const text = await res.text();
  if (!res.ok) {
    throw new Error(`${method} ${urlPath} failed (${res.status}): ${text}`);
  }
  return JSON.parse(text);
}

async function analyzeScreenshot(serverUrl, appToken, pngBuffer, filename) {
  const form = new FormData();
  form.append("images", new Blob([pngBuffer], { type: "image/png" }), filename);
  const res = await fetch(`${serverUrl}/api/v1/ocr/analyze`, {
    method: "POST",
    headers: {
      "X-Auth-Token": appToken,
    },
    body: form,
  });
  const text = await res.text();
  if (!res.ok) {
    throw new Error(`POST /api/v1/ocr/analyze failed (${res.status}): ${text}`);
  }
  return JSON.parse(text);
}

async function runE2e() {
  const pythonExe = resolvePythonExecutable();
  const port = await getFreePort();
  const serverUrl = `http://127.0.0.1:${port}`;
  const tempDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "kartpilot-e2e-"));
  const appToken = randomBytes(24).toString("hex");
  const publishSecret = randomBytes(24).toString("hex");
  const markerPath = path.join(
    REPO_ROOT,
    "app",
    "dist-web",
    "assets",
    "e2e-delta-marker.txt",
  );

  const serverLogs = [];
  const appendLog = (prefix, chunk) => {
    const text = chunk.toString("utf8");
    for (const line of text.split(/\r?\n/)) {
      if (line) {
        serverLogs.push(`${prefix}${line}`);
        if (serverLogs.length > 200) {
          serverLogs.shift();
        }
      }
    }
  };

  console.log(`[e2e] Starting real FastAPI server on ${serverUrl} ...`);
  const serverProc = spawn(
    pythonExe,
    [
      "-m",
      "uvicorn",
      "app.main:create_app",
      "--factory",
      "--app-dir",
      "server",
      "--host",
      "127.0.0.1",
      "--port",
      String(port),
    ],
    {
      cwd: REPO_ROOT,
      env: {
        ...process.env,
        PYTHONUNBUFFERED: "1",
        KARTPILOT_DATA_DIR: tempDataDir,
        KARTPILOT_APP_TOKEN: appToken,
        KARTPILOT_PUBLISH_SECRET: publishSecret,
        KARTPILOT_HOST: "127.0.0.1",
        KARTPILOT_PORT: String(port),
      },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  serverProc.stdout.on("data", (chunk) => appendLog("[stdout] ", chunk));
  serverProc.stderr.on("data", (chunk) => appendLog("[stderr] ", chunk));

  try {
    const health = await waitForServerHealth(
      serverUrl,
      serverProc,
      () => serverLogs.join("\n"),
    );
    assert.equal(health.status, "ok");
    console.log("[e2e] Server healthy:", JSON.stringify(health));

    // Check 1: Build + Publish v1.0.0 (real iOS Metro bundle + Web bundle)
    console.log("[e2e] Check 1: Building & publishing real iOS + Web v1.0.0 ...");
    const check1Out = await runPublishCliAsync([
      "--server",
      serverUrl,
      "--secret",
      publishSecret,
      "--app-token",
      appToken,
      "--version",
      "1.0.0",
      "--notes",
      "E2E Initial",
      "--json",
    ]);
    const check1Summary = JSON.parse(check1Out.stdout);
    assert.equal(check1Summary.serverResponse.status, "published");
    assert.equal(check1Summary.serverResponse.version, "1.0.0");
    assert.equal(check1Summary.serverResponse.buildNumber, 1);
    assert.ok(check1Summary.serverResponse.uploadedFiles >= 3);
    console.log(
      `[e2e] Check 1 PASS: v1.0.0 published (${check1Summary.serverResponse.uploadedFiles} blobs uploaded).`,
    );

    // Check 2: Manifest no-store & zero Android
    console.log("[e2e] Check 2: Verifying manifest no-store & iOS+Web only contract ...");
    const manifestRes = await fetch(
      `${serverUrl}/updates/manifest.json?t=${Date.now()}`,
      {
        headers: { "X-Auth-Token": appToken },
      },
    );
    assert.equal(manifestRes.status, 200);
    const cacheControl = (manifestRes.headers.get("cache-control") || "").toLowerCase();
    assert.ok(cacheControl.includes("no-store"), `Expected no-store, got: ${cacheControl}`);
    assert.ok(cacheControl.includes("no-cache"), `Expected no-cache, got: ${cacheControl}`);
    const manifest = await manifestRes.json();
    assert.equal(manifest.schemaVersion, 1);
    assert.equal(manifest.version, "1.0.0");
    assert.equal(manifest.buildNumber, 1);
    assert.equal(manifest.platforms.ios.entryBundle, "ios/main.ios.jsbundle");
    assert.equal(manifest.platforms.web.entryHtml, "web/index.html");
    assert.ok(
      manifest.platforms.web.entryPoint &&
        manifest.platforms.web.files.some(
          (f) => f.path === manifest.platforms.web.entryPoint,
        ),
      "web.entryPoint must exist inside web.files",
    );
    assert.equal(
      Object.prototype.hasOwnProperty.call(manifest.platforms, "android"),
      false,
      "manifest.platforms must never include android",
    );
    assert.equal(
      /\.apk/i.test(JSON.stringify(manifest)),
      false,
      "manifest must never reference .apk",
    );
    console.log("[e2e] Check 2 PASS: no-store headers, iOS+Web manifest verified, zero Android/.apk.");

    // Check 3: HTTP Range 206 mid-stream resume & SHA-256 verification
    console.log("[e2e] Check 3: Verifying HTTP Range 206 mid-stream resume & SHA-256 ...");
    const iosBundleEntry = manifest.platforms.ios.files.find(
      (f) => f.path === "ios/main.ios.jsbundle",
    );
    assert.ok(iosBundleEntry, "ios/main.ios.jsbundle must exist in manifest");
    assert.ok(
      iosBundleEntry.size > 65_536,
      `Expected iOS bundle > 64 KiB, got ${iosBundleEntry.size}`,
    );

    const range1Res = await fetch(`${serverUrl}${iosBundleEntry.url}`, {
      headers: {
        "X-Auth-Token": appToken,
        Range: "bytes=0-65535",
      },
    });
    assert.equal(range1Res.status, 206);
    assert.equal(
      range1Res.headers.get("content-range"),
      `bytes 0-65535/${iosBundleEntry.size}`,
    );
    assert.equal(range1Res.headers.get("x-content-sha256"), iosBundleEntry.sha256);
    const part1 = Buffer.from(await range1Res.arrayBuffer());
    assert.equal(part1.length, 65_536);

    const range2Res = await fetch(`${serverUrl}${iosBundleEntry.url}`, {
      headers: {
        "X-Auth-Token": appToken,
        Range: "bytes=65536-",
      },
    });
    assert.equal(range2Res.status, 206);
    assert.equal(
      range2Res.headers.get("content-range"),
      `bytes 65536-${iosBundleEntry.size - 1}/${iosBundleEntry.size}`,
    );
    const part2 = Buffer.from(await range2Res.arrayBuffer());
    assert.equal(part2.length, iosBundleEntry.size - 65_536);

    const reassembled = Buffer.concat([part1, part2]);
    assert.equal(reassembled.length, iosBundleEntry.size);
    assert.equal(sha256Hex(reassembled), iosBundleEntry.sha256);
    console.log(
      `[e2e] Check 3 PASS: Range 206 resume reassembled ${iosBundleEntry.size} bytes with exact SHA-256 match.`,
    );

    // Check 4: Live WebSocket UPDATE_AVAILABLE + Delta-Only Publish v1.0.1
    console.log("[e2e] Check 4: Verifying live WebSocket push & delta-only publish v1.0.1 ...");
    const wsUrl = `ws://127.0.0.1:${port}/updates/ws?token=${encodeURIComponent(appToken)}`;
    const ws = new WebSocket(wsUrl);
    try {
      await new Promise((resolve, reject) => {
        const timer = setTimeout(
          () => reject(new Error("Timed out waiting for WebSocket CONNECTED event")),
          5000,
        );
        const onMessage = (event) => {
          const msg = JSON.parse(String(event.data));
          if (msg.type === "CONNECTED") {
            clearTimeout(timer);
            ws.removeEventListener("message", onMessage);
            assert.equal(msg.currentVersion, "1.0.0");
            resolve();
          }
        };
        ws.addEventListener("message", onMessage);
        ws.addEventListener("error", () => {
          clearTimeout(timer);
          reject(new Error("WebSocket connection error during handshake"));
        });
      });

      const updateEventPromise = new Promise((resolve, reject) => {
        const timer = setTimeout(
          () => reject(new Error("Timed out (>3s) waiting for WebSocket UPDATE_AVAILABLE")),
          3000,
        );
        const onMessage = (event) => {
          const msg = JSON.parse(String(event.data));
          if (msg.type === "UPDATE_AVAILABLE") {
            clearTimeout(timer);
            ws.removeEventListener("message", onMessage);
            resolve(msg);
          }
        };
        ws.addEventListener("message", onMessage);
      });

      fs.writeFileSync(
        markerPath,
        `kartpilot-e2e-delta-marker-${Date.now()}\n`,
        "utf8",
      );

      const deltaOut = await runPublishCliAsync([
        "--server",
        serverUrl,
        "--secret",
        publishSecret,
        "--app-token",
        appToken,
        "--skip-build",
        "--bump",
        "patch",
        "--notes",
        "E2E Delta",
        "--json",
      ]);
      const deltaSummary = JSON.parse(deltaOut.stdout);
      assert.equal(deltaSummary.serverResponse.version, "1.0.1");
      assert.equal(deltaSummary.serverResponse.buildNumber, 2);
      assert.equal(
        deltaSummary.serverResponse.uploadedFiles,
        1,
        "Delta publish must upload strictly 1 changed marker file",
      );
      assert.ok(
        deltaSummary.serverResponse.reusedDeltaFiles >= 2,
        `Expected >= 2 reused delta blobs, got ${deltaSummary.serverResponse.reusedDeltaFiles}`,
      );

      const updateEvent = await updateEventPromise;
      assert.equal(updateEvent.type, "UPDATE_AVAILABLE");
      assert.equal(updateEvent.version, "1.0.1");
      assert.equal(updateEvent.buildNumber, 2);
      console.log(
        `[e2e] Check 4 PASS: Delta v1.0.1 uploaded 1 file, reused ${deltaSummary.serverResponse.reusedDeltaFiles} blobs, WS notified live.`,
      );
    } finally {
      fs.rmSync(markerPath, { force: true });
      if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
        ws.close();
      }
    }

    // Check 5: Real 4-Bank OCR + Ziraat Bankkart Vadesiz trap + Proof crops
    console.log("[e2e] Check 5: Verifying real RapidOCR (Garanti Dark OLED + Ziraat Vadesiz trap) ...");
    const { garantiPng, ziraatPng } = generateSyntheticBankScreenshots(pythonExe);

    const garantiOcr = await analyzeScreenshot(
      serverUrl,
      appToken,
      garantiPng,
      "garanti-dark.png",
    );
    assert.equal(garantiOcr.bank_key, "garanti");
    assert.equal(garantiOcr.dark_theme_detected, true);
    assert.equal(garantiOcr.fields.statement_debt_kurus.value, 1_850_000);
    assert.equal(garantiOcr.fields.min_payment_kurus.value, 740_000);
    assert.equal(garantiOcr.fields.statement_date.value, "2026-12-05");
    assert.equal(garantiOcr.fields.due_date.value, "2026-12-15");
    assert.equal(garantiOcr.validation_summary.zero_error_ready, true);
    assertValidPngDataUri(
      garantiOcr.fields.statement_debt_kurus.crop_data_uri,
      "garanti.statement_debt_kurus",
    );
    assertValidPngDataUri(
      garantiOcr.fields.min_payment_kurus.crop_data_uri,
      "garanti.min_payment_kurus",
    );
    const garantiValues = new Set(
      Object.values(garantiOcr.fields).map((f) => f.value),
    );
    assert.equal(garantiValues.has(95_025), false, "Bonus Bakiye trap must be ignored");

    const ziraatOcr = await analyzeScreenshot(
      serverUrl,
      appToken,
      ziraatPng,
      "ziraat-bankkart.png",
    );
    assert.equal(ziraatOcr.bank_key, "ziraat");
    assert.equal(ziraatOcr.dark_theme_detected, false);
    assert.equal(ziraatOcr.fields.statement_debt_kurus.value, 1_245_075);
    assert.equal(ziraatOcr.fields.min_payment_kurus.value, 498_030);
    assert.equal(ziraatOcr.fields.unbilled_spending_kurus.value, 75_000);
    assert.equal(ziraatOcr.fields.total_limit_kurus.value, 8_000_000);
    assert.equal(ziraatOcr.fields.available_limit_kurus.value, 6_679_925);
    assert.equal(ziraatOcr.fields.statement_date.value, "2026-12-05");
    assert.equal(ziraatOcr.fields.due_date.value, "2026-12-15");
    assert.equal(ziraatOcr.validation_summary.zero_error_ready, true);
    assertValidPngDataUri(
      ziraatOcr.fields.statement_debt_kurus.crop_data_uri,
      "ziraat.statement_debt_kurus",
    );
    assertValidPngDataUri(
      ziraatOcr.fields.min_payment_kurus.crop_data_uri,
      "ziraat.min_payment_kurus",
    );
    const ziraatValues = new Set(
      Object.values(ziraatOcr.fields).map((f) => f.value),
    );
    assert.equal(
      ziraatValues.has(4_820_000),
      false,
      "Vadesiz Hesap Bakiyesi (48.200,00 TL) trap must NEVER be extracted",
    );
    assert.equal(
      ziraatValues.has(32_050),
      false,
      "Bankkart Lira (320,50 TL) trap must NEVER be extracted",
    );
    console.log(
      "[e2e] Check 5 PASS: RapidOCR parsed Garanti Dark OLED + Ziraat Bankkart (1245075/498030), zero traps, valid PNG proof crops.",
    );

    // Check 6: Card Save -> Statement -> Partial Payment -> Re-Scan Reconciliation -> Budget Plan -> Idempotent Sync
    console.log("[e2e] Check 6: Verifying Card -> Statement -> Partial Pay -> Reconcile -> Plan -> Idempotent Sync ...");
    const garantiCard = await apiJson(serverUrl, appToken, "POST", "/api/v1/cards", {
      bank_key: "garanti",
      card_alias: "Bonus Platinum",
      last4: "4411",
      total_limit_kurus: garantiOcr.fields.total_limit_kurus.value,
      available_limit_kurus: garantiOcr.fields.available_limit_kurus.value,
      statement_day: 5,
      due_day_offset: 10,
      monthly_interest_rate: 0.055,
    });
    const ziraatCard = await apiJson(serverUrl, appToken, "POST", "/api/v1/cards", {
      bank_key: "ziraat",
      card_alias: "Bankkart Combo",
      last4: "8822",
      total_limit_kurus: ziraatOcr.fields.total_limit_kurus.value,
      available_limit_kurus: ziraatOcr.fields.available_limit_kurus.value,
      statement_day: 5,
      due_day_offset: 10,
      monthly_interest_rate: 0.045,
    });

    const garantiStmt = await apiJson(serverUrl, appToken, "POST", "/api/v1/statements", {
      card_id: garantiCard.id,
      period_key: "2026-12",
      statement_date: garantiOcr.fields.statement_date.value,
      due_date: garantiOcr.fields.due_date.value,
      statement_debt_kurus: garantiOcr.fields.statement_debt_kurus.value,
      min_payment_kurus: garantiOcr.fields.min_payment_kurus.value,
      unbilled_spending_kurus: garantiOcr.fields.unbilled_spending_kurus.value,
    });
    const ziraatStmt = await apiJson(serverUrl, appToken, "POST", "/api/v1/statements", {
      card_id: ziraatCard.id,
      period_key: "2026-12",
      statement_date: ziraatOcr.fields.statement_date.value,
      due_date: ziraatOcr.fields.due_date.value,
      statement_debt_kurus: ziraatOcr.fields.statement_debt_kurus.value,
      min_payment_kurus: ziraatOcr.fields.min_payment_kurus.value,
      unbilled_spending_kurus: ziraatOcr.fields.unbilled_spending_kurus.value,
    });

    // Partial payment on Ziraat: 245.075 kurus -> remaining 1.000.000 kurus
    const partialPay = await apiJson(serverUrl, appToken, "POST", "/api/v1/payments", {
      card_id: ziraatCard.id,
      statement_id: ziraatStmt.id,
      amount_kurus: 245_075,
      note: "E2E partial payment",
    });
    assert.equal(partialPay.statement.paid_amount_kurus, 245_075);
    assert.equal(partialPay.statement.remaining_statement_debt_kurus, 1_000_000);
    assert.equal(partialPay.statement.remaining_min_payment_kurus, 252_955);
    assert.equal(partialPay.statement.status, "unpaid");

    // Re-scan reconciliation with sync_remaining -> ZERO double-counting
    const reconciled = await apiJson(serverUrl, appToken, "POST", "/api/v1/statements", {
      card_id: ziraatCard.id,
      period_key: "2026-12",
      statement_debt_kurus: 1_245_075,
      remaining_statement_debt_kurus: 1_000_000,
      reconcile_mode: "sync_remaining",
    });
    assert.equal(reconciled.id, ziraatStmt.id);
    assert.equal(reconciled.statement_debt_kurus, 1_245_075);
    assert.equal(reconciled.paid_amount_kurus, 245_075);
    assert.equal(reconciled.remaining_statement_debt_kurus, 1_000_000);
    assert.equal(reconciled.remaining_min_payment_kurus, 252_955);

    // Budget payment plan (Avalanche: total mins = 740_000 + 252_955 = 992_955; surplus = 507_045 -> Garanti)
    const plan = await apiJson(serverUrl, appToken, "POST", "/api/v1/plans/generate", {
      budget_kurus: 1_500_000,
      strategy: "avalanche",
    });
    assert.equal(plan.shortfall_kurus, 0);
    assert.equal(plan.total_required_min_kurus, 992_955);
    assert.equal(plan.total_allocated_kurus, 1_500_000);
    assert.ok(plan.allocations.every((a) => a.min_covered === true));
    const garantiAlloc = plan.allocations.find((a) => a.card_id === garantiCard.id);
    const ziraatAlloc = plan.allocations.find((a) => a.card_id === ziraatCard.id);
    assert.equal(garantiAlloc.allocated_extra_kurus, 507_045);
    assert.equal(ziraatAlloc.allocated_extra_kurus, 0);
    assert.ok(plan.total_interest_saved_kurus > 0);

    // Idempotent offline sync replay
    const syncPayload = {
      mutations: [
        {
          client_mutation_id: "e2e-sync-pay-garanti-1",
          mutation_type: "record_payment",
          payload: {
            card_id: garantiCard.id,
            statement_id: garantiStmt.id,
            amount_kurus: 100_000,
            note: "E2E idempotent sync payment",
          },
        },
      ],
    };
    const syncFirst = await apiJson(serverUrl, appToken, "POST", "/api/v1/sync", syncPayload);
    assert.equal(syncFirst.results[0].status, "applied");
    assert.equal(syncFirst.results[0].already_applied, false);
    assert.equal(syncFirst.results[0].result.statement.paid_amount_kurus, 100_000);
    assert.equal(syncFirst.snapshot.payments.length, 2);

    const syncReplay = await apiJson(serverUrl, appToken, "POST", "/api/v1/sync", syncPayload);
    assert.equal(syncReplay.results[0].status, "already_applied");
    assert.equal(syncReplay.results[0].already_applied, true);
    assert.equal(syncReplay.results[0].result.statement.paid_amount_kurus, 100_000);
    assert.equal(syncReplay.snapshot.payments.length, 2);

    console.log(
      "[e2e] Check 6 PASS: Reconciliation (zero double-counting), Avalanche plan, and idempotent sync verified.",
    );
    console.log("[e2e] ALL 6 LIVE END-TO-END CHECKS PASSED!");
  } finally {
    fs.rmSync(markerPath, { force: true });
    await stopServerProcess(serverProc);
    fs.rmSync(tempDataDir, { recursive: true, force: true });
  }
}

runE2e().catch((err) => {
  console.error(`[e2e] FAILED: ${err instanceof Error ? err.stack || err.message : String(err)}`);
  process.exitCode = 1;
});
