import { computeSha256Hex, normalizeSha256Hex } from "./sha256";
import type { ManifestFileEntry, PersistentFileStore } from "./storage";

export type FetchLike = (
  input: RequestInfo | URL,
  init?: RequestInit,
) => Promise<Response>;

export class Sha256MismatchError extends Error {
  readonly filePath: string;
  readonly expectedSha256: string;
  readonly actualSha256: string;

  constructor(
    filePath: string,
    expectedSha256: string,
    actualSha256: string,
  ) {
    super(
      `SHA-256 doğrulama hatası (${filePath}): beklenen ${expectedSha256}, hesaplanan ${actualSha256}`,
    );
    this.name = "Sha256MismatchError";
    this.filePath = filePath;
    this.expectedSha256 = expectedSha256;
    this.actualSha256 = actualSha256;
  }
}

export class DownloadHttpError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = "DownloadHttpError";
    this.status = status;
  }
}

export interface FileDownloadProgress {
  file: ManifestFileEntry;
  fileBytesDownloaded: number;
  fileTotalBytes: number;
  deltaBytes: number;
  speedBytesPerSec: number;
}

export interface DownloadFileResult {
  entry: ManifestFileEntry;
  bytes: Uint8Array;
  downloadedBytes: number;
  resumedFromOffset: number;
}

export interface ResumableRangeDownloaderOptions {
  serverUrl: string;
  authToken: string;
  store: PersistentFileStore;
  fetchImpl?: FetchLike;
}

function normalizeServerUrl(raw: string): string {
  return raw.trim().replace(/\/+$/, "");
}

function containsApkReference(value: string): boolean {
  const lower = value.trim().toLowerCase().replace(/\\/g, "/");
  return lower.endsWith(".apk") || lower.includes(".apk/") || lower.includes(".apk?");
}

export function resolvePackageUrl(serverUrl: string, fileUrl: string): string {
  const trimmed = fileUrl.trim();
  if (!trimmed || containsApkReference(trimmed)) {
    throw new Error(`Geçersiz veya yasaklı paket URL'si: ${fileUrl}`);
  }
  const base = normalizeServerUrl(serverUrl);
  if (/^https?:\/\//i.test(trimmed)) {
    const baseParsed = new URL(base);
    const targetParsed = new URL(trimmed);
    if (baseParsed.origin !== targetParsed.origin) {
      throw new Error(
        `Üçüncü parti indirme adresi reddedildi: ${targetParsed.origin}`,
      );
    }
    return targetParsed.toString();
  }
  const rel = trimmed.startsWith("/") ? trimmed : `/${trimmed}`;
  return `${base}${rel}`;
}

function parseContentRangeStart(headerValue: string | null): number | null {
  if (!headerValue) {
    return null;
  }
  const match = /^bytes\s+(\d+)-(\d+)\/(\d+|\*)$/i.exec(headerValue.trim());
  if (!match) {
    return null;
  }
  return Number(match[1]);
}

class SpeedTracker {
  private readonly samples: Array<{ atMs: number; bytes: number }> = [];
  private readonly windowMs = 2000;

  record(bytes: number, nowMs = Date.now()): number {
    if (bytes > 0) {
      this.samples.push({ atMs: nowMs, bytes });
    }
    const cutoff = nowMs - this.windowMs;
    while (this.samples.length > 1 && this.samples[0].atMs < cutoff) {
      this.samples.shift();
    }
    if (this.samples.length === 0) {
      return 0;
    }
    let totalBytes = 0;
    for (const sample of this.samples) {
      totalBytes += sample.bytes;
    }
    const spanMs = Math.max(25, nowMs - this.samples[0].atMs);
    const rate = (totalBytes * 1000) / spanMs;
    return Number.isFinite(rate) ? rate : 0;
  }
}

export class ResumableRangeDownloader {
  private serverUrl: string;
  private authToken: string;
  private readonly store: PersistentFileStore;
  private readonly fetchImpl: FetchLike;

  constructor(options: ResumableRangeDownloaderOptions) {
    this.serverUrl = normalizeServerUrl(options.serverUrl);
    this.authToken = options.authToken.trim();
    this.store = options.store;
    this.fetchImpl =
      options.fetchImpl ??
      ((input, init) => globalThis.fetch(input, init));
  }

  updateConfig(serverUrl: string, authToken: string): void {
    this.serverUrl = normalizeServerUrl(serverUrl);
    this.authToken = authToken.trim();
  }

