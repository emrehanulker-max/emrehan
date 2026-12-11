import type {
  BankKey,
  CardAllocation,
  CardGraceRanking,
  FinanceRules,
  InterestSimulation,
  PaymentPlanResult,
  PaymentStrategy,
  Statement,
  StatementStatus,
  StatementUpsertInput,
} from "./types";

export const DEFAULT_FINANCE_RULES: FinanceRules = {
  limit_threshold_kurus: 5_000_000,
  low_tier_min_ratio: 0.2,
  high_tier_min_ratio: 0.4,
  contractual_monthly_rate: 0.045,
  overdue_monthly_rate: 0.048,
  kkdf_rate: 0.15,
  bsmv_rate: 0.15,
};

const VALID_STRATEGIES: ReadonlySet<PaymentStrategy> = new Set([
  "avalanche",
  "snowball",
  "nearest_due",
]);

const BASE_10000 = 10_000;

interface ParsedDecimal {
  sign: -1 | 1;
  digits: string; // unsigned integer digits representing value * 10^scale
  scale: number;
}

/**
 * Parse a finite number/string into an exact base-10 integer string + decimal scale
 * without BigInt or IEEE-754 multiplication precision loss.
 */
function parseExactDecimal(value: number | string): ParsedDecimal {
  const raw = typeof value === "number" ? String(value) : value.trim();
  if (!raw || (typeof value === "number" && !Number.isFinite(value))) {
    throw new Error(`Invalid numeric value: ${String(value)}`);
  }

  let s = raw.trim();
  let sign: -1 | 1 = 1;
  if (s.startsWith("-")) {
    sign = -1;
    s = s.slice(1);
  } else if (s.startsWith("+")) {
    s = s.slice(1);
  }

  const expParts = s.toLowerCase().split("e");
  const mantissa = expParts[0];
  const expOffset = expParts.length > 1 ? parseInt(expParts[1], 10) : 0;

  const dotIdx = mantissa.indexOf(".");
  const intPart = dotIdx >= 0 ? mantissa.slice(0, dotIdx) : mantissa;
  const fracPart = dotIdx >= 0 ? mantissa.slice(dotIdx + 1) : "";
  const combined = `${intPart}${fracPart}`.replace(/^0+/, "") || "0";

  let scale = fracPart.length - expOffset;
  let digits = combined;
  if (scale < 0) {
    if (digits !== "0") {
      digits += "0".repeat(-scale);
    }
    scale = 0;
  }

  return { sign: digits === "0" ? 1 : sign, digits, scale };
}

/**
 * Multiply a non-negative integer by a non-negative base-10 integer string using
 * base-10000 limbs (BigInt-free, overflow-safe up to arbitrary decimal length).
 */
function mulIntByDigitString(intVal: number, digitStr: string): number[] {
  if (intVal === 0 || digitStr === "0") {
    return [0];
  }

  const aLimbs: number[] = [];
  let rem = intVal;
  while (rem > 0) {
    aLimbs.push(rem % BASE_10000);
    rem = Math.floor(rem / BASE_10000);
  }

  const bLimbs: number[] = [];
  for (let end = digitStr.length; end > 0; end -= 4) {
    const start = Math.max(0, end - 4);
    bLimbs.push(parseInt(digitStr.slice(start, end), 10));
  }

  const out = new Array<number>(aLimbs.length + bLimbs.length).fill(0);
  for (let i = 0; i < aLimbs.length; i += 1) {
    let carry = 0;
    for (let j = 0; j < bLimbs.length; j += 1) {
      const prod = out[i + j] + aLimbs[i] * bLimbs[j] + carry;
      out[i + j] = prod % BASE_10000;
      carry = Math.floor(prod / BASE_10000);
    }
    if (carry > 0) {
      out[i + bLimbs.length] += carry;
    }
  }

  while (out.length > 1 && out[out.length - 1] === 0) {
    out.pop();
  }
  return out;
}

function limbsToDecimalString(limbs: readonly number[]): string {
  if (limbs.length === 0) {
    return "0";
  }
  let s = String(limbs[limbs.length - 1]);
  for (let i = limbs.length - 2; i >= 0; i -= 1) {
    s += String(limbs[i]).padStart(4, "0");
  }
  return s;
}

function addDigitStrings(a: string, b: string): string {
  let i = a.length - 1;
  let j = b.length - 1;
  let carry = 0;
  let out = "";
  while (i >= 0 || j >= 0 || carry > 0) {
    const da = i >= 0 ? a.charCodeAt(i) - 48 : 0;
    const db = j >= 0 ? b.charCodeAt(j) - 48 : 0;
    const sum = da + db + carry;
    out = String(sum % 10) + out;
    carry = Math.floor(sum / 10);
    i -= 1;
    j -= 1;
  }
  return out.replace(/^0+/, "") || "0";
}

