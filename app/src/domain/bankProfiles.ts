import type {
  BankKey,
  BankProfile,
  CanonicalFieldKey,
  CoreFinancialFieldKey,
  OcrTextBlock,
} from "./types";

export const CANONICAL_FIELD_KEYS: readonly CanonicalFieldKey[] = [
  "statement_debt_kurus",
  "remaining_statement_debt_kurus",
  "min_payment_kurus",
  "remaining_min_payment_kurus",
  "unbilled_spending_kurus",
  "total_limit_kurus",
  "available_limit_kurus",
  "statement_date",
  "due_date",
] as const;

export const CORE_FINANCIAL_FIELDS: ReadonlySet<CoreFinancialFieldKey> = new Set([
  "statement_debt_kurus",
  "remaining_statement_debt_kurus",
  "min_payment_kurus",
  "remaining_min_payment_kurus",
  "unbilled_spending_kurus",
  "total_limit_kurus",
  "available_limit_kurus",
]);

const TR_CHAR_MAP: Readonly<Record<string, string>> = {
  İ: "i",
  I: "i",
  ı: "i",
  Ş: "s",
  ş: "s",
  Ğ: "g",
  ğ: "g",
  Ü: "u",
  ü: "u",
  Ö: "o",
  ö: "o",
  Ç: "c",
  ç: "c",
};

/**
 * Transliterate Turkish diacritics and repair common PP-OCR / Apple Vision glyph confusions.
 */
export function normalizeTrText(text: string): string {
  let mapped = "";
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    mapped += TR_CHAR_MAP[ch] ?? ch;
  }
  const stripped = mapped.normalize("NFKD").replace(/\p{Mn}/gu, "");
  let lowered = stripped.toLowerCase();
  lowered = lowered.replace(/\btutar[l1i]\b/g, "tutari");
  lowered = lowered.replace(/\btarih[l1i]\b/g, "tarihi");
  lowered = lowered.replace(/\blimit[l1i]\b/g, "limiti");
  lowered = lowered.replace(/\btoplam[l1i]\b/g, "toplami");
  lowered = lowered.replace(/\bi[cg]i\b/g, "ici");
  lowered = lowered.replace(/\bbor[cg]\b/g, "borc");
  return lowered.replace(/\s+/g, " ").trim();
}

/**
 * Produce alphanumeric-only normalized text for space-dropped OCR blocks.
 */
export function normalizeTrSpaceless(text: string): string {
  return normalizeTrText(text).replace(/[^a-z0-9]+/g, "");
}

const BANK_ORDER: readonly BankKey[] = [
  "denizbank",
  "ziraat",
  "isbank",
  "garanti",
];

