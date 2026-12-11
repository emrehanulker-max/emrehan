import { normalizeSha256Hex } from "./sha256";

export type StorageBackend = "opfs" | "indexeddb";

export interface ManifestFileEntry {
  path: string;
  url: string;
  sha256: string;
  size: number;
  mimeType: string;
}

export interface WebPlatformManifest {
  entryHtml: string;
  entryPoint?: string | null;
  stylesheets: string[];
  files: ManifestFileEntry[];
}

export interface UpdateManifest {
  schemaVersion: 1;
  version: string;
  buildNumber: number;
  releasedAt: string;
  releaseHash: string;
  minNativeShellVersion: string;
  releaseNotes: string;
  platforms: {
    ios?: unknown;
    web?: WebPlatformManifest;
  };
}

export interface ShellConfig {
  serverUrl: string;
  authToken: string;
}

export interface PersistentFileStore {
  readonly backend: StorageBackend;
  hasBlob(sha256: string): Promise<boolean>;
  readBlob(sha256: string): Promise<Uint8Array | null>;
  writeBlob(sha256: string, bytes: Uint8Array): Promise<void>;
  readPartial(sha256: string): Promise<Uint8Array | null>;
  appendPartial(sha256: string, bytes: Uint8Array): Promise<void>;
  deletePartial(sha256: string): Promise<void>;
  getActiveManifest(): Promise<UpdateManifest | null>;
  setActiveManifest(manifest: UpdateManifest): Promise<void>;
  getConfig(): Promise<ShellConfig | null>;
  setConfig(cfg: ShellConfig): Promise<void>;
}

export interface CreatePersistentStoreOptions {
  isSecureContext?: boolean;
  getDirectory?: () => Promise<FileSystemDirectoryHandle>;
  indexedDbFactory?: IDBFactory;
  dbName?: string;
}

const DEFAULT_DB_NAME = "kartpilot-live-shell-fs";
const DB_VERSION = 1;
const STORE_BLOBS = "blobs";
const STORE_PARTIALS = "partials";
const STORE_META = "meta";
const META_ACTIVE_MANIFEST_KEY = "activeManifest";
const META_SHELL_CONFIG_KEY = "shellConfig";

function toCleanArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy.buffer;
}

function toUint8Array(value: unknown): Uint8Array | null {
  if (value == null) {
    return null;
  }
  if (value instanceof Uint8Array) {
    return new Uint8Array(value);
  }
  if (ArrayBuffer.isView(value)) {
    const view = new Uint8Array(
      value.buffer,
      value.byteOffset,
      value.byteLength,
    );
    return new Uint8Array(view);
  }
  const tag = Object.prototype.toString.call(value);
  if (value instanceof ArrayBuffer || tag === "[object ArrayBuffer]") {
    return new Uint8Array(value as ArrayBuffer);
  }
  if (tag === "[object Uint8Array]") {
    return new Uint8Array(value as Uint8Array);
  }
  return null;
}

function isNotFoundError(err: unknown): boolean {
  if (err instanceof DOMException) {
    return err.name === "NotFoundError";
  }
  return (
    typeof err === "object" &&
    err !== null &&
    "name" in err &&
    (err as { name?: unknown }).name === "NotFoundError"
  );
}

class OpfsFileStore implements PersistentFileStore {
  readonly backend: StorageBackend = "opfs";

  constructor(
    private readonly blobsDir: FileSystemDirectoryHandle,
    private readonly partialsDir: FileSystemDirectoryHandle,
    private readonly metaDir: FileSystemDirectoryHandle,
  ) {}

  static async create(
    getDirectory: () => Promise<FileSystemDirectoryHandle>,
  ): Promise<OpfsFileStore> {
    const root = await getDirectory();
    const shellDir = await root.getDirectoryHandle(DEFAULT_DB_NAME, {
      create: true,
    });
    const blobsDir = await shellDir.getDirectoryHandle(STORE_BLOBS, {
      create: true,
    });
    const partialsDir = await shellDir.getDirectoryHandle(STORE_PARTIALS, {
      create: true,
    });
    const metaDir = await shellDir.getDirectoryHandle(STORE_META, {
      create: true,
    });

    // Probe createWritable support before committing to OPFS
    const probeHandle = await metaDir.getFileHandle(".probe", { create: true });
    const writable = await probeHandle.createWritable();
    await writable.close();
    await metaDir.removeEntry(".probe");

    return new OpfsFileStore(blobsDir, partialsDir, metaDir);
  }

  async hasBlob(sha256: string): Promise<boolean> {
    const key = normalizeSha256Hex(sha256);
    try {
      await this.blobsDir.getFileHandle(key, { create: false });
      return true;
    } catch (err) {
      if (isNotFoundError(err)) {
        return false;
      }
      throw err;
    }
  }

  async readBlob(sha256: string): Promise<Uint8Array | null> {
    const key = normalizeSha256Hex(sha256);
    return this.readBytesFromDir(this.blobsDir, key);
  }

