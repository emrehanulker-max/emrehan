import type {
  BankKey,
  Card,
  CardCreateInput,
  CardPatchInput,
  DashboardSummary,
  FinanceRules,
  InterestSimulation,
  OcrAnalysisResponse,
  OcrTextBlock,
  Payment,
  PaymentCreateInput,
  PaymentPlanResult,
  PaymentStrategy,
  RecordPaymentResponse,
  SettingsResponse,
  Statement,
  StatementUpsertInput,
  SyncMutation,
  SyncResponse,
  UpdateManifest,
} from "../domain/types";

export type FetchLike = (
  input: RequestInfo | URL,
  init?: RequestInit,
) => Promise<Response>;

export interface KartPilotApiClientConfig {
  serverUrl: string;
  authToken: string;
  timeoutMs?: number;
  fetchImpl?: FetchLike;
}

export interface NativeScreenshotFile {
  uri: string;
  name?: string;
  type?: string;
}

export type ScreenshotUploadItem = Blob | NativeScreenshotFile;

export interface AnalyzeScreenshotsInput {
  images: readonly ScreenshotUploadItem[];
  card_id?: string | null;
  hint_bank?: BankKey | null;
  ios_vision_blocks?: readonly OcrTextBlock[] | null;
  timeoutMs?: number;
}

export interface HealthResponse {
  status: string;
  service: string;
  version: string;
}

export class ApiError extends Error {
  readonly status: number;
  readonly detail: string;
  readonly isNetworkError: boolean;
  readonly isTimeout: boolean;

  constructor(
    status: number,
    detail: string,
    options?: { isNetworkError?: boolean; isTimeout?: boolean },
  ) {
    super(detail);
    this.name = "ApiError";
    this.status = status;
    this.detail = detail;
    this.isNetworkError = options?.isNetworkError ?? false;
    this.isTimeout = options?.isTimeout ?? false;
  }
}

/**
 * Return true when an error indicates transport/reachability failure rather than
 * an authoritative HTTP validation/application error from the Pi 4 server.
 */
export function isNetworkLikeError(err: unknown): boolean {
  if (err instanceof ApiError) {
    return err.isNetworkError || err.isTimeout || err.status === 0;
  }
  if (err instanceof TypeError) {
    return true;
  }
  if (
    typeof err === "object" &&
    err !== null &&
    "isNetworkError" in err &&
    Boolean((err as { isNetworkError?: unknown }).isNetworkError)
  ) {
    return true;
  }
  return false;
}

function normalizeServerUrl(url: string): string {
  return url.trim().replace(/\/+$/, "");
}

function buildQueryString(
  entries: ReadonlyArray<readonly [string, string | undefined]>,
): string {
  const parts: string[] = [];
  for (const [key, val] of entries) {
    if (val !== undefined && val !== "") {
      parts.push(`${encodeURIComponent(key)}=${encodeURIComponent(val)}`);
    }
  }
  return parts.join("&");
}

function isBlobLike(item: ScreenshotUploadItem): item is Blob {
  return typeof Blob !== "undefined" && item instanceof Blob;
}

async function extractErrorDetail(response: Response): Promise<string> {
  let text = "";
  try {
    text = await response.text();
  } catch {
    return response.statusText || `HTTP ${response.status}`;
  }

  if (!text) {
    return response.statusText || `HTTP ${response.status}`;
  }

  try {
    const parsed: unknown = JSON.parse(text);
    if (
      typeof parsed === "object" &&
      parsed !== null &&
      "detail" in parsed &&
      typeof (parsed as { detail: unknown }).detail === "string"
    ) {
      return (parsed as { detail: string }).detail;
    }
    if (
      typeof parsed === "object" &&
      parsed !== null &&
      "detail" in parsed
    ) {
      return JSON.stringify((parsed as { detail: unknown }).detail);
    }
  } catch {
    // Response is plain text rather than JSON
  }

  return text;
}

export class KartPilotApiClient {
  private baseUrl: string;
  private token: string;
  private readonly defaultTimeoutMs: number;
  private readonly customFetch?: FetchLike;

  constructor(config: KartPilotApiClientConfig) {
    this.baseUrl = normalizeServerUrl(config.serverUrl);
    this.token = config.authToken.trim();
    this.defaultTimeoutMs = config.timeoutMs ?? 15_000;
    this.customFetch = config.fetchImpl;
  }

  get serverUrl(): string {
    return this.baseUrl;
  }

  get authToken(): string {
    return this.token;
  }

  configure(config: { serverUrl?: string; authToken?: string }): void {
    if (config.serverUrl !== undefined) {
      this.baseUrl = normalizeServerUrl(config.serverUrl);
    }
    if (config.authToken !== undefined) {
      this.token = config.authToken.trim();
    }
  }

  private resolveFetch(): FetchLike {
    if (this.customFetch) {
      return this.customFetch;
    }
    if (typeof globalThis.fetch !== "function") {
      throw new ApiError(0, "Fetch API bu ortamda kullanılamıyor", {
        isNetworkError: true,
      });
    }
    return globalThis.fetch.bind(globalThis);
  }