function roundHalfUpScaledDigits(unsignedDigits: string, scale: number): number {
  if (unsignedDigits === "0") {
    return 0;
  }
  if (scale <= 0) {
    const val = Number(unsignedDigits + "0".repeat(-scale));
    return val === 0 ? 0 : val;
  }
  if (unsignedDigits.length <= scale) {
    const padded = unsignedDigits.padStart(scale + 1, "0");
    const firstFrac = padded.charCodeAt(1) - 48;
    return firstFrac >= 5 ? 1 : 0;
  }
  const splitIdx = unsignedDigits.length - scale;
  const wholeStr = unsignedDigits.slice(0, splitIdx);
  const firstFrac = unsignedDigits.charCodeAt(splitIdx) - 48;
  const whole = Number(wholeStr);
  return firstFrac >= 5 ? whole + 1 : whole;
}

/**
 * Compute `round_half_up(intValue * rate)` with exact decimal semantics matching
 * Python `Decimal(intValue) * Decimal(str(rate))` quantized to integer kuruş.
 */
export function roundHalfUpScaled(intValue: number, rate: number | string): number {
  const safeInt = Math.trunc(intValue);
  if (safeInt === 0) {
    return 0;
  }
  const parsed = parseExactDecimal(rate);
  if (parsed.digits === "0") {
    return 0;
  }
  const absInt = Math.abs(safeInt);
  const sign = (safeInt < 0 ? -1 : 1) * parsed.sign;

  const productStr = limbsToDecimalString(
    mulIntByDigitString(absInt, parsed.digits),
  );
  const rounded = roundHalfUpScaledDigits(productStr, parsed.scale);
  if (rounded === 0) {
    return 0;
  }
  return sign * rounded;
}

/**
 * Compute `round_half_up(a * rateA + b * rateB)` without intermediate rounding,
 * matching Python `Decimal(a) * Decimal(str(rateA)) + Decimal(b) * Decimal(str(rateB))`.
 */
function roundHalfUpWeightedSum(
  a: number,
  rateA: number,
  b: number,
  rateB: number,
): number {
  const decA = parseExactDecimal(rateA);
  const decB = parseExactDecimal(rateB);
  const targetScale = Math.max(decA.scale, decB.scale);

  const termA =
    a <= 0 || decA.digits === "0"
      ? "0"
      : limbsToDecimalString(mulIntByDigitString(a, decA.digits)) +
        "0".repeat(targetScale - decA.scale);
  const termB =
    b <= 0 || decB.digits === "0"
      ? "0"
      : limbsToDecimalString(mulIntByDigitString(b, decB.digits)) +
        "0".repeat(targetScale - decB.scale);

  const sumDigits = addDigitStrings(termA, termB);
  return roundHalfUpScaledDigits(sumDigits, targetScale);
}

/**
 * Format integer kuruş into strict Turkish Lira display (`1425075` -> `"14.250,75 TL"`).
 */
export function formatTryKurus(kurus: number): string {
  const safe = Number.isFinite(kurus) ? Math.round(kurus) : 0;
  const sign = safe < 0 ? "-" : "";
  const abs = Math.abs(safe);
  const whole = Math.floor(abs / 100);
  const frac = String(abs % 100).padStart(2, "0");
  const wholeStr = String(whole).replace(/\B(?=(\d{3})+(?!\d))/g, ".");
  return `${sign}${wholeStr},${frac} TL`;
}

/**
 * Calculate BDDK minimum payment in integer kuruş and return the applied ratio.
 */
export function calculateBddkMinimumKurus(
  debtKurus: number,
  totalLimitKurus: number,
  rules: Partial<FinanceRules> = DEFAULT_FINANCE_RULES,
  customMinRatio: number | null = null,
): { minPaymentKurus: number; appliedRatio: number } {
  const threshold = Math.trunc(
    rules.limit_threshold_kurus ?? DEFAULT_FINANCE_RULES.limit_threshold_kurus,
  );
  const lowRatio =
    rules.low_tier_min_ratio ?? DEFAULT_FINANCE_RULES.low_tier_min_ratio;
  const highRatio =
    rules.high_tier_min_ratio ?? DEFAULT_FINANCE_RULES.high_tier_min_ratio;

  let appliedRatio: number;
  if (customMinRatio !== null && customMinRatio !== undefined) {
    appliedRatio = customMinRatio;
  } else if (Math.trunc(totalLimitKurus) <= threshold) {
    appliedRatio = lowRatio;
  } else {
    appliedRatio = highRatio;
  }

  const debt = Math.trunc(debtKurus);
  if (debt <= 0) {
    return { minPaymentKurus: 0, appliedRatio };
  }

  const rawMin = roundHalfUpScaled(debt, appliedRatio);
  const clamped = Math.max(0, Math.min(debt, rawMin));
  return { minPaymentKurus: clamped, appliedRatio };
}