  async downloadFile(
    entry: ManifestFileEntry,
    onProgress?: (progress: FileDownloadProgress) => void,
    signal?: AbortSignal,
  ): Promise<DownloadFileResult> {
    if (containsApkReference(entry.path) || containsApkReference(entry.url)) {
      throw new Error(`Yasaklı .apk dosyası reddedildi: ${entry.path}`);
    }

    const expectedHash = normalizeSha256Hex(entry.sha256);
    const url = resolvePackageUrl(this.serverUrl, entry.url);
    const speedTracker = new SpeedTracker();

    // Inspect any existing partial chunk persisted on OPFS / IndexedDB
    let existingPartial = await this.store.readPartial(expectedHash);
    if (existingPartial) {
      if (entry.size > 0 && existingPartial.byteLength === entry.size) {
        const partialHash = await computeSha256Hex(existingPartial);
        if (partialHash === expectedHash) {
          await this.store.writeBlob(expectedHash, existingPartial);
          await this.store.deletePartial(expectedHash);
          onProgress?.({
            file: entry,
            fileBytesDownloaded: entry.size,
            fileTotalBytes: entry.size,
            deltaBytes: 0,
            speedBytesPerSec: 0,
          });
          return {
            entry,
            bytes: existingPartial,
            downloadedBytes: 0,
            resumedFromOffset: entry.size,
          };
        }
        await this.store.deletePartial(expectedHash);
        existingPartial = null;
      } else if (
        entry.size >= 0 &&
        existingPartial.byteLength > entry.size
      ) {
        await this.store.deletePartial(expectedHash);
        existingPartial = null;
      }
    }

    let offset = existingPartial ? existingPartial.byteLength : 0;
    let downloadedThisRun = 0;

    for (let attempt = 0; attempt < 2; attempt += 1) {
      const headers: Record<string, string> = {
        "Cache-Control": "no-store",
      };
      if (this.authToken) {
        headers["X-Auth-Token"] = this.authToken;
      }
      if (offset > 0) {
        headers["Range"] = `bytes=${offset}-`;
      }

      const response = await this.fetchImpl(url, {
        method: "GET",
        cache: "no-store",
        headers,
        signal,
      });

      if (response.status === 416) {
        await this.store.deletePartial(expectedHash);
        offset = 0;
        downloadedThisRun = 0;
        if (attempt === 0) {
          continue;
        }
        throw new DownloadHttpError(
          416,
          `HTTP 416 Aralık Hatası (${entry.path})`,
        );
      }

      if (!response.ok && response.status !== 206) {
        throw new DownloadHttpError(
          response.status,
          `HTTP ${response.status} indirilemedi (${entry.path})`,
        );
      }

      const serverHeaderHash = response.headers.get("X-Content-SHA256");
      if (
        serverHeaderHash &&
        serverHeaderHash.trim().toLowerCase() !== expectedHash
      ) {
        await this.store.deletePartial(expectedHash);
        throw new Sha256MismatchError(
          entry.path,
          expectedHash,
          serverHeaderHash.trim().toLowerCase(),
        );
      }

      if (response.status === 200 && offset > 0) {
        await this.store.deletePartial(expectedHash);
        offset = 0;
        downloadedThisRun = 0;
      } else if (response.status === 206) {
        const rangeStart = parseContentRangeStart(
          response.headers.get("Content-Range"),
        );
        if (rangeStart !== null && rangeStart !== offset) {
          await this.store.deletePartial(expectedHash);
          offset = 0;
          downloadedThisRun = 0;
          if (attempt === 0) {
            continue;
          }
          throw new DownloadHttpError(
            206,
            `Uyumsuz Content-Range başlangıcı (${rangeStart})`,
          );
        }
      }

      const initialOffset = offset;
      const emitChunk = async (chunk: Uint8Array) => {
        if (chunk.byteLength === 0) {
          return;
        }
        await this.store.appendPartial(expectedHash, chunk);
        downloadedThisRun += chunk.byteLength;
        const totalForFile = initialOffset + downloadedThisRun;
        const speed = speedTracker.record(chunk.byteLength);
        onProgress?.({
          file: entry,
          fileBytesDownloaded: totalForFile,
          fileTotalBytes: entry.size,
          deltaBytes: chunk.byteLength,
          speedBytesPerSec: speed,
        });
      };

      if (response.body && typeof response.body.getReader === "function") {
        const reader = response.body.getReader();
        while (true) {
          const { done, value } = await reader.read();
          if (done) {
            break;
          }
          if (value && value.byteLength > 0) {
            await emitChunk(value);
          }
        }
      } else {
        const buf = await response.arrayBuffer();
        await emitChunk(new Uint8Array(buf));
      }

      const assembled =
        (await this.store.readPartial(expectedHash)) ?? new Uint8Array(0);

      if (assembled.byteLength !== entry.size) {
        await this.store.deletePartial(expectedHash);
        const computed = await computeSha256Hex(assembled);
        throw new Sha256MismatchError(entry.path, expectedHash, computed);
      }

      const actualHash = await computeSha256Hex(assembled);
      if (actualHash !== expectedHash) {
        await this.store.deletePartial(expectedHash);
        throw new Sha256MismatchError(entry.path, expectedHash, actualHash);
      }

      await this.store.writeBlob(expectedHash, assembled);
      await this.store.deletePartial(expectedHash);

      return {
        entry,
        bytes: assembled,
        downloadedBytes: downloadedThisRun,
        resumedFromOffset: initialOffset,
      };
    }

    throw new DownloadHttpError(500, `İndirme tamamlanamadı (${entry.path})`);
  }
}
