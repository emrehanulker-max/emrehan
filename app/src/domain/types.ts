export type BankKey = "denizbank" | "ziraat" | "isbank" | "garanti";

export type CanonicalFieldKey =
  | "statement_debt_kurus"
  | "remaining_statement_debt_kurus"
  | "min_payment_kurus"
  | "remaining_min_payment_kurus"
  | "unbilled_spending_kurus"
  | "total_limit_kurus"
  | "available_limit_kurus"
  | "statement_date"
  | "due_date";

export type CoreFinancialFieldKey =
  | "statement_debt_kurus"
  | "remaining_statement_debt_kurus"
  | "min_payment_kurus"
  | "remaining_min_payment_kurus"
  | "unbilled_spending_kurus"
  | "total_limit_kurus"
  | "available_limit_kurus";

export type OcrBbox = [number, number, number, number];

export interface OcrTextBlock {
  text: string;
  bbox: OcrBbox;
  confidence: number;
  source_image_index?: number;
}

export interface BankProfile {
  key: BankKey;
  displayName: string;
  appName: string;
  primaryColor: string;
  secondaryColor: string;
  accentColor: string;
  brandKeywords: readonly string[];
  fieldLabels: Readonly<Record<CanonicalFieldKey, readonly string[]>>;
  forbiddenNeighbors: readonly string[];
}

export interface ParsedAmount {
  kurus: number | null;
  ambiguous: boolean;
  reason: string | null;
  raw: string;
}

export interface ExtractedField {
  value: number | string | null;
  raw_text: string | null;
  label_text: string | null;
  confidence: number;
  ambiguous: boolean;
  ambiguity_reason: string | null;
  source_image_index: number;
  bbox: OcrBbox | null;
}

export interface ParsedCardStatement {
  bank_key: BankKey | null;
  bank_name: string | null;
  bank_confidence: number;
  fields: Partial<Record<CanonicalFieldKey, ExtractedField>>;
  conflicts: Partial<Record<CanonicalFieldKey, ExtractedField[]>>;
}

export type FieldValidationStatus = "verified" | "needs_review" | "missing";

export interface FieldValidation {
  status: FieldValidationStatus;
  value: number | string | null;
  raw_text: string | null;
  confidence: number;
  reasons: string[];
  source_image_index: number;
  bbox: OcrBbox | null;
}

export interface ValidationReport {
  fields: Record<CanonicalFieldKey, FieldValidation>;
  zero_error_ready: boolean;
  warnings: string[];
}

export interface OcrAnalysisFieldPayload {
  value: number | string | null;
  raw_text: string | null;
  status: FieldValidationStatus;
  reasons: string[];
  confidence: number;
  crop_data_uri: string | null;
  source_image_index: number;
}

export interface OcrReconciliationHint {
  statement_id: string;
  period_key: string;
  statement_date: string | null;
  existing_statement_debt_kurus: number;
  remaining_statement_debt_kurus: number | null;
  paid_amount_kurus: number;
  status: StatementStatus | string;
  recommended_reconcile_mode: ReconcileMode;
  message: string;
}

export interface OcrAnalysisResponse {
  bank_key: BankKey | null;
  bank_name: string | null;
  engines_used: string[];
  dark_theme_detected: boolean;
  fields: Record<CanonicalFieldKey, OcrAnalysisFieldPayload>;
  validation_summary: {
    zero_error_ready: boolean;
    warnings: string[];
  };
  reconciliation_hint: OcrReconciliationHint | null;
}

export interface Card {
  id: string;
  bank_key: BankKey;
  bank_name: string;
  card_alias: string;
  last4: string | null;
  card_color: string | null;
  total_limit_kurus: number;
  available_limit_kurus: number;
  statement_day: number;
  due_day_offset: number;
  custom_min_ratio: number | null;
  monthly_interest_rate: number | null;
  is_active: boolean;
  created_at: string;
  updated_at: string;
}

export interface CardCreateInput {
  id?: string | null;
  bank_key: BankKey;
  bank_name?: string | null;
  card_alias: string;
  last4?: string | null;
  card_color?: string | null;
  total_limit_kurus?: number;
  available_limit_kurus?: number;
  statement_day: number;
  due_day_offset?: number;
  custom_min_ratio?: number | null;
  monthly_interest_rate?: number | null;
  is_active?: boolean;
}

export interface CardPatchInput {
  bank_key?: BankKey;
  bank_name?: string;
  card_alias?: string;
  last4?: string | null;
  card_color?: string | null;
  total_limit_kurus?: number;
  available_limit_kurus?: number;
  statement_day?: number;
  due_day_offset?: number;
  custom_min_ratio?: number | null;
  monthly_interest_rate?: number | null;
  is_active?: boolean;
}

export type StatementStatus = "unpaid" | "min_paid" | "paid";
export type ReconcileMode = "replace" | "preserve_payments" | "sync_remaining";

export interface Statement {
  id: string;
  card_id: string;
  period_key: string;
  currency: string;
  statement_date: string | null;
  due_date: string | null;
  statement_debt_kurus: number;
  remaining_statement_debt_kurus: number;
  min_payment_kurus: number;
  remaining_min_payment_kurus: number;
  unbilled_spending_kurus: number;
  paid_amount_kurus: number;
  status: StatementStatus;
  verification_status: string;
  ocr_audit_json: string | null;
  created_at: string;
  updated_at: string;
}

export interface StatementUpsertInput {
  id?: string | null;
  card_id: string;
  period_key?: string | null;
  currency?: string;
  statement_date?: string | null;
  due_date?: string | null;
  statement_debt_kurus?: number | null;
  remaining_statement_debt_kurus?: number | null;
  min_payment_kurus?: number | null;
  remaining_min_payment_kurus?: number | null;
  unbilled_spending_kurus?: number | null;
  paid_amount_kurus?: number | null;
  verification_status?: string;
  ocr_audit_json?: string | Record<string, unknown> | null;
  reconcile_mode?: ReconcileMode;
}

