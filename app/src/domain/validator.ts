import { CANONICAL_FIELD_KEYS, CORE_FINANCIAL_FIELDS } from "./bankProfiles";
import { DEFAULT_FINANCE_RULES, roundHalfUpScaled } from "./financeEngine";
import type {
  CanonicalFieldKey,
  ExtractedField,
  FieldValidation,
  FinanceRules,
  ParsedCardStatement,
  ValidationReport,
} from "./types";

function flagField(
  fields: Record<CanonicalFieldKey, FieldValidation>,
  warnings: string[],
  fieldKey: CanonicalFieldKey,
  reason: string,
): void {
  const entry = fields[fieldKey];
  if (entry.status !== "missing") {
    entry.status = "needs_review";
  }
  if (!entry.reasons.includes(reason)) {
    entry.reasons.push(reason);
  }
  if (!warnings.includes(reason)) {
    warnings.push(reason);
  }
}

function buildInitialField(
  fkey: CanonicalFieldKey,
  pField: ExtractedField | undefined,
  sField: ExtractedField | undefined,
  hasSecondary: boolean,
  warnings: string[],
): FieldValidation {
  if (pField === undefined && sField === undefined) {
    return {
      status: "missing",
      value: null,
      raw_text: null,
      confidence: 0,
      reasons: [],
      source_image_index: 0,
      bbox: null,
    };
  }

  const base = pField ?? sField;
  if (base === undefined) {
    throw new Error(`Unreachable undefined base field for ${fkey}`);
  }

  const reasons: string[] = [];
  let status: FieldValidation["status"] = "verified";

  if (pField !== undefined && pField.ambiguous) {
    status = "needs_review";
    reasons.push(pField.ambiguity_reason ?? `Belirsiz alan biçimi: ${fkey}`);
  }

  if (sField !== undefined && sField.ambiguous) {
    status = "needs_review";
    const reason =
      sField.ambiguity_reason ?? `İkincil motorda belirsiz biçim: ${fkey}`;
    if (!reasons.includes(reason)) {
      reasons.push(reason);
    }
  }

  if (hasSecondary) {
    if (pField === undefined || sField === undefined) {
      status = "needs_review";
      const pVal = pField !== undefined ? String(pField.value) : "eksik";
      const sVal = sField !== undefined ? String(sField.value) : "eksik";
      reasons.push(
        `Çift motor uyuşmazlığı (${fkey}): birincil=${pVal}, ikincil=${sVal}`,
      );
    } else if (pField.value !== sField.value) {
      status = "needs_review";
      reasons.push(
        `Çift motor farkı (${fkey}): birincil=${String(pField.value)}, ikincil=${String(sField.value)}`,
      );
    }
  }

  for (const reason of reasons) {
    if (!warnings.includes(reason)) {
      warnings.push(reason);
    }
  }

  return {
    status,
    value: base.value,
    raw_text: base.raw_text,
    confidence: base.confidence,
    reasons,
    source_image_index: base.source_image_index,
    bbox: base.bbox,
  };
}

function parseStrictIsoUtcDays(isoDate: string): number | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(isoDate);
  if (!m) {
    return null;
  }
  const year = parseInt(m[1], 10);
  const month = parseInt(m[2], 10);
  const day = parseInt(m[3], 10);
  if (month < 1 || month > 12 || day < 1 || day > 31) {
    return null;
  }
  const utc = new Date(Date.UTC(year, month - 1, day));
  if (
    utc.getUTCFullYear() !== year ||
    utc.getUTCMonth() !== month - 1 ||
    utc.getUTCDate() !== day
  ) {
    return null;
  }
  return Math.round(utc.getTime() / 86_400_000);
}

/**
 * Validate extracted card fields against dual-engine, BDDK, date, and limit invariants
 * with 1:1 parity to `server/app/ocr/validator.py`.
 */
