import { DEFAULT_FINANCE_RULES } from "../domain/financeEngine";
import type {
  Card,
  FinanceRules,
  Payment,
  Statement,
  SyncMutation,
  SyncMutationResult,
  SyncMutationType,
  SyncSnapshot,
} from "../domain/types";
import type { KartPilotApiClient } from "./apiClient";

export interface KeyValueStorage {
  getItem(key: string): Promise<string | null>;
  setItem(key: string, value: string): Promise<void>;
  removeItem(key: string): Promise<void>;
}

export class MemoryStorage implements KeyValueStorage {
  private readonly map = new Map<string, string>();

  async getItem(key: string): Promise<string | null> {
    return this.map.get(key) ?? null;
  }

  async setItem(key: string, value: string): Promise<void> {
    this.map.set(key, value);
  }

  async removeItem(key: string): Promise<void> {
    this.map.delete(key);
  }
}

export class LocalStorageAdapter implements KeyValueStorage {
  private readonly fallback = new MemoryStorage();

  async getItem(key: string): Promise<string | null> {
    try {
      return globalThis.localStorage.getItem(key);
    } catch {
      return this.fallback.getItem(key);
    }
  }

  async setItem(key: string, value: string): Promise<void> {
    try {
      globalThis.localStorage.setItem(key, value);
    } catch {
      await this.fallback.setItem(key, value);
    }
  }

  async removeItem(key: string): Promise<void> {
    try {
      globalThis.localStorage.removeItem(key);
    } catch {
      await this.fallback.removeItem(key);
    }
  }
}

export function createAsyncStorageAdapter(
  asyncStorage: KeyValueStorage,
): KeyValueStorage {
  return {
    getItem: (key: string) => asyncStorage.getItem(key),
    setItem: (key: string, value: string) => asyncStorage.setItem(key, value),
    removeItem: (key: string) => asyncStorage.removeItem(key),
  };
}

class LazyReactNativeAsyncStorageAdapter implements KeyValueStorage {
  private resolved: KeyValueStorage | null = null;
  private readonly fallback = new MemoryStorage();

  private async getImpl(): Promise<KeyValueStorage> {
    if (this.resolved !== null) {
      return this.resolved;
    }
    try {
      const mod = await import("@react-native-async-storage/async-storage");
      const storage = mod.default;
      if (storage && typeof storage.getItem === "function") {
        this.resolved = createAsyncStorageAdapter(storage);
        return this.resolved;
      }
    } catch {
      // Fallback safely when native AsyncStorage is unavailable
    }
    this.resolved = this.fallback;
    return this.resolved;
  }

  async getItem(key: string): Promise<string | null> {
    return (await this.getImpl()).getItem(key);
  }

  async setItem(key: string, value: string): Promise<void> {
    await (await this.getImpl()).setItem(key, value);
  }

  async removeItem(key: string): Promise<void> {
    await (await this.getImpl()).removeItem(key);
  }
}

export function createDefaultStorage(): KeyValueStorage {
  const isReactNative =
    typeof navigator !== "undefined" && navigator.product === "ReactNative";
  if (isReactNative) {
    return new LazyReactNativeAsyncStorageAdapter();
  }
  if (typeof globalThis.localStorage !== "undefined") {
    return new LocalStorageAdapter();
  }
  return new MemoryStorage();
}

export interface OfflineSnapshot {
  cards: Card[];
  statements: Statement[];
  payments: Payment[];
  financeRules: FinanceRules;
  lastSyncedAt: string | null;
}

export interface FlushQueueResult {
  flushed: boolean;
  appliedCount: number;
  alreadyAppliedCount: number;
  failedCount: number;
  remainingCount: number;
  results: SyncMutationResult[];
  snapshot: OfflineSnapshot;
  error?: string;
}

function createEmptySnapshot(): OfflineSnapshot {
  return {
    cards: [],
    statements: [],
    payments: [],
    financeRules: { ...DEFAULT_FINANCE_RULES },
    lastSyncedAt: null,
  };
}

let mutationCounter = 0;

function generateMutationId(): string {
  const cryptoObj = globalThis.crypto;
  if (cryptoObj && typeof cryptoObj.randomUUID === "function") {
    return cryptoObj.randomUUID();
  }
  mutationCounter += 1;
  const rand = Math.floor(Math.random() * 0xffffffff)
    .toString(16)
    .padStart(8, "0");
  return `mut-${Date.now().toString(36)}-${mutationCounter.toString(36)}-${rand}`;
}

export class OfflineSyncStore {
  private readonly storage: KeyValueStorage;
  private readonly snapshotKey: string;
  private readonly queueKey: string;
  private inFlightFlush: Promise<FlushQueueResult> | null = null;
  private queueWriteChain: Promise<void> = Promise.resolve();