/**
 * Simulate 1-month Turkish credit card interest + 15% KKDF + 15% BSMV in integer kuruş.
 */
export function simulateMonthlyInterestKurus(
  unpaidPrincipalKurus: number,
  unpaidMinKurus: number,
  monthlyContractualRate: number,
  monthlyOverdueRate: number,
  kkdfRate = 0.15,
  bsmvRate = 0.15,
): InterestSimulation {
  const principal = Math.max(0, Math.trunc(unpaidPrincipalKurus));
  const minUnpaid = Math.max(0, Math.trunc(unpaidMinKurus));

  const overdueBase = Math.max(0, Math.min(minUnpaid, principal));
  const contractualBase = Math.max(0, principal - overdueBase);

  const baseInterestKurus = roundHalfUpWeightedSum(
    contractualBase,
    monthlyContractualRate,
    overdueBase,
    monthlyOverdueRate,
  );
  const kkdfKurus = roundHalfUpScaled(baseInterestKurus, kkdfRate);
  const bsmvKurus = roundHalfUpScaled(baseInterestKurus, bsmvRate);
  const totalCostKurus = baseInterestKurus + kkdfKurus + bsmvKurus;

  return {
    unpaid_principal_kurus: principal,
    unpaid_min_kurus: minUnpaid,
    contractual_base_kurus: contractualBase,
    overdue_base_kurus: overdueBase,
    base_interest_kurus: baseInterestKurus,
    kkdf_kurus: kkdfKurus,
    bsmv_kurus: bsmvKurus,
    total_cost_kurus: totalCostKurus,
    monthly_contractual_rate: monthlyContractualRate,
    monthly_overdue_rate: monthlyOverdueRate,
    kkdf_rate: kkdfRate,
    bsmv_rate: bsmvRate,
  };
}

interface CalendarDate {
  year: number;
  month: number; // 1..12
  day: number; // 1..31
}

function parseCalendarInput(input?: Date | string): CalendarDate {
  if (typeof input === "string") {
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(input.trim());
    if (!m) {
      throw new Error(`Invalid YYYY-MM-DD reference date: ${input}`);
    }
    return {
      year: parseInt(m[1], 10),
      month: parseInt(m[2], 10),
      day: parseInt(m[3], 10),
    };
  }
  const d = input ?? new Date();
  return {
    year: d.getFullYear(),
    month: d.getMonth() + 1,
    day: d.getDate(),
  };
}