  private async requestJson<T>(
    path: string,
    options?: {
      method?: string;
      body?: unknown;
      auth?: boolean;
      timeoutMs?: number;
      headers?: Record<string, string>;
      cache?: RequestCache;
    },
  ): Promise<T> {
    if (!this.baseUrl) {
      throw new ApiError(0, "Sunucu adresi yapılandırılmadı", {
        isNetworkError: true,
      });
    }

    const fetchFn = this.resolveFetch();
    const controller = new AbortController();
    const timeoutMs = options?.timeoutMs ?? this.defaultTimeoutMs;
    const timer = setTimeout(() => controller.abort(), timeoutMs);

    const headers: Record<string, string> = {
      Accept: "application/json",
      ...(options?.headers ?? {}),
    };

    const requiresAuth = options?.auth ?? true;
    if (requiresAuth && this.token) {
      headers["X-Auth-Token"] = this.token;
    }

    let serializedBody: string | undefined;
    if (options?.body !== undefined) {
      headers["Content-Type"] = "application/json";
      serializedBody = JSON.stringify(options.body);
    }

    const init: RequestInit = {
      method: options?.method ?? "GET",
      headers,
      signal: controller.signal,
    };
    if (serializedBody !== undefined) {
      init.body = serializedBody;
    }
    if (options?.cache !== undefined) {
      init.cache = options.cache;
    }

    let response: Response;
    try {
      response = await fetchFn(`${this.baseUrl}${path}`, init);
    } catch (err) {
      if (
        typeof err === "object" &&
        err !== null &&
        "name" in err &&
        (err as { name: string }).name === "AbortError"
      ) {
        throw new ApiError(0, "İstek zaman aşımına uğradı", {
          isNetworkError: true,
          isTimeout: true,
        });
      }
      const msg =
        err instanceof Error ? err.message : "Sunucuya bağlanılamadı";
      throw new ApiError(0, msg, { isNetworkError: true });
    } finally {
      clearTimeout(timer);
    }

    if (!response.ok) {
      const detail = await extractErrorDetail(response);
      throw new ApiError(response.status, detail);
    }

    return (await response.json()) as T;
  }

  async health(): Promise<HealthResponse> {
    return this.requestJson<HealthResponse>("/health", {
      auth: false,
      timeoutMs: Math.min(this.defaultTimeoutMs, 5_000),
    });
  }

  async getDashboard(today?: string): Promise<DashboardSummary> {
    const query = today
      ? `?today=${encodeURIComponent(today.trim())}`
      : "";
    return this.requestJson<DashboardSummary>(`/api/v1/dashboard${query}`);
  }

  async listCards(activeOnly = false): Promise<Card[]> {
    const query = activeOnly ? "?active_only=true" : "";
    const data = await this.requestJson<{ cards: Card[] }>(
      `/api/v1/cards${query}`,
    );
    return data.cards;
  }

  async createCard(input: CardCreateInput): Promise<Card> {
    return this.requestJson<Card>("/api/v1/cards", {
      method: "POST",
      body: input,
    });
  }

  async updateCard(cardId: string, patch: CardPatchInput): Promise<Card> {
    return this.requestJson<Card>(
      `/api/v1/cards/${encodeURIComponent(cardId)}`,
      {
        method: "PATCH",
        body: patch,
      },
    );
  }

  async deleteCard(cardId: string): Promise<{ deleted: boolean; id: string }> {
    return this.requestJson<{ deleted: boolean; id: string }>(
      `/api/v1/cards/${encodeURIComponent(cardId)}`,
      {
        method: "DELETE",
      },
    );
  }

  async listStatements(filters?: {
    cardId?: string;
    periodKey?: string;
  }): Promise<Statement[]> {
    const qs = buildQueryString([
      ["card_id", filters?.cardId],
      ["period_key", filters?.periodKey],
    ]);
    const data = await this.requestJson<{ statements: Statement[] }>(
      `/api/v1/statements${qs ? `?${qs}` : ""}`,
    );
    return data.statements;
  }

  async upsertStatement(input: StatementUpsertInput): Promise<Statement> {
    return this.requestJson<Statement>("/api/v1/statements", {
      method: "POST",
      body: input,
    });
  }

  async deleteStatement(
    statementId: string,
  ): Promise<{ deleted: boolean; id: string }> {
    return this.requestJson<{ deleted: boolean; id: string }>(
      `/api/v1/statements/${encodeURIComponent(statementId)}`,
      {
        method: "DELETE",
      },
    );
  }

  async recordPayment(
    input: PaymentCreateInput,
  ): Promise<RecordPaymentResponse> {
    return this.requestJson<RecordPaymentResponse>("/api/v1/payments", {
      method: "POST",
      body: input,
    });
  }

  async listPayments(filters?: {
    cardId?: string;
    statementId?: string;
  }): Promise<Payment[]> {
    const qs = buildQueryString([
      ["card_id", filters?.cardId],
      ["statement_id", filters?.statementId],
    ]);
    const data = await this.requestJson<{ payments: Payment[] }>(
      `/api/v1/payments${qs ? `?${qs}` : ""}`,
    );
    return data.payments;
  }