  private withQueueWriteLock<T>(op: () => Promise<T>): Promise<T> {
    const run = this.queueWriteChain.then(op, op);
    this.queueWriteChain = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  constructor(
    storage: KeyValueStorage = createDefaultStorage(),
    namespace = "kartpilot.offline.v1",
  ) {
    this.storage = storage;
    this.snapshotKey = `${namespace}.snapshot`;
    this.queueKey = `${namespace}.queue`;
  }

  async loadSnapshot(): Promise<OfflineSnapshot> {
    const raw = await this.storage.getItem(this.snapshotKey);
    if (!raw) {
      return createEmptySnapshot();
    }
    try {
      const parsed = JSON.parse(raw) as Partial<OfflineSnapshot>;
      return {
        cards: Array.isArray(parsed.cards) ? parsed.cards : [],
        statements: Array.isArray(parsed.statements) ? parsed.statements : [],
        payments: Array.isArray(parsed.payments) ? parsed.payments : [],
        financeRules: parsed.financeRules
          ? { ...DEFAULT_FINANCE_RULES, ...parsed.financeRules }
          : { ...DEFAULT_FINANCE_RULES },
        lastSyncedAt:
          typeof parsed.lastSyncedAt === "string" ? parsed.lastSyncedAt : null,
      };
    } catch {
      return createEmptySnapshot();
    }
  }

  async saveSnapshot(
    patch: Partial<OfflineSnapshot>,
  ): Promise<OfflineSnapshot> {
    const current = await this.loadSnapshot();
    const next: OfflineSnapshot = {
      cards: patch.cards ?? current.cards,
      statements: patch.statements ?? current.statements,
      payments: patch.payments ?? current.payments,
      financeRules: patch.financeRules
        ? { ...DEFAULT_FINANCE_RULES, ...patch.financeRules }
        : current.financeRules,
      lastSyncedAt:
        patch.lastSyncedAt !== undefined
          ? patch.lastSyncedAt
          : current.lastSyncedAt,
    };
    await this.storage.setItem(this.snapshotKey, JSON.stringify(next));
    return next;
  }

  async updateFromServerSnapshot(
    serverSnapshot: SyncSnapshot,
  ): Promise<OfflineSnapshot> {
    return this.saveSnapshot({
      cards: serverSnapshot.cards,
      statements: serverSnapshot.statements,
      payments: serverSnapshot.payments,
      financeRules: serverSnapshot.finance_rules,
      lastSyncedAt: serverSnapshot.server_time,
    });
  }

  async getPendingMutations(): Promise<SyncMutation[]> {
    const raw = await this.storage.getItem(this.queueKey);
    if (!raw) {
      return [];
    }
    try {
      const parsed = JSON.parse(raw) as unknown;
      return Array.isArray(parsed) ? (parsed as SyncMutation[]) : [];
    } catch {
      return [];
    }
  }

  async enqueueMutation(
    mutationType: SyncMutationType,
    payload: Record<string, unknown>,
    clientMutationId?: string,
  ): Promise<SyncMutation> {
    const mutation: SyncMutation = {
      client_mutation_id:
        clientMutationId && clientMutationId.trim().length > 0
          ? clientMutationId.trim()
          : generateMutationId(),
      mutation_type: mutationType,
      payload,
      created_at: new Date().toISOString(),
    };
    return this.withQueueWriteLock(async () => {
      const queue = await this.getPendingMutations();
      queue.push(mutation);
      await this.storage.setItem(this.queueKey, JSON.stringify(queue));
      return mutation;
    });
  }

  async flushQueue(
    client: Pick<KartPilotApiClient, "syncMutations">,
  ): Promise<FlushQueueResult> {
    if (this.inFlightFlush !== null) {
      return this.inFlightFlush;
    }

    const promise = this.executeFlush(client);
    this.inFlightFlush = promise;
    try {
      return await promise;
    } finally {
      this.inFlightFlush = null;
    }
  }

  private async executeFlush(
    client: Pick<KartPilotApiClient, "syncMutations">,
  ): Promise<FlushQueueResult> {
    const pending = await this.getPendingMutations();
    if (pending.length === 0) {
      return {
        flushed: true,
        appliedCount: 0,
        alreadyAppliedCount: 0,
        failedCount: 0,
        remainingCount: 0,
        results: [],
        snapshot: await this.loadSnapshot(),
      };
    }

    let response;
    try {
      response = await client.syncMutations(pending);
    } catch (err) {
      const message =
        err instanceof Error ? err.message : "Senkronizasyon başarısız oldu";
      return {
        flushed: false,
        appliedCount: 0,
        alreadyAppliedCount: 0,
        failedCount: pending.length,
        remainingCount: pending.length,
        results: [],
        snapshot: await this.loadSnapshot(),
        error: message,
      };
    }

    const settledIds = new Set<string>();
    let appliedCount = 0;
    let alreadyAppliedCount = 0;
    let failedCount = 0;

    for (const res of response.results) {
      if (res.status === "applied") {
        settledIds.add(res.client_mutation_id);
        appliedCount += 1;
      } else if (res.status === "already_applied") {
        settledIds.add(res.client_mutation_id);
        alreadyAppliedCount += 1;
      } else {
        failedCount += 1;
      }
    }

    const remaining = await this.withQueueWriteLock(async () => {
      // Re-read queue so mutations enqueued while syncMutations was in flight are preserved
      const latestQueue = await this.getPendingMutations();
      const nextRemaining = latestQueue.filter(
        (item) => !settledIds.has(item.client_mutation_id),
      );
      await this.storage.setItem(this.queueKey, JSON.stringify(nextRemaining));
      return nextRemaining;
    });

    const updatedSnapshot = await this.updateFromServerSnapshot(
      response.snapshot,
    );

    return {
      flushed: true,
      appliedCount,
      alreadyAppliedCount,
      failedCount,
      remainingCount: remaining.length,
      results: response.results,
      snapshot: updatedSnapshot,
    };
  }

  async clearQueue(): Promise<void> {
    await this.withQueueWriteLock(() => this.storage.removeItem(this.queueKey));
  }

  async clearAll(): Promise<void> {
    await this.storage.removeItem(this.snapshotKey);
    await this.clearQueue();
  }
}