export interface Payment {
  id: string;
  statement_id: string | null;
  card_id: string;
  amount_kurus: number;
  paid_at: string;
  note: string | null;
  created_at: string;
}

export interface PaymentCreateInput {
  id?: string | null;
  card_id: string;
  statement_id?: string | null;
  amount_kurus: number;
  paid_at?: string | null;
  note?: string | null;
}

export interface RecordPaymentResponse {
  payment: Payment;
  statement: Statement | null;
}

export interface FinanceRules {
  limit_threshold_kurus: number;
  low_tier_min_ratio: number;
  high_tier_min_ratio: number;
  contractual_monthly_rate: number;
  overdue_monthly_rate: number;
  kkdf_rate: number;
  bsmv_rate: number;
}

export interface InterestSimulation {
  unpaid_principal_kurus: number;
  unpaid_min_kurus: number;
  contractual_base_kurus: number;
  overdue_base_kurus: number;
  base_interest_kurus: number;
  kkdf_kurus: number;
  bsmv_kurus: number;
  total_cost_kurus: number;
  monthly_contractual_rate: number;
  monthly_overdue_rate: number;
  kkdf_rate: number;
  bsmv_rate: number;
}

export interface CardGraceRanking {
  card_id: string;
  bank_key: BankKey | string;
  bank_name: string;
  card_alias: string;
  last4: string | null;
  statement_day: number;
  due_day_offset: number;
  next_statement_date: string;
  next_due_date: string;
  grace_days: number;
  available_limit_kurus: number;
  total_limit_kurus: number;
  reason: string;
}

export type PaymentStrategy = "avalanche" | "snowball" | "nearest_due";

export interface CardAllocation {
  statement_id: string;
  card_id: string;
  bank_key: BankKey | string;
  bank_name: string;
  card_alias: string;
  due_date: string | null;
  remaining_debt_kurus: number;
  remaining_min_kurus: number;
  allocated_min_kurus: number;
  allocated_extra_kurus: number;
  allocated_total_kurus: number;
  post_plan_unpaid_kurus: number;
  monthly_interest_rate: number;
  projected_monthly_interest_kurus: number;
  baseline_min_only_interest_kurus: number;
  interest_saved_kurus: number;
  min_covered: boolean;
}

export interface PaymentPlanResult {
  strategy: PaymentStrategy;
  budget_kurus: number;
  total_remaining_debt_kurus: number;
  total_required_min_kurus: number;
  total_allocated_kurus: number;
  unallocated_budget_kurus: number;
  shortfall_kurus: number;
  total_projected_monthly_interest_kurus: number;
  total_baseline_min_only_interest_kurus: number;
  total_interest_saved_kurus: number;
  allocations: CardAllocation[];
}

export interface DueCountdown {
  statement_id: string;
  card_id: string;
  bank_key: string;
  bank_name: string;
  card_alias: string;
  period_key: string;
  due_date: string;
  days_remaining: number;
  is_overdue: boolean;
  remaining_debt_kurus: number;
  remaining_min_kurus: number;
  status: StatementStatus;
}

export interface DashboardSummary {
  reference_date: string;
  total_unpaid_debt_kurus: number;
  total_required_min_kurus: number;
  total_unbilled_spending_kurus: number;
  total_paid_kurus: number;
  total_limit_kurus: number;
  total_available_limit_kurus: number;
  card_count: number;
  active_card_count: number;
  unpaid_statement_count: number;
  upcoming_due_countdowns: DueCountdown[];
  best_card_today: CardGraceRanking[];
  finance_rules: FinanceRules;
}

export interface SupportedBankSummary {
  key: BankKey;
  display_name: string;
  theme_primary_hex: string;
  theme_secondary_hex: string;
}

export interface SettingsResponse {
  finance_rules: FinanceRules;
  supported_banks: SupportedBankSummary[];
}

export type SyncMutationType =
  | "upsert_card"
  | "upsert_statement"
  | "record_payment";

export interface SyncMutation {
  client_mutation_id: string;
  mutation_type: SyncMutationType;
  payload: Record<string, unknown>;
  created_at?: string;
}

export interface SyncMutationResult {
  client_mutation_id: string;
  mutation_type: SyncMutationType;
  status: "applied" | "already_applied" | "error";
  already_applied: boolean;
  result: Record<string, unknown> | null;
  error?: string;
}

export interface SyncSnapshot {
  cards: Card[];
  statements: Statement[];
  payments: Payment[];
  finance_rules: FinanceRules;
  server_time: string;
}

export interface SyncResponse {
  results: SyncMutationResult[];
  snapshot: SyncSnapshot;
}

export interface ManifestFileEntry {
  path: string;
  url: string;
  sha256: string;
  size: number;
  mimeType: string;
}

export interface IosPlatformManifest {
  entryBundle: string;
  files: ManifestFileEntry[];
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
    ios?: IosPlatformManifest;
    web?: WebPlatformManifest;
  };
}

export type PatcherPhase =
  | "idle"
  | "checking"
  | "downloading"
  | "verifying"
  | "completed"
  | "applying"
  | "rollback"
  | "error";

export interface PatcherProgressSnapshot {
  phase: PatcherPhase;
  version: string | null;
  buildNumber: number | null;
  currentFile: string | null;
  filesCompleted: number;
  totalFiles: number;
  downloadedBytes: number;
  totalBytes: number;
  percent: number;
  speedBytesPerSec: number;
  statusText: string;
  errorMessage?: string | null;
}