  async generatePlan(input: {
    budget_kurus: number;
    strategy: PaymentStrategy;
    statement_ids?: string[] | null;
  }): Promise<PaymentPlanResult> {
    return this.requestJson<PaymentPlanResult>("/api/v1/plans/generate", {
      method: "POST",
      body: input,
    });
  }

  async simulateInterest(input: {
    unpaid_principal_kurus: number;
    unpaid_min_kurus?: number;
    monthly_contractual_rate?: number | null;
    monthly_overdue_rate?: number | null;
    kkdf_rate?: number | null;
    bsmv_rate?: number | null;
  }): Promise<InterestSimulation> {
    return this.requestJson<InterestSimulation>(
      "/api/v1/plans/simulate-interest",
      {
        method: "POST",
        body: input,
      },
    );
  }

  async getSettings(): Promise<SettingsResponse> {
    return this.requestJson<SettingsResponse>("/api/v1/settings");
  }

  async updateFinanceRules(
    patch: Partial<FinanceRules>,
  ): Promise<{ finance_rules: FinanceRules }> {
    return this.requestJson<{ finance_rules: FinanceRules }>(
      "/api/v1/settings/finance-rules",
      {
        method: "PUT",
        body: patch,
      },
    );
  }

  async syncMutations(
    mutations: readonly SyncMutation[],
  ): Promise<SyncResponse> {
    return this.requestJson<SyncResponse>("/api/v1/sync", {
      method: "POST",
      body: {
        mutations: mutations.map((m) => ({
          client_mutation_id: m.client_mutation_id,
          mutation_type: m.mutation_type,
          payload: m.payload,
        })),
      },
    });
  }

  async getManifest(): Promise<UpdateManifest> {
    return this.requestJson<UpdateManifest>(
      `/updates/manifest.json?t=${Date.now()}`,
      {
        cache: "no-store",
        headers: {
          "Cache-Control": "no-store, no-cache, must-revalidate",
          Pragma: "no-cache",
        },
      },
    );
  }

  async analyzeScreenshots(
    input: AnalyzeScreenshotsInput,
  ): Promise<OcrAnalysisResponse> {
    if (!this.baseUrl) {
      throw new ApiError(0, "Sunucu adresi yapılandırılmadı", {
        isNetworkError: true,
      });
    }
    if (input.images.length === 0) {
      throw new ApiError(400, "En az bir ekran görüntüsü seçilmelidir");
    }

    const formData = new FormData();
    input.images.forEach((item, index) => {
      if (isBlobLike(item)) {
        const inferredName =
          "name" in item && typeof item.name === "string"
            ? item.name
            : `screenshot-${index}.png`;
        formData.append("images", item, inferredName);
      } else {
        const fileDescriptor = {
          uri: item.uri,
          name: item.name ?? `screenshot-${index}.png`,
          type: item.type ?? "image/png",
        };
        formData.append("images", fileDescriptor as unknown as Blob);
      }
    });

    if (input.card_id) {
      formData.append("card_id", input.card_id);
    }
    if (input.hint_bank) {
      formData.append("hint_bank", input.hint_bank);
    }
    if (input.ios_vision_blocks && input.ios_vision_blocks.length > 0) {
      const normalizedBlocks = input.ios_vision_blocks.map((blk) => ({
        text: blk.text,
        bbox: blk.bbox,
        confidence: blk.confidence,
        source_image_index: blk.source_image_index ?? 0,
      }));
      formData.append(
        "ios_vision_blocks_json",
        JSON.stringify(normalizedBlocks),
      );
    }

    const fetchFn = this.resolveFetch();
    const controller = new AbortController();
    const timeoutMs = input.timeoutMs ?? Math.max(this.defaultTimeoutMs, 30_000);
    const timer = setTimeout(() => controller.abort(), timeoutMs);

    const headers: Record<string, string> = {
      Accept: "application/json",
    };
    if (this.token) {
      headers["X-Auth-Token"] = this.token;
    }

    let response: Response;
    try {
      response = await fetchFn(`${this.baseUrl}/api/v1/ocr/analyze`, {
        method: "POST",
        headers,
        body: formData,
        signal: controller.signal,
      });
    } catch (err) {
      if (
        typeof err === "object" &&
        err !== null &&
        "name" in err &&
        (err as { name: string }).name === "AbortError"
      ) {
        throw new ApiError(0, "OCR isteği zaman aşımına uğradı", {
          isNetworkError: true,
          isTimeout: true,
        });
      }
      const msg =
        err instanceof Error ? err.message : "OCR sunucusuna bağlanılamadı";
      throw new ApiError(0, msg, { isNetworkError: true });
    } finally {
      clearTimeout(timer);
    }

    if (!response.ok) {
      const detail = await extractErrorDetail(response);
      throw new ApiError(response.status, detail);
    }

    return (await response.json()) as OcrAnalysisResponse;
  }
}