export const BANK_PROFILES: Readonly<Record<BankKey, BankProfile>> = {
  denizbank: {
    key: "denizbank",
    displayName: "DenizBank",
    appName: "MobilDeniz",
    primaryColor: "#0A1A44",
    secondaryColor: "#00A6D6",
    accentColor: "#38BDF8",
    brandKeywords: ["mobildeniz", "denizbank", "denizbonus", "deniz kart"],
    fieldLabels: {
      statement_debt_kurus: [
        "Ekstre Borcu",
        "Dönem Borcu",
        "Kesilmiş Dönem Borcu",
      ],
      remaining_statement_debt_kurus: [
        "Kalan Ekstre Borcu",
        "Kalan Dönem Borcu",
      ],
      min_payment_kurus: ["Asgari Ödeme Tutarı", "Asgari Ödeme"],
      remaining_min_payment_kurus: [
        "Kalan Asgari Borç",
        "Kalan Asgari Ödeme Tutarı",
        "Kalan Asgari Ödeme",
        "Kalan Asgari Tutar",
      ],
      unbilled_spending_kurus: [
        "Güncel Borç",
        "Dönem İçi Harcama",
        "Dönem İçi Harcamalar",
      ],
      statement_date: ["Hesap Kesim Tarihi"],
      due_date: ["Son Ödeme Tarihi"],
      available_limit_kurus: ["Kullanılabilir Limit"],
      total_limit_kurus: ["Toplam Limit", "Kart Limiti"],
    },
    forbiddenNeighbors: ["DenizBonus", "Bonus", "Mil", "Puan"],
  },
  ziraat: {
    key: "ziraat",
    displayName: "Ziraat Bankası",
    appName: "Ziraat Mobil / Bankkart",
    primaryColor: "#C8102E",
    secondaryColor: "#1E1E24",
    accentColor: "#FF4D5A",
    brandKeywords: [
      "ziraat mobil",
      "ziraat bankasi",
      "bankkart combo",
      "bankkart lira",
      "bankkart",
      "ziraat",
    ],
    fieldLabels: {
      statement_debt_kurus: ["Dönem Borcu", "Ekstre Borcu"],
      remaining_statement_debt_kurus: [
        "Kalan Dönem Borcu",
        "Kalan Ekstre Borcu",
      ],
      min_payment_kurus: ["Asgari Ödeme Tutarı", "Asgari Ödeme"],
      remaining_min_payment_kurus: [
        "Kalan Asgari Tutar",
        "Kalan Asgari Ödeme Tutarı",
        "Kalan Asgari Ödeme",
        "Kalan Asgari Borç",
      ],
      unbilled_spending_kurus: [
        "Güncel Dönem İçi Harcamalar",
        "Dönem İçi Harcama",
        "Dönem İçi Harcamalar",
        "Güncel Borç",
      ],
      statement_date: ["Hesap Kesim Tarihi"],
      due_date: ["Son Ödeme Tarihi"],
      available_limit_kurus: ["Kullanılabilir Limit"],
      total_limit_kurus: ["Kart Limiti", "Toplam Limit"],
    },
    forbiddenNeighbors: [
      "Vadesiz Hesap Bakiyesi",
      "Hesap Bakiyesi",
      "Bankkart Lira",
      "Kullanılabilir Bakiye",
      "Vadesiz",
    ],
  },
  isbank: {
    key: "isbank",
    displayName: "İş Bankası",
    appName: "İşCep / Maximum Mobil",
    primaryColor: "#003B7E",
    secondaryColor: "#D91E63",
    accentColor: "#F472B6",
    brandKeywords: [
      "turkiye is bankasi",
      "is bankasi",
      "iscep",
      "maximum mobil",
      "maxipuan",
      "maximum",
    ],
    fieldLabels: {
      statement_debt_kurus: ["Dönem Borcu", "Ekstre Borcu"],
      remaining_statement_debt_kurus: [
        "Kalan Dönem Borcu",
        "Kalan Ekstre Borcu",
      ],
      min_payment_kurus: ["Asgari Ödeme Tutarı", "Asgari Ödeme"],
      remaining_min_payment_kurus: [
        "Kalan Asgari Ödeme Tutarı",
        "Kalan Asgari Ödeme",
        "Kalan Asgari Tutar",
        "Kalan Asgari Borç",
      ],
      unbilled_spending_kurus: [
        "Güncel Borç",
        "Dönem İçi Harcama",
        "Dönem İçi Harcamalar",
      ],
      statement_date: ["Hesap Kesim Tarihi"],
      due_date: ["Son Ödeme Tarihi"],
      available_limit_kurus: ["Kullanılabilir Limit"],
      total_limit_kurus: ["Kart Limiti", "Toplam Limit"],
    },
    forbiddenNeighbors: [
      "MaxiPuan",
      "Bekleyen Provizyon",
      "Taksitli Borç Toplamı",
      "Toplam Taksit",
    ],
  },
  garanti: {
    key: "garanti",
    displayName: "Garanti BBVA",
    appName: "Garanti BBVA Mobil / BonusFlaş",
    primaryColor: "#00875A",
    secondaryColor: "#0D0F14",
    accentColor: "#34D399",
    brandKeywords: ["garanti bbva", "garanti mobil", "bonusflas", "garanti"],
    fieldLabels: {
      statement_debt_kurus: ["Ekstre Borcu", "Dönem Borcu"],
      remaining_statement_debt_kurus: [
        "Kalan Ekstre Borcu",
        "Kalan Dönem Borcu",
      ],
      min_payment_kurus: ["Asgari Ödeme Tutarı", "Asgari Ödeme"],
      remaining_min_payment_kurus: [
        "Kalan Asgari Ödeme",
        "Kalan Asgari Ödeme Tutarı",
        "Kalan Asgari Tutar",
        "Kalan Asgari Borç",
      ],
      unbilled_spending_kurus: [
        "Dönem İçi Harcama",
        "Dönem İçi Harcamalar",
        "Güncel Borç",
        "Güncel Dönem İçi Harcamalar",
      ],
      statement_date: ["Hesap Kesim Tarihi"],
      due_date: ["Son Ödeme Tarihi"],
      available_limit_kurus: ["Kullanılabilir Limit"],
      total_limit_kurus: ["Kart Limiti", "Toplam Limit"],
    },
    forbiddenNeighbors: [
      "Bonus Bakiye",
      "Toplam Bonus",
      "Kullanılabilir Nakit",
      "Bonus",
    ],
  },
};