function formatCalendarDate(c: CalendarDate): string {
  const y = String(c.year).padStart(4, "0");
  const m = String(c.month).padStart(2, "0");
  const d = String(c.day).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

function daysInMonth(year: number, month: number): number {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

function clampedMonthDate(
  year: number,
  month: number,
  targetDay: number,
): CalendarDate {
  const maxDay = daysInMonth(year, month);
  return {
    year,
    month,
    day: Math.min(Math.max(1, targetDay), maxDay),
  };
}

function compareCalendarDates(a: CalendarDate, b: CalendarDate): number {
  if (a.year !== b.year) return a.year - b.year;
  if (a.month !== b.month) return a.month - b.month;
  return a.day - b.day;
}

function addCalendarDays(c: CalendarDate, offsetDays: number): CalendarDate {
  const utc = new Date(Date.UTC(c.year, c.month - 1, c.day + offsetDays));
  return {
    year: utc.getUTCFullYear(),
    month: utc.getUTCMonth() + 1,
    day: utc.getUTCDate(),
  };
}

function calendarDaysBetween(later: CalendarDate, earlier: CalendarDate): number {
  const tLater = Date.UTC(later.year, later.month - 1, later.day);
  const tEarlier = Date.UTC(earlier.year, earlier.month - 1, earlier.day);
  return Math.round((tLater - tEarlier) / 86_400_000);
}

function nextStatementDate(
  statementDay: number,
  today: CalendarDate,
): CalendarDate {
  const clampedDay = Math.max(1, min(31, Math.trunc(statementDay)));
  const currentCutoff = clampedMonthDate(today.year, today.month, clampedDay);
  if (
    today.day <= clampedDay &&
    compareCalendarDates(today, currentCutoff) <= 0
  ) {
    return currentCutoff;
  }

  const nextYear = today.month === 12 ? today.year + 1 : today.year;
  const nextMonth = today.month === 12 ? 1 : today.month + 1;
  return clampedMonthDate(nextYear, nextMonth, clampedDay);
}

function min(a: number, b: number): number {
  return a < b ? a : b;
}

export interface BestCardInput {
  id: string;
  bank_key?: BankKey | string;
  bank_name?: string;
  card_alias?: string;
  last4?: string | null;
  statement_day: number;
  due_day_offset?: number;
  available_limit_kurus?: number | null;
  total_limit_kurus?: number | null;
  is_active?: boolean | number;
}

/**
 * Rank active cards by longest interest-free grace period for a purchase made today.
 */
export function recommendBestCardToday(
  cards: readonly BestCardInput[],
  today?: Date | string,
): CardGraceRanking[] {
  const refToday = parseCalendarInput(today);
  const rankings: CardGraceRanking[] = [];

  for (const card of cards) {
    if (card.is_active !== undefined && !Boolean(card.is_active)) {
      continue;
    }

    const stmtDay = Math.max(1, Math.min(31, Math.trunc(card.statement_day)));
    const dueOffset = Math.max(0, Math.trunc(card.due_day_offset ?? 10));
    const nextStmt = nextStatementDate(stmtDay, refToday);
    const nextDue = addCalendarDays(nextStmt, dueOffset);
    const graceDays = calendarDaysBetween(nextDue, refToday);

    const nextStmtIso = formatCalendarDate(nextStmt);
    const nextDueIso = formatCalendarDate(nextDue);
    const bankKey = String(card.bank_key ?? "");
    const bankName = String(card.bank_name ?? bankKey);
    const cardAlias = String(card.card_alias ?? "");
    const last4 =
      card.last4 !== null && card.last4 !== undefined
        ? String(card.last4)
        : null;
    const availLimit = Math.max(
      0,
      Math.trunc(card.available_limit_kurus ?? 0),
    );
    const totalLimit = Math.max(0, Math.trunc(card.total_limit_kurus ?? 0));

    rankings.push({
      card_id: String(card.id),
      bank_key: bankKey,
      bank_name: bankName,
      card_alias: cardAlias,
      last4,
      statement_day: stmtDay,
      due_day_offset: dueOffset,
      next_statement_date: nextStmtIso,
      next_due_date: nextDueIso,
      grace_days: graceDays,
      available_limit_kurus: availLimit,
      total_limit_kurus: totalLimit,
      reason: `Hesap kesim ${nextStmtIso}, son ödeme ${nextDueIso} (${graceDays} gün faizsiz vade)`,
    });
  }

  rankings.sort((a, b) => {
    if (b.grace_days !== a.grace_days) {
      return b.grace_days - a.grace_days;
    }
    if (b.available_limit_kurus !== a.available_limit_kurus) {
      return b.available_limit_kurus - a.available_limit_kurus;
    }
    if (a.card_id < b.card_id) return -1;
    if (a.card_id > b.card_id) return 1;
    return 0;
  });

  return rankings;
}

export interface PlanStatementInput {
  id?: string;
  statement_id?: string;
  card_id: string;
  bank_key?: BankKey | string;
  bank_name?: string;
  card_alias?: string;
  due_date?: string | null;
  statement_debt_kurus?: number | null;
  remaining_statement_debt_kurus?: number | null;
  min_payment_kurus?: number | null;
  remaining_min_payment_kurus?: number | null;
  paid_amount_kurus?: number | null;
  monthly_interest_rate?: number | null;
  overdue_monthly_rate?: number | null;
}

interface WorkingStatement {
  statementId: string;
  cardId: string;
  bankKey: string;
  bankName: string;
  cardAlias: string;
  dueDate: string | null;
  dueSortKey: string;
  remainingDebtKurus: number;
  remainingMinKurus: number;
  contractualRate: number;
  overdueRate: number;
  allocatedMinKurus: number;
  allocatedExtraKurus: number;
}

function compareStrings(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

function resolveRemainingAmounts(
  stmt: PlanStatementInput,
): [number, number] {
  const stmtDebt = Math.max(0, Math.trunc(stmt.statement_debt_kurus ?? 0));
  const paid = Math.max(0, Math.trunc(stmt.paid_amount_kurus ?? 0));

  const remDebt =
    stmt.remaining_statement_debt_kurus !== null &&
    stmt.remaining_statement_debt_kurus !== undefined
      ? Math.max(0, Math.trunc(stmt.remaining_statement_debt_kurus))
      : Math.max(0, stmtDebt - paid);

  const minPayment = Math.max(0, Math.trunc(stmt.min_payment_kurus ?? 0));
  const remMin =
    stmt.remaining_min_payment_kurus !== null &&
    stmt.remaining_min_payment_kurus !== undefined
      ? Math.min(remDebt, Math.max(0, Math.trunc(stmt.remaining_min_payment_kurus)))
      : Math.min(remDebt, Math.max(0, minPayment - paid));

  return [remDebt, remMin];
}

function compareMinOrder(a: WorkingStatement, b: WorkingStatement): number {
  const dueCmp = compareStrings(a.dueSortKey, b.dueSortKey);
  if (dueCmp !== 0) return dueCmp;
  if (b.contractualRate !== a.contractualRate) {
    return b.contractualRate - a.contractualRate;
  }
  if (b.remainingDebtKurus !== a.remainingDebtKurus) {
    return b.remainingDebtKurus - a.remainingDebtKurus;
  }
  return compareStrings(a.statementId, b.statementId);
}

function compareSurplusOrder(
  a: WorkingStatement,
  b: WorkingStatement,
  strategy: PaymentStrategy,
): number {
  if (strategy === "avalanche") {
    if (b.contractualRate !== a.contractualRate) {
      return b.contractualRate - a.contractualRate;
    }
    if (b.remainingDebtKurus !== a.remainingDebtKurus) {
      return b.remainingDebtKurus - a.remainingDebtKurus;
    }
    const dueCmp = compareStrings(a.dueSortKey, b.dueSortKey);
    if (dueCmp !== 0) return dueCmp;
    return compareStrings(a.statementId, b.statementId);
  }
  if (strategy === "snowball") {
    const aAbove = Math.max(0, a.remainingDebtKurus - a.allocatedMinKurus);
    const bAbove = Math.max(0, b.remainingDebtKurus - b.allocatedMinKurus);
    if (aAbove !== bAbove) return aAbove - bAbove;
    if (a.remainingDebtKurus !== b.remainingDebtKurus) {
      return a.remainingDebtKurus - b.remainingDebtKurus;
    }
    if (b.contractualRate !== a.contractualRate) {
      return b.contractualRate - a.contractualRate;
    }
    return compareStrings(a.statementId, b.statementId);
  }
  const dueCmp = compareStrings(a.dueSortKey, b.dueSortKey);
  if (dueCmp !== 0) return dueCmp;
  if (b.contractualRate !== a.contractualRate) {
    return b.contractualRate - a.contractualRate;
  }
  if (b.remainingDebtKurus !== a.remainingDebtKurus) {
    return b.remainingDebtKurus - a.remainingDebtKurus;
  }
  return compareStrings(a.statementId, b.statementId);
}

/**
 * Allocate monthly budget across unpaid statements: minimums first (earliest due date),
 * then surplus by `avalanche`, `snowball`, or `nearest_due`.
 */
export function generatePaymentPlan(
  statements: readonly PlanStatementInput[],
  budgetKurus: number,
  strategy: PaymentStrategy,
  rules: Partial<FinanceRules> = DEFAULT_FINANCE_RULES,
): PaymentPlanResult {
  if (!VALID_STRATEGIES.has(strategy)) {
    throw new Error(`Unsupported strategy ${String(strategy)}`);
  }
  if (budgetKurus < 0) {
    throw new Error("budgetKurus must be non-negative");
  }

  const defaultContractual =
    rules.contractual_monthly_rate ??
    DEFAULT_FINANCE_RULES.contractual_monthly_rate;
  const defaultOverdue =
    rules.overdue_monthly_rate ?? DEFAULT_FINANCE_RULES.overdue_monthly_rate;
  const kkdfRate = rules.kkdf_rate ?? DEFAULT_FINANCE_RULES.kkdf_rate;
  const bsmvRate = rules.bsmv_rate ?? DEFAULT_FINANCE_RULES.bsmv_rate;

  const working: WorkingStatement[] = [];
  for (const stmt of statements) {
    const [remDebt, remMin] = resolveRemainingAmounts(stmt);
    if (remDebt <= 0) {
      continue;
    }

    const cRate =
      stmt.monthly_interest_rate !== null &&
      stmt.monthly_interest_rate !== undefined
        ? stmt.monthly_interest_rate
        : defaultContractual;
    const oRate =
      stmt.overdue_monthly_rate !== null &&
      stmt.overdue_monthly_rate !== undefined
        ? stmt.overdue_monthly_rate
        : Math.max(cRate, defaultOverdue);
    const dueStr =
      typeof stmt.due_date === "string" && stmt.due_date.trim().length > 0
        ? stmt.due_date.trim()
        : null;

    working.push({
      statementId: String(stmt.id ?? stmt.statement_id ?? ""),
      cardId: String(stmt.card_id),
      bankKey: String(stmt.bank_key ?? ""),
      bankName: String(stmt.bank_name ?? stmt.bank_key ?? ""),
      cardAlias: String(stmt.card_alias ?? ""),
      dueDate: dueStr,
      dueSortKey: dueStr ?? "9999-12-31",
      remainingDebtKurus: remDebt,
      remainingMinKurus: remMin,
      contractualRate: cRate,
      overdueRate: oRate,
      allocatedMinKurus: 0,
      allocatedExtraKurus: 0,
    });
  }

  const budget = Math.trunc(budgetKurus);
  const totalRemainingDebt = working.reduce(
    (sum, item) => sum + item.remainingDebtKurus,
    0,
  );
  const totalRequiredMin = working.reduce(
    (sum, item) => sum + item.remainingMinKurus,
    0,
  );
  const shortfallKurus = Math.max(0, totalRequiredMin - budget);
  let remainingBudget = budget;

  // Step 1: Mandatory Minimum Protection
  const minOrder = [...working].sort(compareMinOrder);
  for (const item of minOrder) {
    if (remainingBudget <= 0) {
      break;
    }
    const allocMin = Math.min(item.remainingMinKurus, remainingBudget);
    item.allocatedMinKurus = allocMin;
    remainingBudget -= allocMin;
  }

  // Step 2: Surplus Allocation
  const surplusOrder = [...working].sort((a, b) =>
    compareSurplusOrder(a, b, strategy),
  );
  for (const item of surplusOrder) {
    if (remainingBudget <= 0) {
      break;
    }
    const headroom = Math.max(
      0,
      item.remainingDebtKurus - item.allocatedMinKurus,
    );
    if (headroom <= 0) {
      continue;
    }
    const extra = Math.min(headroom, remainingBudget);
    item.allocatedExtraKurus = extra;
    remainingBudget -= extra;
  }

  // Step 3: Interest Impact
  const displayOrder = shortfallKurus > 0 ? minOrder : surplusOrder;
  const allocations: CardAllocation[] = [];
  let totalProjected = 0;
  let totalBaseline = 0;

  for (const item of displayOrder) {
    const allocTotal = item.allocatedMinKurus + item.allocatedExtraKurus;
    const postUnpaid = Math.max(0, item.remainingDebtKurus - allocTotal);
    const postUnpaidMin = Math.max(
      0,
      item.remainingMinKurus - item.allocatedMinKurus,
    );

    const projectedSim = simulateMonthlyInterestKurus(
      postUnpaid,
      postUnpaidMin,
      item.contractualRate,
      item.overdueRate,
      kkdfRate,
      bsmvRate,
    );
    const baselineUnpaid = Math.max(
      0,
      item.remainingDebtKurus - item.remainingMinKurus,
    );
    const baselineSim = simulateMonthlyInterestKurus(
      baselineUnpaid,
      0,
      item.contractualRate,
      item.overdueRate,
      kkdfRate,
      bsmvRate,
    );

    const saved =
      baselineSim.total_cost_kurus - projectedSim.total_cost_kurus;
    totalProjected += projectedSim.total_cost_kurus;
    totalBaseline += baselineSim.total_cost_kurus;

    allocations.push({
      statement_id: item.statementId,
      card_id: item.cardId,
      bank_key: item.bankKey,
      bank_name: item.bankName,
      card_alias: item.cardAlias,
      due_date: item.dueDate,
      remaining_debt_kurus: item.remainingDebtKurus,
      remaining_min_kurus: item.remainingMinKurus,
      allocated_min_kurus: item.allocatedMinKurus,
      allocated_extra_kurus: item.allocatedExtraKurus,
      allocated_total_kurus: allocTotal,
      post_plan_unpaid_kurus: postUnpaid,
      monthly_interest_rate: item.contractualRate,
      projected_monthly_interest_kurus: projectedSim.total_cost_kurus,
      baseline_min_only_interest_kurus: baselineSim.total_cost_kurus,
      interest_saved_kurus: saved,
      min_covered: item.allocatedMinKurus >= item.remainingMinKurus,
    });
  }

  return {
    strategy,
    budget_kurus: budget,
    total_remaining_debt_kurus: totalRemainingDebt,
    total_required_min_kurus: totalRequiredMin,
    total_allocated_kurus: budget - remainingBudget,
    unallocated_budget_kurus: remainingBudget,
    shortfall_kurus: shortfallKurus,
    total_projected_monthly_interest_kurus: totalProjected,
    total_baseline_min_only_interest_kurus: totalBaseline,
    total_interest_saved_kurus: totalBaseline - totalProjected,
    allocations,
  };
}

export interface OptimisticStatementReconcileParams {
  existing: Statement | null | undefined;
  input: StatementUpsertInput;
  card?: {
    total_limit_kurus: number;
    custom_min_ratio: number | null;
  } | null;
  rules?: Partial<FinanceRules>;
  fallbackId: string;
  nowIso?: string;
}

function computeStatementStatus(
  remainingDebtKurus: number,
  minPaymentKurus: number,
  remainingMinKurus: number,
  paidAmountKurus: number,
): StatementStatus {
  if (remainingDebtKurus <= 0) {
    return "paid";
  }
  if (
    (minPaymentKurus > 0 && remainingMinKurus <= 0) ||
    (minPaymentKurus === 0 && paidAmountKurus > 0)
  ) {
    return "min_paid";
  }
  return "unpaid";
}

function serializeAuditPayload(
  raw: string | Record<string, unknown> | null | undefined,
): string | null {
  if (raw === null || raw === undefined) {
    return null;
  }
  if (typeof raw === "string") {
    return raw;
  }
  return JSON.stringify(raw);
}

/**
 * Reconcile an offline statement upsert optimistically with 1:1 parity to
 * `server/app/finance/router.py:_upsert_statement_in_conn`, preserving existing
 * statement IDs and prior payments across `sync_remaining`, `preserve_payments`, and `replace`.
 */
export function buildOptimisticStatementReconciliation(
  params: OptimisticStatementReconcileParams,
): Statement {
  const {
    existing,
    input,
    card,
    rules = DEFAULT_FINANCE_RULES,
    fallbackId,
    nowIso = new Date().toISOString(),
  } = params;

  const currency = (input.currency ?? "TRY").trim().toUpperCase() || "TRY";
  const periodKey =
    input.period_key?.trim() ||
    (input.statement_date ? input.statement_date.slice(0, 7) : nowIso.slice(0, 7));

  if (!existing) {
    const stmtDebt =
      input.statement_debt_kurus !== null &&
      input.statement_debt_kurus !== undefined
        ? Math.max(0, Math.trunc(input.statement_debt_kurus))
        : Math.max(0, Math.trunc(input.remaining_statement_debt_kurus ?? 0));

    let paid =
      input.paid_amount_kurus !== null && input.paid_amount_kurus !== undefined
        ? Math.max(0, Math.trunc(input.paid_amount_kurus))
        : 0;

    let remDebt: number;
    if (
      input.remaining_statement_debt_kurus !== null &&
      input.remaining_statement_debt_kurus !== undefined
    ) {
      remDebt = Math.max(0, Math.trunc(input.remaining_statement_debt_kurus));
      if (
        (input.paid_amount_kurus === null ||
          input.paid_amount_kurus === undefined) &&
        stmtDebt > remDebt
      ) {
        paid = stmtDebt - remDebt;
      }
    } else {
      remDebt = Math.max(0, stmtDebt - paid);
    }

    const minPay =
      input.min_payment_kurus !== null && input.min_payment_kurus !== undefined
        ? Math.max(0, Math.trunc(input.min_payment_kurus))
        : calculateBddkMinimumKurus(
            stmtDebt,
            card?.total_limit_kurus ?? 0,
            rules,
            card?.custom_min_ratio ?? null,
          ).minPaymentKurus;

    const remMin =
      input.remaining_min_payment_kurus !== null &&
      input.remaining_min_payment_kurus !== undefined
        ? Math.min(
            remDebt,
            Math.max(0, Math.trunc(input.remaining_min_payment_kurus)),
          )
        : Math.min(remDebt, Math.max(0, minPay - paid));

    const unbilled = Math.max(0, Math.trunc(input.unbilled_spending_kurus ?? 0));
    const stmtId =
      input.id && input.id.trim().length > 0 ? input.id.trim() : fallbackId;

    return {
      id: stmtId,
      card_id: input.card_id,
      period_key: periodKey,
      currency,
      statement_date: input.statement_date ?? null,
      due_date: input.due_date ?? null,
      statement_debt_kurus: stmtDebt,
      remaining_statement_debt_kurus: remDebt,
      min_payment_kurus: minPay,
      remaining_min_payment_kurus: remMin,
      unbilled_spending_kurus: unbilled,
      paid_amount_kurus: paid,
      status: computeStatementStatus(remDebt, minPay, remMin, paid),
      verification_status: input.verification_status ?? "verified",
      ocr_audit_json: serializeAuditPayload(input.ocr_audit_json),
      created_at: nowIso,
      updated_at: nowIso,
    };
  }

  const prevStmtDebt = existing.statement_debt_kurus;
  const prevMinPay = existing.min_payment_kurus;
  const prevPaid = existing.paid_amount_kurus;
  const mode = input.reconcile_mode ?? "preserve_payments";

  let stmtDebt: number;
  let paid: number;
  let remDebt: number;
  let minPay: number;
  let remMin: number;

  if (mode === "replace") {
    stmtDebt =
      input.statement_debt_kurus !== null &&
      input.statement_debt_kurus !== undefined
        ? Math.max(0, Math.trunc(input.statement_debt_kurus))
        : prevStmtDebt;
    paid =
      input.paid_amount_kurus !== null && input.paid_amount_kurus !== undefined
        ? Math.max(0, Math.trunc(input.paid_amount_kurus))
        : 0;
    if (
      input.remaining_statement_debt_kurus !== null &&
      input.remaining_statement_debt_kurus !== undefined
    ) {
      remDebt = Math.max(0, Math.trunc(input.remaining_statement_debt_kurus));
      if (
        (input.paid_amount_kurus === null ||
          input.paid_amount_kurus === undefined) &&
        stmtDebt > remDebt
      ) {
        paid = stmtDebt - remDebt;
      }
    } else {
      remDebt = Math.max(0, stmtDebt - paid);
    }
    minPay =
      input.min_payment_kurus !== null && input.min_payment_kurus !== undefined
        ? Math.max(0, Math.trunc(input.min_payment_kurus))
        : prevMinPay;
    remMin =
      input.remaining_min_payment_kurus !== null &&
      input.remaining_min_payment_kurus !== undefined
        ? Math.min(
            remDebt,
            Math.max(0, Math.trunc(input.remaining_min_payment_kurus)),
          )
        : Math.min(remDebt, Math.max(0, minPay - paid));
  } else {
    if (mode === "sync_remaining") {
      if (
        input.statement_debt_kurus === null ||
        input.statement_debt_kurus === undefined
      ) {
        stmtDebt = prevStmtDebt;
      } else if (
        input.remaining_statement_debt_kurus !== null &&
        input.remaining_statement_debt_kurus !== undefined &&
        Math.trunc(input.statement_debt_kurus) ===
          Math.trunc(input.remaining_statement_debt_kurus) &&
        prevPaid > 0 &&
        prevStmtDebt > Math.trunc(input.remaining_statement_debt_kurus)
      ) {
        stmtDebt = prevStmtDebt;
      } else {
        stmtDebt = Math.max(0, Math.trunc(input.statement_debt_kurus));
      }
    } else {
      stmtDebt =
        input.statement_debt_kurus !== null &&
        input.statement_debt_kurus !== undefined
          ? Math.max(0, Math.trunc(input.statement_debt_kurus))
          : prevStmtDebt;
    }

    paid = prevPaid;
    const expectedRem = Math.max(0, stmtDebt - paid);
    if (
      input.remaining_statement_debt_kurus !== null &&
      input.remaining_statement_debt_kurus !== undefined
    ) {
      const scannedRem = Math.max(
        0,
        Math.trunc(input.remaining_statement_debt_kurus),
      );
      remDebt = Math.min(scannedRem, expectedRem);
      paid = Math.max(prevPaid, stmtDebt - remDebt);
    } else {
      remDebt = expectedRem;
    }

    minPay =
      input.min_payment_kurus !== null && input.min_payment_kurus !== undefined
        ? Math.max(0, Math.trunc(input.min_payment_kurus))
        : prevMinPay;
    const expectedRemMin = Math.min(remDebt, Math.max(0, minPay - paid));
    if (
      input.remaining_min_payment_kurus !== null &&
      input.remaining_min_payment_kurus !== undefined &&
      mode === "sync_remaining"
    ) {
      remMin = Math.min(
        Math.max(0, Math.trunc(input.remaining_min_payment_kurus)),
        expectedRemMin,
      );
    } else {
      remMin = expectedRemMin;
    }
  }

  return {
    id: existing.id,
    card_id: input.card_id,
    period_key: existing.period_key || periodKey,
    currency: existing.currency || currency,
    statement_date:
      input.statement_date !== undefined && input.statement_date !== null
        ? input.statement_date
        : existing.statement_date,
    due_date:
      input.due_date !== undefined && input.due_date !== null
        ? input.due_date
        : existing.due_date,
    statement_debt_kurus: stmtDebt,
    remaining_statement_debt_kurus: remDebt,
    min_payment_kurus: minPay,
    remaining_min_payment_kurus: remMin,
    unbilled_spending_kurus:
      input.unbilled_spending_kurus !== null &&
      input.unbilled_spending_kurus !== undefined
        ? Math.max(0, Math.trunc(input.unbilled_spending_kurus))
        : existing.unbilled_spending_kurus,
    paid_amount_kurus: paid,
    status: computeStatementStatus(remDebt, minPay, remMin, paid),
    verification_status:
      input.verification_status ?? existing.verification_status,
    ocr_audit_json:
      input.ocr_audit_json !== undefined && input.ocr_audit_json !== null
        ? serializeAuditPayload(input.ocr_audit_json)
        : existing.ocr_audit_json,
    created_at: existing.created_at,
    updated_at: nowIso,
  };
}
