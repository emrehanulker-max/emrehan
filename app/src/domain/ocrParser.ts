import {
  BANK_PROFILES,
  detectBankKey,
  normalizeTrSpaceless,
  normalizeTrText,
} from "./bankProfiles";
import type {
  BankKey,
  CanonicalFieldKey,
  ExtractedField,
  OcrBbox,
  OcrTextBlock,
  ParsedAmount,
  ParsedCardStatement,
} from "./types";

const CURRENCY_PREFIX_RE = /^(?:₺|TL|TRY)\s*/i;
const CURRENCY_SUFFIX_RE = /(?:\s*(?:₺|TL|TRY|tl|t))+$/i;
const STRICT_TR_GROUPED_RE = /^[+-]?\d{1,3}(?:\.\d{3})+,\d{2}$/;
const STRICT_TR_PLAIN_RE = /^[+-]?\d+,\d{2}$/;
const ANY_DIGIT_RE = /\d/;
const NON_NUMERIC_ALPHA_RE = /[a-zA-ZçğıöşüÇĞİÖŞÜ]/;
const PURE_NUMERIC_CHAR_RE = /^[+-]?[\d.,\s]+$/;

// All date/token regexes avoid lookbehind for 100% compatibility with React Native Hermes.
const ISO_DATE_SRC = "(\\d{4})-(\\d{2})-(\\d{2})(?!\\d)";
const NUMERIC_DATE_SRC = "(\\d{1,2})[./-](\\d{1,2})[./-](\\d{4})(?!\\d)";
const TEXT_DATE_FULL_SRC = "(\\d{1,2})\\s*([a-z]+)\\s*(\\d{4})(?!\\d)";
const TEXT_DATE_NO_YEAR_SRC = "(\\d{1,2})\\s*([a-z]{3,})(?!\\d)";
const SHORT_NUMERIC_DATE_SRC = "(\\d{1,2})[./](\\d{1,2})(?!\\d|[.,]\\d)";

const TR_MONTHS: Readonly<Record<string, number>> = {
  ocak: 1,
  oca: 1,
  subat: 2,
  sub: 2,
  mart: 3,
  mar: 3,
  nisan: 4,
  nis: 4,
  mayis: 5,
  mayls: 5,
  may: 5,
  haziran: 6,
  hazlran: 6,
  haz: 6,
  temmuz: 7,
  tem: 7,
  agustos: 8,
  agu: 8,
  eylul: 9,
  eyl: 9,
  ekim: 10,
  eki: 10,
  kasim: 11,
  kaslm: 11,
  kas: 11,
  aralik: 12,
  arallk: 12,
  ara: 12,
};