  async writeBlob(sha256: string, bytes: Uint8Array): Promise<void> {
    const key = normalizeSha256Hex(sha256);
    const handle = await this.blobsDir.getFileHandle(key, { create: true });
    const writable = await handle.createWritable({ keepExistingData: false });
    await writable.write(toCleanArrayBuffer(bytes));
    await writable.close();
  }

  async readPartial(sha256: string): Promise<Uint8Array | null> {
    const key = `${normalizeSha256Hex(sha256)}.part`;
    return this.readBytesFromDir(this.partialsDir, key);
  }

  async appendPartial(sha256: string, bytes: Uint8Array): Promise<void> {
    if (bytes.byteLength === 0) {
      return;
    }
    const key = `${normalizeSha256Hex(sha256)}.part`;
    const handle = await this.partialsDir.getFileHandle(key, { create: true });
    const existing = await handle.getFile();
    const writable = await handle.createWritable({ keepExistingData: true });
    await writable.write({
      type: "write",
      position: existing.size,
      data: toCleanArrayBuffer(bytes),
    });
    await writable.close();
  }

  async deletePartial(sha256: string): Promise<void> {
    const key = `${normalizeSha256Hex(sha256)}.part`;
    try {
      await this.partialsDir.removeEntry(key);
    } catch (err) {
      if (!isNotFoundError(err)) {
        throw err;
      }
    }
  }

  async getActiveManifest(): Promise<UpdateManifest | null> {
    return this.readJsonFromMeta<UpdateManifest>(`${META_ACTIVE_MANIFEST_KEY}.json`);
  }

  async setActiveManifest(manifest: UpdateManifest): Promise<void> {
    await this.writeJsonToMeta(`${META_ACTIVE_MANIFEST_KEY}.json`, manifest);
  }

  async getConfig(): Promise<ShellConfig | null> {
    return this.readJsonFromMeta<ShellConfig>(`${META_SHELL_CONFIG_KEY}.json`);
  }

  async setConfig(cfg: ShellConfig): Promise<void> {
    await this.writeJsonToMeta(`${META_SHELL_CONFIG_KEY}.json`, cfg);
  }

  private async readBytesFromDir(
    dir: FileSystemDirectoryHandle,
    name: string,
  ): Promise<Uint8Array | null> {
    try {
      const handle = await dir.getFileHandle(name, { create: false });
      const file = await handle.getFile();
      const buffer = await file.arrayBuffer();
      return new Uint8Array(buffer);
    } catch (err) {
      if (isNotFoundError(err)) {
        return null;
      }
      throw err;
    }
  }

  private async readJsonFromMeta<T>(filename: string): Promise<T | null> {
    try {
      const handle = await this.metaDir.getFileHandle(filename, { create: false });
      const file = await handle.getFile();
      const text = await file.text();
      if (!text.trim()) {
        return null;
      }
      return JSON.parse(text) as T;
    } catch {
      return null;
    }
  }

  private async writeJsonToMeta(filename: string, value: unknown): Promise<void> {
    const handle = await this.metaDir.getFileHandle(filename, { create: true });
    const writable = await handle.createWritable({ keepExistingData: false });
    await writable.write(JSON.stringify(value));
    await writable.close();
  }
}

function idbRequest<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () =>
      reject(request.error ?? new Error("IndexedDB request failed"));
  });
}

function idbTransactionDone(tx: IDBTransaction): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () =>
      reject(tx.error ?? new Error("IndexedDB transaction failed"));
    tx.onabort = () =>
      reject(tx.error ?? new Error("IndexedDB transaction aborted"));
  });
}

class IndexedDbFileStore implements PersistentFileStore {
  readonly backend: StorageBackend = "indexeddb";

  constructor(private readonly db: IDBDatabase) {}

  static async create(
    factory: IDBFactory,
    dbName: string,
  ): Promise<IndexedDbFileStore> {
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const req = factory.open(dbName, DB_VERSION);
      req.onupgradeneeded = () => {
        const database = req.result;
        if (!database.objectStoreNames.contains(STORE_BLOBS)) {
          database.createObjectStore(STORE_BLOBS);
        }
        if (!database.objectStoreNames.contains(STORE_PARTIALS)) {
          database.createObjectStore(STORE_PARTIALS);
        }
        if (!database.objectStoreNames.contains(STORE_META)) {
          database.createObjectStore(STORE_META);
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () =>
        reject(req.error ?? new Error("Unable to open IndexedDB"));
    });

    return new IndexedDbFileStore(db);
  }

  async hasBlob(sha256: string): Promise<boolean> {
    const key = normalizeSha256Hex(sha256);
    const tx = this.db.transaction(STORE_BLOBS, "readonly");
    const count = await idbRequest(tx.objectStore(STORE_BLOBS).count(key));
    await idbTransactionDone(tx);
    return count > 0;
  }