export function validateExtraction(
  primary: ParsedCardStatement,
  secondary: ParsedCardStatement | null,
  cardLimitKurus: number | null,
  financeRules: Partial<FinanceRules> = DEFAULT_FINANCE_RULES,
): ValidationReport {
  const warnings: string[] = [];
  const fields = {} as Record<CanonicalFieldKey, FieldValidation>;
  const hasSecondary = secondary !== null;

  for (const fkey of CANONICAL_FIELD_KEYS) {
    const pField = primary.fields[fkey];
    const sField = secondary !== null ? secondary.fields[fkey] : undefined;
    fields[fkey] = buildInitialField(
      fkey,
      pField,
      sField,
      hasSecondary,
      warnings,
    );
  }

  for (const [fkey, conflictItems] of Object.entries(primary.conflicts) as Array<
    [CanonicalFieldKey, ExtractedField[]]
  >) {
    if (fkey in fields && conflictItems.length > 0) {
      const vals = conflictItems
        .map((c) => `görsel#${c.source_image_index}=${String(c.value)}`)
        .join(", ");
      flagField(
        fields,
        warnings,
        fkey,
        `Çoklu ekran çakışması (${fkey}): ${vals}`,
      );
    }
  }

  // Rule 3: 0 <= min_payment <= statement_debt
  const stmtDebt = fields.statement_debt_kurus.value;
  const minPay = fields.min_payment_kurus.value;
  if (typeof minPay === "number" && minPay < 0) {
    flagField(
      fields,
      warnings,
      "min_payment_kurus",
      `Asgari ödeme tutarı negatif olamaz (${minPay} kuruş)`,
    );
  }
  if (typeof stmtDebt === "number" && stmtDebt < 0) {
    flagField(
      fields,
      warnings,
      "statement_debt_kurus",
      `Dönem borcu negatif olamaz (${stmtDebt} kuruş)`,
    );
  }
  if (
    typeof stmtDebt === "number" &&
    typeof minPay === "number" &&
    minPay > stmtDebt
  ) {
    const msg = `Asgari ödeme (${minPay} kr) dönem borcundan (${stmtDebt} kr) büyük olamaz`;
    flagField(fields, warnings, "min_payment_kurus", msg);
    flagField(fields, warnings, "statement_debt_kurus", msg);
  }

  const remDebt = fields.remaining_statement_debt_kurus.value;
  const remMin = fields.remaining_min_payment_kurus.value;
  if (typeof remDebt === "number" && typeof remMin === "number") {
    if (remMin < 0 || remMin > remDebt) {
      const msg = `Kalan asgari ödeme (${remMin} kr) kalan dönem borcunu (${remDebt} kr) aşamaz ve negatif olamaz`;
      flagField(fields, warnings, "remaining_min_payment_kurus", msg);
      flagField(fields, warnings, "remaining_statement_debt_kurus", msg);
    }
  }

  // Rule 4: BDDK minimum ratio check
  const extractedLimit = fields.total_limit_kurus.value;
  let effectiveLimit: number | null = null;
  if (typeof extractedLimit === "number" && extractedLimit > 0) {
    effectiveLimit = extractedLimit;
  } else if (typeof cardLimitKurus === "number" && cardLimitKurus > 0) {
    effectiveLimit = cardLimitKurus;
  }

  if (
    effectiveLimit !== null &&
    typeof stmtDebt === "number" &&
    stmtDebt > 0 &&
    typeof minPay === "number" &&
    minPay >= 0
  ) {
    const threshold = Math.trunc(
      financeRules.limit_threshold_kurus ??
        DEFAULT_FINANCE_RULES.limit_threshold_kurus,
    );
    const lowRatio =
      financeRules.low_tier_min_ratio ??
      DEFAULT_FINANCE_RULES.low_tier_min_ratio;
    const highRatio =
      financeRules.high_tier_min_ratio ??
      DEFAULT_FINANCE_RULES.high_tier_min_ratio;
    const expectedRatio = effectiveLimit <= threshold ? lowRatio : highRatio;

    const actualRatio = minPay / stmtDebt;
    const expectedMin = roundHalfUpScaled(stmtDebt, expectedRatio);
    const withinRatio = Math.abs(actualRatio - expectedRatio) <= 0.02 + 1e-9;
    const withinKurus = Math.abs(minPay - expectedMin) <= 100;
    if (!withinRatio && !withinKurus) {
      const msg =
        `BDDK asgari ödeme oranı uyuşmazlığı: limit ${effectiveLimit} kr için ` +
        `beklenen %${Math.round(expectedRatio * 100)} (${expectedMin} kr), ` +
        `okunan %${(actualRatio * 100).toFixed(1)} (${minPay} kr)`;
      flagField(fields, warnings, "min_payment_kurus", msg);
    }
  }

  // Rule 5: Date window check (7 <= due - statement <= 15 days)
  const stmtDateStr = fields.statement_date.value;
  const dueDateStr = fields.due_date.value;
  if (typeof stmtDateStr === "string" && typeof dueDateStr === "string") {
    const stmtDays = parseStrictIsoUtcDays(stmtDateStr);
    const dueDays = parseStrictIsoUtcDays(dueDateStr);
    if (stmtDays === null || dueDays === null) {
      const msg = `Geçersiz tarih formatı: ${stmtDateStr} / ${dueDateStr}`;
      flagField(fields, warnings, "statement_date", msg);
      flagField(fields, warnings, "due_date", msg);
    } else {
      const deltaDays = dueDays - stmtDays;
      if (deltaDays < 7 || deltaDays > 15) {
        const msg =
          `Tarih penceresi uyuşmazlığı: hesap kesim (${stmtDateStr}) ile ` +
          `son ödeme (${dueDateStr}) arası ${deltaDays} gün (7-15 gün olmalı)`;
        flagField(fields, warnings, "statement_date", msg);
        flagField(fields, warnings, "due_date", msg);
      }
    }
  }

  // Rule 6: Limit bound check (0 <= available <= total)
  const availLimit = fields.available_limit_kurus.value;
  if (typeof availLimit === "number" && typeof extractedLimit === "number") {
    if (availLimit < 0 || extractedLimit < 0 || availLimit > extractedLimit) {
      const msg =
        `Limit tutarsızlığı: kullanılabilir limit (${availLimit} kr) ` +
        `toplam limiti (${extractedLimit} kr) aşamaz`;
      flagField(fields, warnings, "available_limit_kurus", msg);
      flagField(fields, warnings, "total_limit_kurus", msg);
    }
  }

  const hasNeedsReview = Object.values(fields).some(
    (entry) => entry.status === "needs_review",
  );
  let hasCoreField = false;
  for (const key of CORE_FINANCIAL_FIELDS) {
    const entry = fields[key];
    if (entry.status === "verified" && entry.value !== null) {
      hasCoreField = true;
      break;
    }
  }

  return {
    fields,
    zero_error_ready: !hasNeedsReview && hasCoreField,
    warnings,
  };
}