function findMatchWithBoundary(
  input: string,
  patternSrc: string,
  disallowedBeforeRe: RegExp,
): RegExpExecArray | null {
  const re = new RegExp(patternSrc, "g");
  let match: RegExpExecArray | null = re.exec(input);
  while (match !== null) {
    const idx = match.index;
    if (idx === 0 || !disallowedBeforeRe.test(input[idx - 1])) {
      return match;
    }
    if (re.lastIndex === idx) {
      re.lastIndex += 1;
    }
    match = re.exec(input);
  }
  return null;
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function stripCurrencyTokens(raw: string): string {
  let cleaned = raw.trim();
  cleaned = cleaned.replace(CURRENCY_PREFIX_RE, "").trim();
  cleaned = cleaned.replace(CURRENCY_SUFFIX_RE, "").trim();
  cleaned = cleaned.replace(CURRENCY_PREFIX_RE, "").trim();
  cleaned = cleaned.replace(/^([+-])\s+/, "$1");
  return cleaned;
}

/**
 * Parse strict Turkish monetary amounts into integer kuruş; flag ambiguous inputs
 * (`14,250.75`, `14.250`, etc.) instead of silently coercing them.
 */
export function parseTryKurus(raw: string): ParsedAmount {
  if (!raw || !ANY_DIGIT_RE.test(raw)) {
    return { kurus: null, ambiguous: false, reason: null, raw };
  }

  const cleaned = stripCurrencyTokens(raw);
  if (!cleaned || !ANY_DIGIT_RE.test(cleaned)) {
    return { kurus: null, ambiguous: false, reason: null, raw };
  }

  if (NON_NUMERIC_ALPHA_RE.test(cleaned) || !PURE_NUMERIC_CHAR_RE.test(cleaned)) {
    return { kurus: null, ambiguous: false, reason: null, raw };
  }

  const compact = cleaned.replace(/\s+/g, "");

  if (
    STRICT_TR_GROUPED_RE.test(compact) ||
    STRICT_TR_PLAIN_RE.test(compact)
  ) {
    const sign = compact.startsWith("-") ? -1 : 1;
    const unsigned = compact.replace(/^[+-]/, "");
    const commaIdx = unsigned.indexOf(",");
    const wholeStr = unsigned.slice(0, commaIdx).replace(/\./g, "");
    const fracStr = unsigned.slice(commaIdx + 1);
    const whole = parseInt(wholeStr, 10);
    const frac = parseInt(fracStr, 10);
    const unsignedKurus = whole * 100 + frac;
    const kurus = unsignedKurus === 0 ? 0 : sign * unsignedKurus;
    return {
      kurus,
      ambiguous: false,
      reason: null,
      raw,
    };
  }

  let reason: string;
  if (compact.includes(",") && compact.includes(".")) {
    const lastDot = compact.lastIndexOf(".");
    const lastComma = compact.lastIndexOf(",");
    if (lastDot > lastComma) {
      reason = "Belirsiz para biçimi: ABD/İngilizce noktalı ondalık (14,250.75)";
    } else {
      reason = "Belirsiz noktalama/basamak gruplaması";
    }
  } else if (compact.includes(".") && !compact.includes(",")) {
    reason = "Kuruş hanesi (virgül) olmayan noktalı tutar";
  } else if (compact.includes(",")) {
    reason = "Virgülden sonra tam 2 kuruş hanesi bekleniyor";
  } else {
    reason = "Kuruş ayracı (,00) eksik tam sayı tutar";
  }

  return { kurus: null, ambiguous: true, reason, raw };
}

function safeIsoDate(year: number, month: number, day: number): string | null {
  if (month < 1 || month > 12 || day < 1 || day > 31) {
    return null;
  }
  const d = new Date(Date.UTC(year, month - 1, day));
  if (
    d.getUTCFullYear() !== year ||
    d.getUTCMonth() !== month - 1 ||
    d.getUTCDate() !== day
  ) {
    return null;
  }
  return `${String(year).padStart(4, "0")}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

/**
 * Parse Turkish numeric or month-name dates into ISO `YYYY-MM-DD`.
 */
export function parseTrDate(
  raw: string,
  refYear?: number | null,
): string | null {
  if (!raw || !raw.trim()) {
    return null;
  }

  const isoMatch = findMatchWithBoundary(raw, ISO_DATE_SRC, /\d/);
  if (isoMatch) {
    return safeIsoDate(
      parseInt(isoMatch[1], 10),
      parseInt(isoMatch[2], 10),
      parseInt(isoMatch[3], 10),
    );
  }

  const numMatch = findMatchWithBoundary(raw, NUMERIC_DATE_SRC, /\d/);
  if (numMatch) {
    return safeIsoDate(
      parseInt(numMatch[3], 10),
      parseInt(numMatch[2], 10),
      parseInt(numMatch[1], 10),
    );
  }

  const norm = normalizeTrText(raw);
  const textFull = findMatchWithBoundary(norm, TEXT_DATE_FULL_SRC, /\d/);
  if (textFull) {
    const day = parseInt(textFull[1], 10);
    const monthToken = textFull[2];
    const year = parseInt(textFull[3], 10);
    const month = TR_MONTHS[monthToken];
    if (month !== undefined) {
      return safeIsoDate(year, month, day);
    }
  }

  const textNoYear = findMatchWithBoundary(norm, TEXT_DATE_NO_YEAR_SRC, /\d/);
  if (textNoYear) {
    const day = parseInt(textNoYear[1], 10);
    const monthToken = textNoYear[2];
    const month = TR_MONTHS[monthToken];
    if (month !== undefined) {
      const year =
        refYear !== null && refYear !== undefined
          ? refYear
          : new Date().getFullYear();
      return safeIsoDate(year, month, day);
    }
  }

  if (refYear !== null && refYear !== undefined) {
    const shortNum = findMatchWithBoundary(
      raw.trim(),
      SHORT_NUMERIC_DATE_SRC,
      /\d/,
    );
    if (shortNum) {
      return safeIsoDate(
        refYear,
        parseInt(shortNum[2], 10),
        parseInt(shortNum[1], 10),
      );
    }
  }

  return null;
}

interface LabelRule {
  fieldKey: CanonicalFieldKey;
  rawLabel: string;
  normLabel: string;
  spacelessLabel: string;
}

function buildLabelRules(bankKey: BankKey | null): {
  rules: LabelRule[];
  forbidden: readonly string[];
} {
  const merged = new Map<CanonicalFieldKey, string[]>();
  const forbidden: string[] = [];

  if (bankKey !== null && bankKey in BANK_PROFILES) {
    const profile = BANK_PROFILES[bankKey];
    for (const [fkey, labels] of Object.entries(profile.fieldLabels) as Array<
      [CanonicalFieldKey, readonly string[]]
    >) {
      merged.set(fkey, [...labels]);
    }
    forbidden.push(...profile.forbiddenNeighbors);
  } else {
    for (const prof of Object.values(BANK_PROFILES)) {
      for (const [fkey, labels] of Object.entries(prof.fieldLabels) as Array<
        [CanonicalFieldKey, readonly string[]]
      >) {
        let bucket = merged.get(fkey);
        if (!bucket) {
          bucket = [];
          merged.set(fkey, bucket);
        }
        for (const lbl of labels) {
          if (!bucket.includes(lbl)) {
            bucket.push(lbl);
          }
        }
      }
      for (const fTok of prof.forbiddenNeighbors) {
        if (!forbidden.includes(fTok)) {
          forbidden.push(fTok);
        }
      }
    }
  }

  const rules: LabelRule[] = [];
  for (const [fkey, labels] of merged.entries()) {
    for (const lbl of labels) {
      rules.push({
        fieldKey: fkey,
        rawLabel: lbl,
        normLabel: normalizeTrText(lbl),
        spacelessLabel: normalizeTrSpaceless(lbl),
      });
    }
  }

  rules.sort((a, b) => {
    if (b.spacelessLabel.length !== a.spacelessLabel.length) {
      return b.spacelessLabel.length - a.spacelessLabel.length;
    }
    return b.normLabel.length - a.normLabel.length;
  });

  return { rules, forbidden };
}

function isForbiddenBlock(
  text: string,
  forbiddenTokens: readonly string[],
): boolean {
  const norm = normalizeTrText(text);
  const spaceless = normalizeTrSpaceless(text);
  if (!norm) {
    return false;
  }

  for (const token of forbiddenTokens) {
    const tokNorm = normalizeTrText(token);
    const tokSpaceless = normalizeTrSpaceless(token);
    const boundaryHit = findMatchWithBoundary(
      norm,
      `${escapeRegExp(tokNorm)}(?![a-z0-9])`,
      /[a-z0-9]/,
    );
    if (boundaryHit !== null) {
      return true;
    }
    if (tokSpaceless.length >= 6 && spaceless.includes(tokSpaceless)) {
      return true;
    }
  }
  return false;
}

function splitTailAfterNTokens(text: string, tokenCount: number): string {
  const trimmed = text.trim();
  const wsRe = /\s+/g;
  let seen = 0;
  let lastEnd = 0;
  let m: RegExpExecArray | null = wsRe.exec(trimmed);
  while (m !== null) {
    seen += 1;
    lastEnd = m.index + m[0].length;
    if (seen >= tokenCount) {
      return trimmed.slice(lastEnd);
    }
    m = wsRe.exec(trimmed);
  }
  return "";
}

function extractInlineTail(blockText: string, rule: LabelRule): string | null {
  const normFull = normalizeTrText(blockText);
  const spacelessFull = normalizeTrSpaceless(blockText);

  if (normFull.startsWith(rule.normLabel)) {
    const afterPos = rule.normLabel.length;
    if (afterPos < normFull.length && /[a-z]/.test(normFull[afterPos])) {
      return null;
    }

    const tokenCount = rule.normLabel.split(" ").length;
    const wordTok = "[a-zA-ZçğıöşüÇĞİÖŞÜ]+";
    const lastTok = "[a-zA-ZçğıöşüÇĞİÖŞÜ]+(?:1(?=[\\s:]|$))?";
    const parts = [
      ...new Array<string>(Math.max(0, tokenCount - 1)).fill(wordTok),
      lastTok,
    ];
    const pattern = new RegExp(`^\\s*${parts.join("[\\s:\\-]+")}`);
    const match = pattern.exec(blockText);
    if (match) {
      const tail = blockText.slice(match[0].length);
      return tail.replace(/^(?:[\s:]+|-\s+)+/, "").trim();
    }

    const fallbackTail = splitTailAfterNTokens(blockText, tokenCount);
    return fallbackTail.replace(/^(?:[\s:]+|-\s+)+/, "").trim();
  }

  if (spacelessFull.startsWith(rule.spacelessLabel)) {
    const dateMatch =
      /(\d{1,2}[./-]\d{1,2}[./-]\d{2,4}|\d{1,2}\s*[a-zA-ZçğıöşüÇĞİÖŞÜ]{3,}\s*\d{4})/.exec(
        blockText,
      );
    if (dateMatch) {
      return dateMatch[1];
    }
    const amtMatch =
      /([+-]?\d[\d.,]*\s*(?:₺|TL|TRY|tl|t)?)\s*$/.exec(blockText);
    if (amtMatch) {
      return amtMatch[1];
    }
    return "";
  }

  return null;
}

function matchLabelRule(
  blockText: string,
  rules: readonly LabelRule[],
): { rule: LabelRule; inlineTail: string } | null {
  const normFull = normalizeTrText(blockText);
  if (!normFull) {
    return null;
  }

  for (const rule of rules) {
    const tail = extractInlineTail(blockText, rule);
    if (tail === null) {
      continue;
    }
    if (!tail && normFull.length > rule.normLabel.length + 20) {
      continue;
    }
    return { rule, inlineTail: tail };
  }
  return null;
}

function round4(val: number): number {
  return Math.round(val * 10000) / 10000;
}

function round6(val: number): number {
  return Math.round(val * 1_000_000) / 1_000_000;
}

function unionBbox(b1: OcrBbox, b2: OcrBbox): OcrBbox {
  const x1 = Math.min(b1[0], b2[0]);
  const y1 = Math.min(b1[1], b2[1]);
  const x2 = Math.max(b1[0] + b1[2], b2[0] + b2[2]);
  const y2 = Math.max(b1[1] + b1[3], b2[1] + b2[3]);
  return [
    round6(Math.max(0, x1)),
    round6(Math.max(0, y1)),
    round6(Math.min(1, x2 - x1)),
    round6(Math.min(1, y2 - y1)),
  ];
}

function sameHorizontalRow(
  lblBbox: OcrBbox,
  valBbox: OcrBbox,
): [boolean, number, number] {
  const [lx, ly, lw, lh] = lblBbox;
  const [vx, vy, , vh] = valBbox;
  const cyLbl = ly + lh * 0.5;
  const cyVal = vy + vh * 0.5;
  const dy = Math.abs(cyVal - cyLbl);
  const rowTol = Math.max(0.035, 1.4 * lh);
  if (dy > rowTol) {
    return [false, 0, dy];
  }
  if (vx < lx - 0.02) {
    return [false, 0, dy];
  }
  const horizGap = Math.max(0, vx - (lx + lw));
  return [true, horizGap, dy];
}

function directlyBelow(
  lblBbox: OcrBbox,
  valBbox: OcrBbox,
): [boolean, number, number] {
  const [lx, ly, lw, lh] = lblBbox;
  const [vx, vy, vw, vh] = valBbox;
  const lblBottom = ly + lh;
  const vGap = vy - lblBottom;
  const cyLbl = ly + lh * 0.5;
  const cyVal = vy + vh * 0.5;
  if (!(vGap >= -0.004 && vGap <= 0.07 && cyVal > cyLbl)) {
    return [false, 0, 0];
  }
  const overlapX = Math.min(lx + lw, vx + vw) - Math.max(lx, vx);
  const cxLbl = lx + lw * 0.5;
  const cxVal = vx + vw * 0.5;
  if (overlapX < -0.06 && Math.abs(cxVal - cxLbl) > 0.22) {
    return [false, 0, 0];
  }
  return [true, Math.max(0, vGap), Math.abs(cxVal - cxLbl)];
}

function hasInterveningLabel(
  lblIdx: number,
  valIdx: number,
  labelIndices: ReadonlySet<number>,
  blocks: readonly OcrTextBlock[],
  horizontal: boolean,
): boolean {
  const lb = blocks[lblIdx].bbox;
  const vb = blocks[valIdx].bbox;
  for (const otherIdx of labelIndices) {
    if (otherIdx === lblIdx || otherIdx === valIdx) {
      continue;
    }
    const ob = blocks[otherIdx].bbox;
    if (horizontal) {
      const cyL = lb[1] + lb[3] * 0.5;
      const cyO = ob[1] + ob[3] * 0.5;
      if (Math.abs(cyO - cyL) <= Math.max(0.035, 1.4 * lb[3])) {
        if (lb[0] < ob[0] && ob[0] < vb[0]) {
          return true;
        }
      }
    } else {
      const lblBottom = lb[1] + lb[3];
      const cyL = lb[1] + lb[3] * 0.5;
      const cyO = ob[1] + ob[3] * 0.5;
      const cyV = vb[1] + vb[3] * 0.5;
      if (lblBottom - 0.004 <= ob[1] && cyO < cyV) {
        const overlapX =
          Math.min(lb[0] + lb[2], ob[0] + ob[2]) - Math.max(lb[0], ob[0]);
        if (overlapX > -0.04) {
          return true;
        }
      }
      if (cyO > cyL && sameHorizontalRow(ob, vb)[0]) {
        return true;
      }
    }
  }
  return false;
}

function isNumericOrDateBlock(
  text: string,
  refYear: number | null,
): boolean {
  if (parseTrDate(text, refYear) !== null) {
    return true;
  }
  const parsedAmt = parseTryKurus(text);
  return parsedAmt.kurus !== null || parsedAmt.ambiguous;
}

function hasInlineNumericOrDate(
  text: string,
  refYear: number | null,
): boolean {
  if (parseTrDate(text, refYear) !== null) {
    return true;
  }
  const matches = text.match(/[+-]?\d[\d.,]*(?:\s*(?:₺|TL|TRY|tl|t))?/g);
  if (!matches) {
    return false;
  }
  for (const token of matches) {
    const parsed = parseTryKurus(token);
    if (parsed.kurus !== null || parsed.ambiguous) {
      return true;
    }
  }
  return false;
}

interface ParsedFieldValue {
  matched: boolean;
  value: number | string | null;
  ambiguous: boolean;
  reason: string | null;
}

function parseValueForField(
  fieldKey: CanonicalFieldKey,
  rawText: string,
  refYear: number | null,
): ParsedFieldValue {
  if (fieldKey === "statement_date" || fieldKey === "due_date") {
    const isoDate = parseTrDate(rawText, refYear);
    if (isoDate !== null) {
      return { matched: true, value: isoDate, ambiguous: false, reason: null };
    }
    return { matched: false, value: null, ambiguous: false, reason: null };
  }

  const lowerRaw = rawText.toLowerCase();
  if (
    parseTrDate(rawText, null) !== null &&
    !lowerRaw.includes("tl") &&
    !rawText.includes("₺")
  ) {
    return { matched: false, value: null, ambiguous: false, reason: null };
  }

  const parsedAmt = parseTryKurus(rawText);
  if (parsedAmt.kurus !== null) {
    return {
      matched: true,
      value: parsedAmt.kurus,
      ambiguous: false,
      reason: null,
    };
  }
  if (parsedAmt.ambiguous) {
    return {
      matched: true,
      value: null,
      ambiguous: true,
      reason: parsedAmt.reason,
    };
  }
  return { matched: false, value: null, ambiguous: false, reason: null };
}

type RankTuple = [number, number, number];

function isRankBetter(
  candidate: RankTuple,
  current: RankTuple | null,
): boolean {
  if (current === null) return true;
  if (candidate[0] !== current[0]) return candidate[0] < current[0];
  if (candidate[1] !== current[1]) return candidate[1] < current[1];
  return candidate[2] < current[2];
}

function findForbiddenOwnedIndices(
  imageBlocks: readonly OcrTextBlock[],
  forbiddenBlockIndices: ReadonlySet<number>,
  labelIndices: ReadonlySet<number>,
  refYear: number | null,
): Set<number> {
  const owned = new Set<number>(forbiddenBlockIndices);
  const combinedLabels = new Set<number>([
    ...labelIndices,
    ...forbiddenBlockIndices,
  ]);

  for (const fIdx of forbiddenBlockIndices) {
    if (hasInlineNumericOrDate(imageBlocks[fIdx].text, refYear)) {
      continue;
    }
    const fb = imageBlocks[fIdx].bbox;
    let bestIdx: number | null = null;
    let bestRank: RankTuple | null = null;

    for (let vIdx = 0; vIdx < imageBlocks.length; vIdx += 1) {
      if (forbiddenBlockIndices.has(vIdx) || labelIndices.has(vIdx)) {
        continue;
      }
      const vBlock = imageBlocks[vIdx];
      if (!isNumericOrDateBlock(vBlock.text, refYear)) {
        continue;
      }
      const [okRow, gap, dy] = sameHorizontalRow(fb, vBlock.bbox);
      if (
        okRow &&
        !hasInterveningLabel(fIdx, vIdx, combinedLabels, imageBlocks, true)
      ) {
        const rank: RankTuple = [0, gap, dy];
        if (isRankBetter(rank, bestRank)) {
          bestRank = rank;
          bestIdx = vIdx;
        }
        continue;
      }

      const [okBelow, vGap, dx] = directlyBelow(fb, vBlock.bbox);
      if (
        okBelow &&
        !hasInterveningLabel(fIdx, vIdx, combinedLabels, imageBlocks, false)
      ) {
        const rank: RankTuple = [1, vGap, dx];
        if (isRankBetter(rank, bestRank)) {
          bestRank = rank;
          bestIdx = vIdx;
        }
      }
    }

    if (bestIdx !== null) {
      owned.add(bestIdx);
    }
  }

  return owned;
}

function extractImageFields(
  imageBlocks: readonly OcrTextBlock[],
  imageIndex: number,
  rules: readonly LabelRule[],
  forbiddenTokens: readonly string[],
  refYear: number | null,
): Partial<Record<CanonicalFieldKey, ExtractedField>> {
  const forbiddenIndices = new Set<number>();
  for (let idx = 0; idx < imageBlocks.length; idx += 1) {
    if (isForbiddenBlock(imageBlocks[idx].text, forbiddenTokens)) {
      forbiddenIndices.add(idx);
    }
  }

  const matchedLabels = new Map<
    number,
    { rule: LabelRule; inlineTail: string }
  >();
  const allLabelIndices = new Set<number>();
  for (let idx = 0; idx < imageBlocks.length; idx += 1) {
    if (forbiddenIndices.has(idx)) {
      continue;
    }
    const hit = matchLabelRule(imageBlocks[idx].text, rules);
    if (hit !== null) {
      matchedLabels.set(idx, hit);
      allLabelIndices.add(idx);
    }
  }

  const blockedIndices = findForbiddenOwnedIndices(
    imageBlocks,
    forbiddenIndices,
    allLabelIndices,
    refYear,
  );
  const combinedLabels = new Set<number>([
    ...allLabelIndices,
    ...forbiddenIndices,
  ]);

  const extracted: Partial<Record<CanonicalFieldKey, ExtractedField>> = {};
  const usedValueIndices = new Set<number>();
  const pendingLabels: Array<[number, LabelRule]> = [];

  for (const [idx, { rule, inlineTail }] of matchedLabels.entries()) {
    const lblBlk = imageBlocks[idx];
    if (inlineTail) {
      const parsedVal = parseValueForField(rule.fieldKey, inlineTail, refYear);
      if (parsedVal.matched) {
        const candidate: ExtractedField = {
          value: parsedVal.value,
          raw_text: inlineTail.trim(),
          label_text: lblBlk.text.trim(),
          confidence: round4(lblBlk.confidence),
          ambiguous: parsedVal.ambiguous,
          ambiguity_reason: parsedVal.reason,
          source_image_index: imageIndex,
          bbox: lblBlk.bbox,
        };
        if (extracted[rule.fieldKey] === undefined) {
          extracted[rule.fieldKey] = candidate;
        }
        usedValueIndices.add(idx);
        continue;
      }
    }
    pendingLabels.push([idx, rule]);
  }

  for (const [idx, rule] of pendingLabels) {
    if (extracted[rule.fieldKey] !== undefined) {
      continue;
    }
    const lblBlk = imageBlocks[idx];
    let bestRank: RankTuple | null = null;
    let bestValueIdx: number | null = null;
    let bestField: ExtractedField | null = null;

    for (let vIdx = 0; vIdx < imageBlocks.length; vIdx += 1) {
      if (
        vIdx === idx ||
        blockedIndices.has(vIdx) ||
        allLabelIndices.has(vIdx) ||
        usedValueIndices.has(vIdx)
      ) {
        continue;
      }
      const vBlk = imageBlocks[vIdx];
      const parsedVal = parseValueForField(rule.fieldKey, vBlk.text, refYear);
      if (!parsedVal.matched) {
        continue;
      }

      let rank: RankTuple;
      const [okRow, horizGap, dy] = sameHorizontalRow(lblBlk.bbox, vBlk.bbox);
      if (
        okRow &&
        !hasInterveningLabel(idx, vIdx, combinedLabels, imageBlocks, true)
      ) {
        rank = [0, horizGap, dy];
      } else {
        const [okBelow, vGap, dx] = directlyBelow(lblBlk.bbox, vBlk.bbox);
        if (
          !okBelow ||
          hasInterveningLabel(idx, vIdx, combinedLabels, imageBlocks, false)
        ) {
          continue;
        }
        rank = [1, vGap, dx];
      }

      if (isRankBetter(rank, bestRank)) {
        bestRank = rank;
        bestValueIdx = vIdx;
        bestField = {
          value: parsedVal.value,
          raw_text: vBlk.text.trim(),
          label_text: lblBlk.text.trim(),
          confidence: round4(Math.min(lblBlk.confidence, vBlk.confidence)),
          ambiguous: parsedVal.ambiguous,
          ambiguity_reason: parsedVal.reason,
          source_image_index: imageIndex,
          bbox: unionBbox(lblBlk.bbox, vBlk.bbox),
        };
      }
    }

    if (bestField !== null && bestValueIdx !== null) {
      extracted[rule.fieldKey] = bestField;
      usedValueIndices.add(bestValueIdx);
    }
  }

  return extracted;
}

/**
 * Detect bank profile and spatially parse fields across 1+ screenshots with 1:1
 * parity with `server/app/ocr/bank_parser.py`.
 */
export function parseBankBlocks(
  blocks: readonly OcrTextBlock[],
  hintBank?: BankKey | string | null,
  refYear: number | null = null,
): ParsedCardStatement {
  const [bankKey, bankConfidence] = detectBankKey(blocks, hintBank);
  const bankName =
    bankKey !== null && bankKey in BANK_PROFILES
      ? BANK_PROFILES[bankKey].displayName
      : null;
  const { rules, forbidden } = buildLabelRules(bankKey);

  const byImage = new Map<number, OcrTextBlock[]>();
  for (const blk of blocks) {
    const imgIdx = blk.source_image_index ?? 0;
    let bucket = byImage.get(imgIdx);
    if (!bucket) {
      bucket = [];
      byImage.set(imgIdx, bucket);
    }
    bucket.push(blk);
  }

  const mergedFields: Partial<Record<CanonicalFieldKey, ExtractedField>> = {};
  const conflicts: Partial<Record<CanonicalFieldKey, ExtractedField[]>> = {};

  const sortedImageIndices = [...byImage.keys()].sort((a, b) => a - b);
  for (const imageIdx of sortedImageIndices) {
    const perImage = extractImageFields(
      byImage.get(imageIdx) ?? [],
      imageIdx,
      rules,
      forbidden,
      refYear,
    );

    for (const [fkey, cand] of Object.entries(perImage) as Array<
      [CanonicalFieldKey, ExtractedField]
    >) {
      const existing = mergedFields[fkey];
      if (existing === undefined) {
        mergedFields[fkey] = cand;
        continue;
      }

      if (
        existing.value === cand.value &&
        !existing.ambiguous &&
        !cand.ambiguous
      ) {
        if (cand.confidence > existing.confidence) {
          mergedFields[fkey] = cand;
        }
        continue;
      }

      let conflictBucket = conflicts[fkey];
      if (!conflictBucket) {
        conflictBucket = [existing];
        conflicts[fkey] = conflictBucket;
      }
      conflictBucket.push(cand);

      mergedFields[fkey] = {
        value: existing.value,
        raw_text: existing.raw_text,
        label_text: existing.label_text,
        confidence: Math.min(existing.confidence, cand.confidence),
        ambiguous: true,
        ambiguity_reason: `Çoklu ekran görüntüsü çakışması (${fkey}): görsel#${existing.source_image_index}=${String(existing.value)} vs görsel#${cand.source_image_index}=${String(cand.value)}`,
        source_image_index: existing.source_image_index,
        bbox: existing.bbox,
      };
    }
  }

  return {
    bank_key: bankKey,
    bank_name: bankName,
    bank_confidence: bankConfidence,
    fields: mergedFields,
    conflicts,
  };
}