const BANK_SUB_CUES: Readonly<Record<BankKey, readonly string[]>> = {
  denizbank: ["kalan asgari borc"],
  ziraat: [
    "kalan asgari tutar",
    "guncel donem ici harcamalar",
    "vadesiz hesap bakiyesi",
  ],
  isbank: [
    "kalan asgari odeme tutari",
    "bekleyen provizyon",
    "taksitli borc toplami",
  ],
  garanti: ["bonus bakiye", "toplam bonus", "kullanilabilir nakit"],
};

export function isBankKey(value: string | null | undefined): value is BankKey {
  if (!value) {
    return false;
  }
  const cleaned = value.trim().toLowerCase();
  return (
    cleaned === "denizbank" ||
    cleaned === "ziraat" ||
    cleaned === "isbank" ||
    cleaned === "garanti"
  );
}

/**
 * Identify which of the 4 supported banks a screenshot belongs to, preserving hintBank
 * unless another bank scores a high-confidence brand keyword match.
 */
export function detectBankKey(
  blocks: readonly OcrTextBlock[],
  hintBank?: BankKey | string | null,
): [BankKey | null, number] {
  const hintCandidate = hintBank ? hintBank.trim().toLowerCase() : "";
  const normalizedHint: BankKey | null = isBankKey(hintCandidate)
    ? hintCandidate
    : null;

  const scores: Record<BankKey, number> = {
    denizbank: 0,
    ziraat: 0,
    isbank: 0,
    garanti: 0,
  };
  const brandScores: Record<BankKey, number> = {
    denizbank: 0,
    ziraat: 0,
    isbank: 0,
    garanti: 0,
  };
  const confidences: Record<BankKey, number[]> = {
    denizbank: [],
    ziraat: [],
    isbank: [],
    garanti: [],
  };
  const brandConfidences: Record<BankKey, number[]> = {
    denizbank: [],
    ziraat: [],
    isbank: [],
    garanti: [],
  };

  for (const block of blocks) {
    const norm = normalizeTrText(block.text);
    const spaceless = normalizeTrSpaceless(block.text);
    if (!norm) {
      continue;
    }

    for (const bankKey of BANK_ORDER) {
      const profile = BANK_PROFILES[bankKey];
      let matchedBrand = false;
      for (const kw of profile.brandKeywords) {
        const kwNorm = normalizeTrText(kw);
        const kwSpaceless = normalizeTrSpaceless(kw);
        if (
          norm.includes(kwNorm) ||
          (kwSpaceless.length > 0 && spaceless.includes(kwSpaceless))
        ) {
          scores[bankKey] += 3.0;
          brandScores[bankKey] += 3.0;
          confidences[bankKey].push(block.confidence);
          brandConfidences[bankKey].push(block.confidence);
          matchedBrand = true;
        }
      }
      if (!matchedBrand) {
        for (const cue of BANK_SUB_CUES[bankKey]) {
          const cueSpaceless = normalizeTrSpaceless(cue);
          if (
            norm.includes(cue) ||
            (cueSpaceless.length > 0 && spaceless.includes(cueSpaceless))
          ) {
            scores[bankKey] += 1.0;
            confidences[bankKey].push(block.confidence);
          }
        }
      }
    }
  }

  let bestKey: BankKey = BANK_ORDER[0];
  let bestScore = scores[bestKey];
  for (let i = 1; i < BANK_ORDER.length; i += 1) {
    const candidate = BANK_ORDER[i];
    if (scores[candidate] > bestScore) {
      bestKey = candidate;
      bestScore = scores[candidate];
    }
  }

  if (bestScore <= 0) {
    if (normalizedHint !== null) {
      return [normalizedHint, 0.75];
    }
    return [null, 0];
  }

  if (normalizedHint !== null) {
    const bestBrandConfs = brandConfidences[bestKey];
    const bestBrandAvg =
      bestBrandConfs.length > 0
        ? bestBrandConfs.reduce((sum, val) => sum + val, 0) /
          bestBrandConfs.length
        : 0;
    const highConfBrandOverride =
      brandScores[bestKey] >= 3.0 && bestBrandAvg >= 0.7;

    if (
      scores[normalizedHint] >= bestScore * 0.5 ||
      !highConfBrandOverride
    ) {
      bestKey = normalizedHint;
      bestScore = Math.max(scores[bestKey], 3.0);
    }
  }

  const confs = confidences[bestKey];
  const avgConf =
    confs.length > 0
      ? confs.reduce((sum, val) => sum + val, 0) / confs.length
      : 0.85;
  const finalConf = Math.min(
    0.99,
    Math.max(0.7, avgConf * Math.min(1.0, 0.85 + 0.05 * bestScore)),
  );
  return [bestKey, Math.round(finalConf * 10000) / 10000];
}