  async readBlob(sha256: string): Promise<Uint8Array | null> {
    const key = normalizeSha256Hex(sha256);
    const tx = this.db.transaction(STORE_BLOBS, "readonly");
    const raw = await idbRequest<unknown>(tx.objectStore(STORE_BLOBS).get(key));
    await idbTransactionDone(tx);
    return toUint8Array(raw);
  }

  async writeBlob(sha256: string, bytes: Uint8Array): Promise<void> {
    const key = normalizeSha256Hex(sha256);
    const tx = this.db.transaction(STORE_BLOBS, "readwrite");
    tx.objectStore(STORE_BLOBS).put(toCleanArrayBuffer(bytes), key);
    await idbTransactionDone(tx);
  }

  async readPartial(sha256: string): Promise<Uint8Array | null> {
    const key = normalizeSha256Hex(sha256);
    const tx = this.db.transaction(STORE_PARTIALS, "readonly");
    const raw = await idbRequest<unknown>(
      tx.objectStore(STORE_PARTIALS).get(key),
    );
    await idbTransactionDone(tx);
    return toUint8Array(raw);
  }

  async appendPartial(sha256: string, bytes: Uint8Array): Promise<void> {
    if (bytes.byteLength === 0) {
      return;
    }
    const key = normalizeSha256Hex(sha256);
    const tx = this.db.transaction(STORE_PARTIALS, "readwrite");
    const store = tx.objectStore(STORE_PARTIALS);
    const existingRaw = await idbRequest<unknown>(store.get(key));
    const existing = toUint8Array(existingRaw);
    if (!existing || existing.byteLength === 0) {
      store.put(toCleanArrayBuffer(bytes), key);
    } else {
      const merged = new Uint8Array(existing.byteLength + bytes.byteLength);
      merged.set(existing, 0);
      merged.set(bytes, existing.byteLength);
      store.put(merged.buffer, key);
    }
    await idbTransactionDone(tx);
  }

  async deletePartial(sha256: string): Promise<void> {
    const key = normalizeSha256Hex(sha256);
    const tx = this.db.transaction(STORE_PARTIALS, "readwrite");
    tx.objectStore(STORE_PARTIALS).delete(key);
    await idbTransactionDone(tx);
  }

  async getActiveManifest(): Promise<UpdateManifest | null> {
    const tx = this.db.transaction(STORE_META, "readonly");
    const value = await idbRequest<UpdateManifest | undefined>(
      tx.objectStore(STORE_META).get(META_ACTIVE_MANIFEST_KEY),
    );
    await idbTransactionDone(tx);
    return value ?? null;
  }

  async setActiveManifest(manifest: UpdateManifest): Promise<void> {
    const tx = this.db.transaction(STORE_META, "readwrite");
    tx.objectStore(STORE_META).put(manifest, META_ACTIVE_MANIFEST_KEY);
    await idbTransactionDone(tx);
  }

  async getConfig(): Promise<ShellConfig | null> {
    const tx = this.db.transaction(STORE_META, "readonly");
    const value = await idbRequest<ShellConfig | undefined>(
      tx.objectStore(STORE_META).get(META_SHELL_CONFIG_KEY),
    );
    await idbTransactionDone(tx);
    return value ?? null;
  }

  async setConfig(cfg: ShellConfig): Promise<void> {
    const tx = this.db.transaction(STORE_META, "readwrite");
    tx.objectStore(STORE_META).put(cfg, META_SHELL_CONFIG_KEY);
    await idbTransactionDone(tx);
  }
}

/**
 * Create the local persistent bundle store:
 * - Uses OPFS when running inside a Secure Context (`https://` or `localhost`)
 *   with functional `navigator.storage.getDirectory()`.
 * - Falls back automatically to IndexedDB (`kartpilot-live-shell-fs`) when
 *   `isSecureContext === false` (plain Raspberry Pi 4 LAN HTTP) or OPFS fails.
 */
export async function createPersistentStore(
  options?: CreatePersistentStoreOptions,
): Promise<PersistentFileStore> {
  const secureContext =
    options?.isSecureContext ??
    (typeof globalThis.isSecureContext === "boolean"
      ? globalThis.isSecureContext
      : false);

  const getDirectory =
    options && "getDirectory" in options
      ? options.getDirectory
      : typeof navigator !== "undefined" &&
          navigator.storage &&
          typeof navigator.storage.getDirectory === "function"
        ? () => navigator.storage.getDirectory()
        : undefined;

  if (secureContext && typeof getDirectory === "function") {
    try {
      return await OpfsFileStore.create(getDirectory);
    } catch {
      // Automatically fall back to IndexedDB without throwing
    }
  }

  const factory = options?.indexedDbFactory ?? globalThis.indexedDB;
  if (!factory) {
    throw new Error(
      "Tarayıcıda kalıcı depolama (OPFS veya IndexedDB) kullanılamıyor.",
    );
  }

  return IndexedDbFileStore.create(factory, options?.dbName ?? DEFAULT_DB_NAME);
}
