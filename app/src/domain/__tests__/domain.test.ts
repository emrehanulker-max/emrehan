import { describe, expect, it, vi } from "vitest";
import { BANK_PROFILES, detectBankKey } from "../bankProfiles";
import {
  DEFAULT_FINANCE_RULES,
  calculateBddkMinimumKurus,
  formatTryKurus,
  generatePaymentPlan,
  recommendBestCardToday,
  simulateMonthlyInterestKurus,
} from "../financeEngine";
import { parseBankBlocks, parseTrDate, parseTryKurus } from "../ocrParser";
import type {
  Card,
  OcrTextBlock,
  Statement,
  SyncResponse,
  UpdateManifest,
} from "../types";
import { validateExtraction } from "../validator";
import { ApiError, KartPilotApiClient } from "../../services/apiClient";
import {
  MemoryStorage,
  OfflineSyncStore,
} from "../../services/offlineStore";
import {
  buildDueReminderSchedule,
  cancelDueReminders,
  syncLocalNotifications,
} from "../../services/notifications";

describe("KartPilot Domain Engine & Offline Services", () => {
  it("test_parse_try_kurus_strict_and_ambiguous", () => {
    const p1 = parseTryKurus("14.250,75 TL");
    expect(p1.kurus).toBe(1425075);
    expect(p1.ambiguous).toBe(false);

    const p2 = parseTryKurus("0,00 ₺");
    expect(p2.kurus).toBe(0);
    expect(p2.ambiguous).toBe(false);

    const pNegZero = parseTryKurus("-0,00 TL");
    expect(Object.is(pNegZero.kurus, 0)).toBe(true);
    expect(pNegZero.ambiguous).toBe(false);

    const p3 = parseTryKurus("250,00 TL");
    expect(p3.kurus).toBe(25000);
    expect(p3.ambiguous).toBe(false);

    const p4 = parseTryKurus("1250,50");
    expect(p4.kurus).toBe(125050);
    expect(p4.ambiguous).toBe(false);

    const p5 = parseTryKurus(" -14.250,75 TL");
    expect(p5.kurus).toBe(-1425075);
    expect(p5.ambiguous).toBe(false);

    const p6 = parseTryKurus("5.700,30 t");
    expect(p6.kurus).toBe(570030);
    expect(p6.ambiguous).toBe(false);

    const usFmt = parseTryKurus("14,250.75");
    expect(usFmt.kurus).toBeNull();
    expect(usFmt.ambiguous).toBe(true);

    const noDecimal = parseTryKurus("14.250");
    expect(noDecimal.kurus).toBeNull();
    expect(noDecimal.ambiguous).toBe(true);

    const noDecimalTl = parseTryKurus("14.250 TL");
    expect(noDecimalTl.kurus).toBeNull();
    expect(noDecimalTl.ambiguous).toBe(true);

    expect(formatTryKurus(1425075)).toBe("14.250,75 TL");
    expect(formatTryKurus(0)).toBe("0,00 TL");
    expect(formatTryKurus(-12050)).toBe("-120,50 TL");

    // Strict Turkish date parsing
    expect(parseTrDate("15 Aralık 2026")).toBe("2026-12-15");
    expect(parseTrDate("05 Ocak 2027")).toBe("2027-01-05");
    expect(parseTrDate("11 Kas 2026")).toBe("2026-11-11");
    expect(parseTrDate("05.12.2026")).toBe("2026-12-05");
    expect(parseTrDate("15/12/2026")).toBe("2026-12-15");
    expect(parseTrDate("05-12-2026")).toBe("2026-12-05");
    expect(parseTrDate("31.02.2026")).toBeNull();
  });

  it("test_ziraat_bankkart_ignores_vadesiz_and_bankkart_lira", () => {
    const blocks: OcrTextBlock[] = [
      { text: "Ziraat Mobil", bbox: [0.05, 0.04, 0.35, 0.04], confidence: 0.99 },
      {
        text: "Vadesiz Hesap Bakiyesi",
        bbox: [0.05, 0.14, 0.42, 0.03],
        confidence: 0.98,
      },
      { text: "48.200,00 TL", bbox: [0.65, 0.14, 0.28, 0.03], confidence: 0.99 },
      { text: "Bankkart Lira", bbox: [0.05, 0.21, 0.3, 0.03], confidence: 0.98 },
      { text: "320,50 TL", bbox: [0.7, 0.21, 0.23, 0.03], confidence: 0.98 },
      { text: "Dönem Borcu", bbox: [0.05, 0.3, 0.3, 0.03], confidence: 0.99 },
      { text: "12.450,75 TL", bbox: [0.65, 0.3, 0.28, 0.03], confidence: 0.99 },
      {
        text: "Asgari Ödeme Tutarı",
        bbox: [0.05, 0.38, 0.38, 0.03],
        confidence: 0.99,
      },
      { text: "4.980,30 TL", bbox: [0.68, 0.38, 0.25, 0.03], confidence: 0.99 },
      {
        text: "Hesap Kesim Tarihi",
        bbox: [0.05, 0.46, 0.35, 0.03],
        confidence: 0.98,
      },
      { text: "05.12.2026", bbox: [0.72, 0.46, 0.21, 0.03], confidence: 0.98 },
      {
        text: "Son Ödeme Tarihi",
        bbox: [0.05, 0.54, 0.33, 0.03],
        confidence: 0.98,
      },
      { text: "15.12.2026", bbox: [0.72, 0.54, 0.21, 0.03], confidence: 0.98 },
      { text: "Kart Limiti", bbox: [0.05, 0.62, 0.26, 0.03], confidence: 0.98 },
      { text: "80.000,00 TL", bbox: [0.65, 0.62, 0.28, 0.03], confidence: 0.99 },
    ];

    const [detectedKey, conf] = detectBankKey(blocks);
    expect(detectedKey).toBe("ziraat");
    expect(conf).toBeGreaterThanOrEqual(0.8);

    const parsed = parseBankBlocks(blocks);
    expect(parsed.bank_key).toBe("ziraat");
    expect(parsed.fields.statement_debt_kurus?.value).toBe(1245075);
    expect(parsed.fields.min_payment_kurus?.value).toBe(498030);
    expect(parsed.fields.total_limit_kurus?.value).toBe(8000000);
    expect(parsed.fields.statement_date?.value).toBe("2026-12-05");
    expect(parsed.fields.due_date?.value).toBe("2026-12-15");

    const extractedVals = new Set(
      Object.values(parsed.fields).map((field) => field?.value),
    );
    expect(extractedVals.has(4820000)).toBe(false);
    expect(extractedVals.has(32050)).toBe(false);

    const report = validateExtraction(parsed, null, null, DEFAULT_FINANCE_RULES);
    expect(report.zero_error_ready).toBe(true);
    expect(report.fields.statement_debt_kurus.status).toBe("verified");
    expect(report.fields.min_payment_kurus.status).toBe("verified");

    // Task 3 Fix Round 1: wide inline forbidden block above a valid row must not hijack next row
    const inlineTrapParsed = parseBankBlocks([
      { text: "Ziraat Mobil", bbox: [0.05, 0.04, 0.35, 0.04], confidence: 0.99 },
      {
        text: "Vadesiz Hesap Bakiyesi: 48.200,00 TL",
        bbox: [0.05, 0.14, 0.88, 0.03],
        confidence: 0.99,
      },
      { text: "Dönem Borcu", bbox: [0.05, 0.2, 0.3, 0.03], confidence: 0.99 },
      { text: "12.450,75 TL", bbox: [0.65, 0.2, 0.28, 0.03], confidence: 0.99 },
      {
        text: "Asgari Ödeme Tutarı",
        bbox: [0.05, 0.28, 0.38, 0.03],
        confidence: 0.99,
      },
      { text: "4.980,30 TL", bbox: [0.68, 0.28, 0.25, 0.03], confidence: 0.99 },
    ]);
    expect(inlineTrapParsed.fields.statement_debt_kurus?.value).toBe(1245075);
    expect(inlineTrapParsed.fields.min_payment_kurus?.value).toBe(498030);

    // Label-less forbidden header directly above next row's value + decorative row guard
    const labellessTrap = parseBankBlocks([
      { text: "Ziraat Mobil", bbox: [0.05, 0.04, 0.35, 0.04], confidence: 0.99 },
      { text: "Vadesiz", bbox: [0.62, 0.14, 0.25, 0.03], confidence: 0.99 },
      { text: "Dönem Borcu", bbox: [0.05, 0.2, 0.3, 0.03], confidence: 0.99 },
      { text: "12.450,75 TL", bbox: [0.65, 0.2, 0.28, 0.03], confidence: 0.99 },
    ]);
    expect(labellessTrap.fields.statement_debt_kurus?.value).toBe(1245075);

    const decorativeTrap = parseBankBlocks([
      { text: "Ziraat Mobil", bbox: [0.05, 0.04, 0.35, 0.04], confidence: 0.99 },
      { text: "Bankkart Lira", bbox: [0.55, 0.3, 0.22, 0.03], confidence: 0.99 },
      { text: "Hesap Özeti", bbox: [0.82, 0.3, 0.15, 0.03], confidence: 0.99 },
      { text: "Dönem Borcu", bbox: [0.05, 0.34, 0.3, 0.03], confidence: 0.99 },
      { text: "320,50 TL", bbox: [0.55, 0.34, 0.22, 0.03], confidence: 0.99 },
    ]);
    expect(decorativeTrap.fields.statement_debt_kurus).toBeUndefined();
  });

  it("test_all_four_banks_offline_apple_vision_parsing", () => {
    expect(Object.keys(BANK_PROFILES).sort()).toEqual([
      "denizbank",
      "garanti",
      "isbank",
      "ziraat",
    ]);
    for (const profile of Object.values(BANK_PROFILES)) {
      expect(profile.primaryColor).toMatch(/^#[0-9A-Fa-f]{6}$/);
      expect(profile.secondaryColor).toMatch(/^#[0-9A-Fa-f]{6}$/);
      expect(profile.accentColor).toMatch(/^#[0-9A-Fa-f]{6}$/);
      expect(profile.displayName.length).toBeGreaterThan(0);
      expect(profile.appName.length).toBeGreaterThan(0);
    }

    // 1. DenizBank (including remaining statement/min + PP-OCR glyph repair)
    const denizParsed = parseBankBlocks([
      { text: "MobilDeniz DenizBank", bbox: [0.05, 0.04, 0.45, 0.04], confidence: 0.99 },
      { text: "DenizBonus Puan", bbox: [0.05, 0.14, 0.35, 0.03], confidence: 0.98 },
      { text: "540,00 TL", bbox: [0.65, 0.14, 0.28, 0.03], confidence: 0.98 },
      { text: "Ekstre Borcu", bbox: [0.05, 0.2, 0.3, 0.03], confidence: 0.99 },
      { text: "15.000,00 TL", bbox: [0.65, 0.2, 0.28, 0.03], confidence: 0.99 },
      { text: "Kalan Ekstre Borcu", bbox: [0.05, 0.26, 0.35, 0.03], confidence: 0.99 },
      { text: "10.000,00 TL", bbox: [0.65, 0.26, 0.28, 0.03], confidence: 0.99 },
      { text: "Asgari Ödeme Tutarı", bbox: [0.05, 0.32, 0.36, 0.03], confidence: 0.99 },
      { text: "6.000,00 TL", bbox: [0.65, 0.32, 0.28, 0.03], confidence: 0.99 },
      { text: "Kalan Asgari Borç", bbox: [0.05, 0.38, 0.34, 0.03], confidence: 0.99 },
      { text: "1.000,00 TL", bbox: [0.65, 0.38, 0.28, 0.03], confidence: 0.99 },
      { text: "Guncel Borg", bbox: [0.05, 0.44, 0.28, 0.03], confidence: 0.97 },
      { text: "2.100,00 TL", bbox: [0.65, 0.44, 0.28, 0.03], confidence: 0.98 },
      { text: "Hesap Kesim Tarihi", bbox: [0.05, 0.5, 0.35, 0.03], confidence: 0.99 },
      { text: "01.12.2026", bbox: [0.7, 0.5, 0.22, 0.03], confidence: 0.99 },
      { text: "Son Ödeme Tarihi", bbox: [0.05, 0.56, 0.33, 0.03], confidence: 0.99 },
      { text: "11.12.2026", bbox: [0.7, 0.56, 0.22, 0.03], confidence: 0.99 },
      { text: "Toplam Limit", bbox: [0.05, 0.62, 0.28, 0.03], confidence: 0.99 },
      { text: "60.000,00 TL", bbox: [0.65, 0.62, 0.28, 0.03], confidence: 0.99 },
    ]);
    expect(denizParsed.bank_key).toBe("denizbank");
    expect(denizParsed.fields.statement_debt_kurus?.value).toBe(1500000);
    expect(denizParsed.fields.remaining_statement_debt_kurus?.value).toBe(1000000);
    expect(denizParsed.fields.min_payment_kurus?.value).toBe(600000);
    expect(denizParsed.fields.remaining_min_payment_kurus?.value).toBe(100000);
    expect(denizParsed.fields.unbilled_spending_kurus?.value).toBe(210000);
    expect(denizParsed.fields.total_limit_kurus?.value).toBe(6000000);

    // 2. İş Bankası (MaxiPuan & Bekleyen Provizyon ignored)
    const isParsed = parseBankBlocks([
      { text: "İşCep Maximum Mobil", bbox: [0.05, 0.04, 0.45, 0.04], confidence: 0.99 },
      { text: "MaxiPuan", bbox: [0.05, 0.14, 0.25, 0.03], confidence: 0.99 },
      { text: "1.420,00 TL", bbox: [0.65, 0.14, 0.28, 0.03], confidence: 0.99 },
      { text: "Bekleyen Provizyon", bbox: [0.05, 0.2, 0.35, 0.03], confidence: 0.99 },
      { text: "680,00 TL", bbox: [0.65, 0.2, 0.28, 0.03], confidence: 0.99 },
      { text: "Dönem Borcu", bbox: [0.05, 0.26, 0.28, 0.03], confidence: 0.99 },
      { text: "10.000,00 TL", bbox: [0.65, 0.26, 0.28, 0.03], confidence: 0.99 },
      { text: "Asgari Ödeme Tutarı", bbox: [0.05, 0.32, 0.35, 0.03], confidence: 0.99 },
      { text: "2.000,00 TL", bbox: [0.65, 0.32, 0.28, 0.03], confidence: 0.99 },
      { text: "Kart Limiti", bbox: [0.05, 0.38, 0.25, 0.03], confidence: 0.99 },
      { text: "40.000,00 TL", bbox: [0.65, 0.38, 0.28, 0.03], confidence: 0.99 },
    ]);
    expect(isParsed.bank_key).toBe("isbank");
    expect(isParsed.fields.statement_debt_kurus?.value).toBe(1000000);
    expect(isParsed.fields.min_payment_kurus?.value).toBe(200000);
    expect(isParsed.fields.total_limit_kurus?.value).toBe(4000000);
    expect(
      Object.values(isParsed.fields).some((f) => f?.value === 142000 || f?.value === 68000),
    ).toBe(false);

    // 3. Garanti BBVA + Multi-screenshot fusion + PP-OCR inline glyph variants
    const garantiBlocks: OcrTextBlock[] = [
      { text: "Garanti BBVA BonusFlaş", bbox: [0.05, 0.04, 0.45, 0.04], confidence: 0.99, source_image_index: 0 },
      { text: "Bonus Bakiye", bbox: [0.05, 0.14, 0.3, 0.03], confidence: 0.99, source_image_index: 0 },
      { text: "950,25 TL", bbox: [0.65, 0.14, 0.28, 0.03], confidence: 0.99, source_image_index: 0 },
      { text: "Toplam Limit", bbox: [0.05, 0.22, 0.28, 0.03], confidence: 0.99, source_image_index: 0 },
      { text: "80.000,00 TL", bbox: [0.65, 0.22, 0.28, 0.03], confidence: 0.99, source_image_index: 0 },
      { text: "KullanilabilirLimit60.259,50TL", bbox: [0.05, 0.3, 0.65, 0.03], confidence: 0.97, source_image_index: 0 },
      { text: "Ekstre Borcu", bbox: [0.05, 0.16, 0.3, 0.03], confidence: 0.99, source_image_index: 1 },
      { text: "18.500,00 TL", bbox: [0.65, 0.16, 0.28, 0.03], confidence: 0.99, source_image_index: 1 },
      { text: "Asgari Odeme Tutarl: 7.400,00 t", bbox: [0.05, 0.24, 0.65, 0.03], confidence: 0.98, source_image_index: 1 },
      { text: "Donem igi Harcama:1.240,50 TL", bbox: [0.05, 0.32, 0.65, 0.03], confidence: 0.96, source_image_index: 1 },
      { text: "Hesap Kesim Tarihi", bbox: [0.05, 0.4, 0.35, 0.03], confidence: 0.99, source_image_index: 1 },
      { text: "05 Aralik 2026", bbox: [0.68, 0.4, 0.25, 0.03], confidence: 0.98, source_image_index: 1 },
      { text: "Son Odeme Tarihi", bbox: [0.05, 0.48, 0.35, 0.03], confidence: 0.99, source_image_index: 1 },
      { text: "15 Aralik 2026", bbox: [0.68, 0.48, 0.25, 0.03], confidence: 0.98, source_image_index: 1 },
    ];
    const garantiParsed = parseBankBlocks(garantiBlocks);
    expect(garantiParsed.bank_key).toBe("garanti");
    expect(garantiParsed.fields.total_limit_kurus?.value).toBe(8000000);
    expect(garantiParsed.fields.available_limit_kurus?.value).toBe(6025950);
    expect(garantiParsed.fields.statement_debt_kurus?.value).toBe(1850000);
    expect(garantiParsed.fields.min_payment_kurus?.value).toBe(740000);
    expect(garantiParsed.fields.unbilled_spending_kurus?.value).toBe(124050);
    expect(garantiParsed.fields.statement_date?.value).toBe("2026-12-05");
    expect(garantiParsed.fields.due_date?.value).toBe("2026-12-15");
    expect(validateExtraction(garantiParsed, null, null, DEFAULT_FINANCE_RULES).zero_error_ready).toBe(true);

    // 4. Headerless hint preservation (Task 3 Fix Round 1)
    const headerless: OcrTextBlock[] = [
      { text: "Toplam Limit", bbox: [0.05, 0.2, 0.3, 0.03], confidence: 0.99 },
      { text: "100.000,00 TL", bbox: [0.65, 0.2, 0.28, 0.03], confidence: 0.99 },
      { text: "Kullanılabilir Limit", bbox: [0.05, 0.28, 0.35, 0.03], confidence: 0.99 },
      { text: "62.500,00 TL", bbox: [0.65, 0.28, 0.28, 0.03], confidence: 0.99 },
    ];
    expect(detectBankKey(headerless, null)).toEqual([null, 0]);
    expect(detectBankKey(headerless, "garanti")[0]).toBe("garanti");
    expect(
      detectBankKey(
        [
          { text: "Kalan Asgari Borç", bbox: [0.05, 0.2, 0.32, 0.03], confidence: 0.98 },
          { text: "1.000,00 TL", bbox: [0.65, 0.2, 0.28, 0.03], confidence: 0.98 },
        ],
        "garanti",
      )[0],
    ).toBe("garanti");
    expect(
      detectBankKey(
        [{ text: "Garanti BBVA Mobil", bbox: [0.05, 0.04, 0.45, 0.04], confidence: 0.98 }, ...headerless],
        "ziraat",
      )[0],
    ).toBe("garanti");

    // 5. Dual-engine 1-kuruş mismatch triggers needs_review
    const primary = parseBankBlocks([
      { text: "Garanti BBVA Mobil", bbox: [0.05, 0.04, 0.45, 0.04], confidence: 0.99 },
      { text: "Ekstre Borcu", bbox: [0.05, 0.2, 0.3, 0.03], confidence: 0.99 },
      { text: "12.450,75 TL", bbox: [0.65, 0.2, 0.28, 0.03], confidence: 0.99 },
      { text: "Asgari Ödeme Tutarı", bbox: [0.05, 0.28, 0.38, 0.03], confidence: 0.99 },
      { text: "4.980,30 TL", bbox: [0.68, 0.28, 0.25, 0.03], confidence: 0.99 },
      { text: "Kart Limiti", bbox: [0.05, 0.36, 0.26, 0.03], confidence: 0.99 },
      { text: "80.000,00 TL", bbox: [0.65, 0.36, 0.28, 0.03], confidence: 0.99 },
    ]);
    const secondary = parseBankBlocks([
      { text: "Garanti BBVA Mobil", bbox: [0.05, 0.04, 0.45, 0.04], confidence: 0.99 },
      { text: "Ekstre Borcu", bbox: [0.05, 0.2, 0.3, 0.03], confidence: 0.99 },
      { text: "12.450,75 TL", bbox: [0.65, 0.2, 0.28, 0.03], confidence: 0.99 },
      { text: "Asgari Ödeme Tutarı", bbox: [0.05, 0.28, 0.38, 0.03], confidence: 0.99 },
      { text: "4.980,31 TL", bbox: [0.68, 0.28, 0.25, 0.03], confidence: 0.98 },
      { text: "Kart Limiti", bbox: [0.05, 0.36, 0.26, 0.03], confidence: 0.99 },
      { text: "80.000,00 TL", bbox: [0.65, 0.36, 0.28, 0.03], confidence: 0.99 },
    ]);
    const diffReport = validateExtraction(primary, secondary, null, DEFAULT_FINANCE_RULES);
    expect(diffReport.fields.min_payment_kurus.status).toBe("needs_review");
    expect(diffReport.fields.statement_debt_kurus.status).toBe("verified");
    expect(diffReport.zero_error_ready).toBe(false);
    expect(diffReport.fields.min_payment_kurus.reasons.join(" ")).toContain("498030");
    expect(diffReport.fields.min_payment_kurus.reasons.join(" ")).toContain("498031");
  });

  it("test_bddk_interest_and_budget_planner_parity", () => {
    const low = calculateBddkMinimumKurus(1_000_000, 4_000_000, DEFAULT_FINANCE_RULES);
    expect(low.minPaymentKurus).toBe(200_000);
    expect(low.appliedRatio).toBeCloseTo(0.2, 6);

    const boundary = calculateBddkMinimumKurus(1_000_000, 5_000_000, DEFAULT_FINANCE_RULES);
    expect(boundary.minPaymentKurus).toBe(200_000);
    expect(boundary.appliedRatio).toBeCloseTo(0.2, 6);

    const high = calculateBddkMinimumKurus(1_000_000, 8_000_000, DEFAULT_FINANCE_RULES);
    expect(high.minPaymentKurus).toBe(400_000);
    expect(high.appliedRatio).toBeCloseTo(0.4, 6);

    const customHalfUp = calculateBddkMinimumKurus(105, 8_000_000, DEFAULT_FINANCE_RULES, 0.5);
    expect(customHalfUp.minPaymentKurus).toBe(53);

    // 10.000 TL (1_000_000 kurus) @ 4.5% + 15% KKDF + 15% BSMV === EXACT 58.500 kurus
    const sim = simulateMonthlyInterestKurus(1_000_000, 0, 0.045, 0.048, 0.15, 0.15);
    expect(sim.contractual_base_kurus).toBe(1_000_000);
    expect(sim.overdue_base_kurus).toBe(0);
    expect(sim.base_interest_kurus).toBe(45_000);
    expect(sim.kkdf_kurus).toBe(6_750);
    expect(sim.bsmv_kurus).toBe(6_750);
    expect(sim.total_cost_kurus).toBe(58_500);

    // Split contractual + overdue parity with Python
    const simOverdue = simulateMonthlyInterestKurus(1_000_000, 400_000, 0.045, 0.048, 0.15, 0.15);
    expect(simOverdue.overdue_base_kurus).toBe(400_000);
    expect(simOverdue.contractual_base_kurus).toBe(600_000);
    expect(simOverdue.base_interest_kurus).toBe(46_200);
    expect(simOverdue.kkdf_kurus).toBe(6_930);
    expect(simOverdue.bsmv_kurus).toBe(6_930);
    expect(simOverdue.total_cost_kurus).toBe(60_060);

    // Exact decimal ROUND_HALF_UP check where float Math.round(100 * 0.285) would fail (28.499999999999996)
    const precisionSim = simulateMonthlyInterestKurus(100, 0, 0.285, 0.285, 0, 0);
    expect(precisionSim.base_interest_kurus).toBe(29);

    // Best card today + Feb leap/non-leap clamping
    const ranked = recommendBestCardToday(
      [
        {
          id: "card-yesterday",
          bank_key: "garanti",
          bank_name: "Garanti BBVA",
          card_alias: "Bonus Platinum",
          last4: "1111",
          statement_day: 10,
          due_day_offset: 10,
          available_limit_kurus: 4_000_000,
          total_limit_kurus: 10_000_000,
          is_active: true,
        },
        {
          id: "card-tomorrow",
          bank_key: "denizbank",
          bank_name: "DenizBank",
          card_alias: "DenizBonus",
          last4: "2222",
          statement_day: 12,
          due_day_offset: 10,
          available_limit_kurus: 5_000_000,
          total_limit_kurus: 8_000_000,
          is_active: true,
        },
        {
          id: "card-today",
          bank_key: "ziraat",
          bank_name: "Ziraat Bankası",
          card_alias: "Bankkart",
          last4: "3333",
          statement_day: 11,
          due_day_offset: 10,
          available_limit_kurus: 6_000_000,
          total_limit_kurus: 8_000_000,
          is_active: true,
        },
        {
          id: "card-inactive",
          bank_key: "isbank",
          bank_name: "İş Bankası",
          card_alias: "Maximum",
          last4: "4444",
          statement_day: 10,
          due_day_offset: 15,
          available_limit_kurus: 9_000_000,
          total_limit_kurus: 9_000_000,
          is_active: false,
        },
      ],
      "2026-12-11",
    );
    expect(ranked.map((r) => r.card_id)).toEqual([
      "card-yesterday",
      "card-tomorrow",
      "card-today",
    ]);
    expect(ranked[0].next_statement_date).toBe("2027-01-10");
    expect(ranked[0].next_due_date).toBe("2027-01-20");
    expect(ranked[0].grace_days).toBe(40);
    expect(ranked[1].grace_days).toBe(11);
    expect(ranked[2].grace_days).toBe(10);

    const febNonLeap = recommendBestCardToday(
      [
        {
          id: "card-31",
          bank_key: "garanti",
          bank_name: "Garanti BBVA",
          card_alias: "Day31",
          statement_day: 31,
          due_day_offset: 10,
          available_limit_kurus: 1_000_000,
          total_limit_kurus: 1_000_000,
          is_active: true,
        },
      ],
      "2026-02-01",
    );
    expect(febNonLeap[0].next_statement_date).toBe("2026-02-28");
    expect(febNonLeap[0].next_due_date).toBe("2026-03-10");
    expect(febNonLeap[0].grace_days).toBe(37);

    const febLeap = recommendBestCardToday(
      [
        {
          id: "card-31",
          bank_key: "garanti",
          bank_name: "Garanti BBVA",
          card_alias: "Day31",
          statement_day: 31,
          due_day_offset: 10,
          available_limit_kurus: 1_000_000,
          total_limit_kurus: 1_000_000,
          is_active: true,
        },
      ],
      "2024-02-01",
    );
    expect(febLeap[0].next_statement_date).toBe("2024-02-29");
    expect(febLeap[0].next_due_date).toBe("2024-03-10");
    expect(febLeap[0].grace_days).toBe(38);

    // Budget planner parity (avalanche / snowball / nearest_due / shortfall)
    const statements = [
      {
        id: "stmt-deniz",
        card_id: "card-deniz",
        bank_key: "denizbank",
        bank_name: "DenizBank",
        card_alias: "DenizBonus",
        due_date: "2026-12-20",
        statement_debt_kurus: 1_500_000,
        min_payment_kurus: 300_000,
        paid_amount_kurus: 0,
        monthly_interest_rate: 0.045,
      },
      {
        id: "stmt-ziraat",
        card_id: "card-ziraat",
        bank_key: "ziraat",
        bank_name: "Ziraat Bankası",
        card_alias: "Bankkart",
        due_date: "2026-12-15",
        statement_debt_kurus: 600_000,
        min_payment_kurus: 200_000,
        paid_amount_kurus: 0,
        monthly_interest_rate: 0.04,
      },
      {
        id: "stmt-garanti",
        card_id: "card-garanti",
        bank_key: "garanti",
        bank_name: "Garanti BBVA",
        card_alias: "Bonus",
        due_date: "2026-12-25",
        statement_debt_kurus: 2_000_000,
        min_payment_kurus: 500_000,
        paid_amount_kurus: 0,
        monthly_interest_rate: 0.055,
      },
    ];

    const avalanche = generatePaymentPlan(
      statements,
      1_400_000,
      "avalanche",
      DEFAULT_FINANCE_RULES,
    );
    expect(avalanche.shortfall_kurus).toBe(0);
    expect(avalanche.total_required_min_kurus).toBe(1_000_000);
    expect(avalanche.total_allocated_kurus).toBe(1_400_000);
    const avMap = Object.fromEntries(avalanche.allocations.map((a) => [a.card_id, a]));
    expect(avMap["card-garanti"].allocated_min_kurus).toBe(500_000);
    expect(avMap["card-garanti"].allocated_extra_kurus).toBe(400_000);
    expect(avalanche.total_interest_saved_kurus).toBeGreaterThan(0);

    const snowball = generatePaymentPlan(
      statements,
      1_400_000,
      "snowball",
      DEFAULT_FINANCE_RULES,
    );
    const sbMap = Object.fromEntries(snowball.allocations.map((a) => [a.card_id, a]));
    expect(sbMap["card-ziraat"].allocated_extra_kurus).toBe(400_000);
    expect(sbMap["card-ziraat"].post_plan_unpaid_kurus).toBe(0);

    const nearest = generatePaymentPlan(
      statements,
      1_400_000,
      "nearest_due",
      DEFAULT_FINANCE_RULES,
    );
    const ndMap = Object.fromEntries(nearest.allocations.map((a) => [a.card_id, a]));
    expect(ndMap["card-ziraat"].allocated_extra_kurus).toBe(400_000);

    const tight = generatePaymentPlan(
      statements,
      600_000,
      "avalanche",
      DEFAULT_FINANCE_RULES,
    );
    expect(tight.shortfall_kurus).toBe(400_000);
    expect(tight.total_allocated_kurus).toBe(600_000);
    const tightMap = Object.fromEntries(tight.allocations.map((a) => [a.card_id, a]));
    expect(tightMap["card-ziraat"].min_covered).toBe(true);
    expect(tightMap["card-deniz"].min_covered).toBe(true);
    expect(tightMap["card-garanti"].allocated_min_kurus).toBe(100_000);
    expect(tightMap["card-garanti"].min_covered).toBe(false);
  });

  it("test_offline_sync_queue_flushes_idempotently", async () => {
    const storage = new MemoryStorage();
    const store = new OfflineSyncStore(storage);

    const m1 = await store.enqueueMutation("upsert_card", {
      id: "card-offline-1",
      bank_key: "ziraat",
      card_alias: "Bankkart Combo",
      statement_day: 5,
    });
    const m2 = await store.enqueueMutation("record_payment", {
      card_id: "card-offline-1",
      amount_kurus: 250_000,
    });

    expect(m1.client_mutation_id).not.toBe(m2.client_mutation_id);
    expect(await store.getPendingMutations()).toHaveLength(2);

    let callCount = 0;
    const syncedPayloads: Array<Array<{ client_mutation_id: string }>> = [];
    const recoveredResponse: SyncResponse = {
      results: [
        {
          client_mutation_id: m1.client_mutation_id,
          mutation_type: "upsert_card",
          status: "applied",
          already_applied: false,
          result: { id: "card-offline-1" },
        },
        {
          client_mutation_id: m2.client_mutation_id,
          mutation_type: "record_payment",
          status: "already_applied",
          already_applied: true,
          result: { payment: { id: "pay-1" }, statement: null },
        },
      ],
      snapshot: {
        cards: [
          {
            id: "card-offline-1",
            bank_key: "ziraat",
            bank_name: "Ziraat Bankası",
            card_alias: "Bankkart Combo",
            last4: null,
            card_color: "#C8102E",
            total_limit_kurus: 8_000_000,
            available_limit_kurus: 6_000_000,
            statement_day: 5,
            due_day_offset: 10,
            custom_min_ratio: null,
            monthly_interest_rate: null,
            is_active: true,
            created_at: "2026-12-11T10:00:00Z",
            updated_at: "2026-12-11T10:00:00Z",
          },
        ],
        statements: [],
        payments: [],
        finance_rules: DEFAULT_FINANCE_RULES,
        server_time: "2026-12-11T18:00:00Z",
      },
    };

    const mockFetch = vi.fn(
      async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
        callCount += 1;
        const url = String(input);
        expect(url).toBe("http://192.168.1.44:8420/api/v1/sync");
        const headers = init?.headers as Record<string, string>;
        expect(headers["X-Auth-Token"]).toBe("secret-token");
        const parsed = JSON.parse(String(init?.body)) as {
          mutations: Array<{ client_mutation_id: string }>;
        };
        syncedPayloads.push(parsed.mutations);

        if (callCount === 1) {
          throw new TypeError("Network request failed");
        }
        return new Response(JSON.stringify(recoveredResponse), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      },
    );

    const client = new KartPilotApiClient({
      serverUrl: "http://192.168.1.44:8420/",
      authToken: "secret-token",
      fetchImpl: mockFetch,
    });

    // 1. Offline outage retains both queued mutations
    const failedFlush = await store.flushQueue(client);
    expect(failedFlush.flushed).toBe(false);
    expect(failedFlush.remainingCount).toBe(2);
    expect(await store.getPendingMutations()).toHaveLength(2);

    // 2. Recovery flushes with client_mutation_ids, clears applied items, updates snapshot
    const okFlush = await store.flushQueue(client);
    expect(okFlush.flushed).toBe(true);
    expect(okFlush.appliedCount).toBe(1);
    expect(okFlush.alreadyAppliedCount).toBe(1);
    expect(okFlush.remainingCount).toBe(0);
    expect(syncedPayloads[1].map((m) => m.client_mutation_id)).toEqual([
      m1.client_mutation_id,
      m2.client_mutation_id,
    ]);
    expect(await store.getPendingMutations()).toHaveLength(0);

    const snap = await store.loadSnapshot();
    expect(snap.cards).toHaveLength(1);
    expect(snap.cards[0].id).toBe("card-offline-1");
    expect(snap.lastSyncedAt).toBe("2026-12-11T18:00:00Z");

    // 3. Partial error retains only failed mutations
    const mGood = await store.enqueueMutation("upsert_card", { id: "c-ok" });
    const mBad = await store.enqueueMutation("record_payment", {
      card_id: "missing",
      amount_kurus: 100,
    });
    const partialClient = new KartPilotApiClient({
      serverUrl: "http://192.168.1.44:8420",
      authToken: "secret-token",
      fetchImpl: async () =>
        new Response(
          JSON.stringify({
            results: [
              {
                client_mutation_id: mGood.client_mutation_id,
                mutation_type: "upsert_card",
                status: "applied",
                already_applied: false,
                result: {},
              },
              {
                client_mutation_id: mBad.client_mutation_id,
                mutation_type: "record_payment",
                status: "error",
                already_applied: false,
                result: null,
                error: "Card 'missing' not found",
              },
            ],
            snapshot: recoveredResponse.snapshot,
          } satisfies SyncResponse),
          { status: 200, headers: { "Content-Type": "application/json" } },
        ),
    });
    const partialFlush = await store.flushQueue(partialClient);
    expect(partialFlush.flushed).toBe(true);
    expect(partialFlush.failedCount).toBe(1);
    expect(partialFlush.remainingCount).toBe(1);
    const remaining = await store.getPendingMutations();
    expect(remaining).toHaveLength(1);
    expect(remaining[0].client_mutation_id).toBe(mBad.client_mutation_id);

    // 4. ApiError carries HTTP status + detail and UpdateManifest contract check
    const errClient = new KartPilotApiClient({
      serverUrl: "http://192.168.1.44:8420",
      authToken: "bad",
      fetchImpl: async () =>
        new Response(JSON.stringify({ detail: "Invalid token" }), {
          status: 401,
          headers: { "Content-Type": "application/json" },
        }),
    });
    await expect(errClient.listCards()).rejects.toMatchObject({
      name: "ApiError",
      status: 401,
      detail: "Invalid token",
    } satisfies Partial<ApiError>);

    const sampleManifest: UpdateManifest = {
      schemaVersion: 1,
      version: "1.0.1",
      buildNumber: 2,
      releasedAt: "2026-12-11T18:00:00Z",
      releaseHash: "a".repeat(64),
      minNativeShellVersion: "1.0.0",
      releaseNotes: "Patch",
      platforms: {
        ios: {
          entryBundle: "main.ios.jsbundle",
          files: [
            {
              path: "main.ios.jsbundle",
              url: "/updates/packages/sha256/" + "a".repeat(64) + "/main.ios.jsbundle",
              sha256: "a".repeat(64),
              size: 1024,
              mimeType: "application/javascript",
            },
          ],
        },
      },
    };
    expect(sampleManifest.platforms.ios?.entryBundle).toBe("main.ios.jsbundle");
  });

  it("test_due_reminder_schedule_skips_paid_and_past", async () => {
    const cards: Card[] = [
      {
        id: "card-garanti",
        bank_key: "garanti",
        bank_name: "Garanti BBVA",
        card_alias: "Bonus Gold",
        last4: "4567",
        card_color: "#00875A",
        total_limit_kurus: 8_000_000,
        available_limit_kurus: 5_000_000,
        statement_day: 5,
        due_day_offset: 10,
        custom_min_ratio: null,
        monthly_interest_rate: null,
        is_active: true,
        created_at: "2026-12-01T00:00:00Z",
        updated_at: "2026-12-01T00:00:00Z",
      },
    ];

    const statements: Statement[] = [
      {
        id: "stmt-future",
        card_id: "card-garanti",
        period_key: "2026-12",
        currency: "TRY",
        statement_date: "2026-12-10",
        due_date: "2026-12-20",
        statement_debt_kurus: 1_500_000,
        remaining_statement_debt_kurus: 1_500_000,
        min_payment_kurus: 600_000,
        remaining_min_payment_kurus: 600_000,
        unbilled_spending_kurus: 0,
        paid_amount_kurus: 0,
        status: "unpaid",
        verification_status: "verified",
        ocr_audit_json: null,
        created_at: "2026-12-10T00:00:00Z",
        updated_at: "2026-12-10T00:00:00Z",
      },
      {
        id: "stmt-near",
        card_id: "card-garanti",
        period_key: "2026-12-near",
        currency: "TRY",
        statement_date: "2026-12-08",
        due_date: "2026-12-18",
        statement_debt_kurus: 500_000,
        remaining_statement_debt_kurus: 500_000,
        min_payment_kurus: 200_000,
        remaining_min_payment_kurus: 200_000,
        unbilled_spending_kurus: 0,
        paid_amount_kurus: 0,
        status: "unpaid",
        verification_status: "verified",
        ocr_audit_json: null,
        created_at: "2026-12-08T00:00:00Z",
        updated_at: "2026-12-08T00:00:00Z",
      },
      {
        id: "stmt-paid",
        card_id: "card-garanti",
        period_key: "2026-11",
        currency: "TRY",
        statement_date: "2026-11-12",
        due_date: "2026-12-22",
        statement_debt_kurus: 1_000_000,
        remaining_statement_debt_kurus: 0,
        min_payment_kurus: 400_000,
        remaining_min_payment_kurus: 0,
        unbilled_spending_kurus: 0,
        paid_amount_kurus: 1_000_000,
        status: "paid",
        verification_status: "verified",
        ocr_audit_json: null,
        created_at: "2026-11-12T00:00:00Z",
        updated_at: "2026-12-01T00:00:00Z",
      },
    ];

    const now = new Date(2026, 11, 16, 12, 0, 0, 0); // 2026-12-16 12:00 local
    const schedule = buildDueReminderSchedule(statements, cards, now);

    // stmt-paid skipped; stmt-near skips 2026-12-15 (past), keeps 12-17 and 12-18; stmt-future keeps 12-17, 12-19, 12-20
    expect(schedule).toHaveLength(5);
    expect(schedule.some((item) => item.statementId === "stmt-paid")).toBe(false);

    const futureItems = schedule.filter((item) => item.statementId === "stmt-future");
    expect(futureItems.map((i) => i.daysBeforeDue)).toEqual([3, 1, 0]);
    for (const item of schedule) {
      expect(item.triggerAt.getHours()).toBe(9);
      expect(item.triggerAt.getMinutes()).toBe(0);
      expect(item.triggerAt.getTime()).toBeGreaterThan(now.getTime());
    }

    const nearItems = schedule.filter((item) => item.statementId === "stmt-near");
    expect(nearItems.map((i) => i.daysBeforeDue)).toEqual([1, 0]);

    // Web platform gracefully no-ops
    const webRes = await syncLocalNotifications(statements, cards, {
      now,
      platformOS: "web",
    });
    expect(webRes.scheduled).toBe(0);
    expect(webRes.skippedReason).toBe("web");

    // iOS adapter cancels stale kartpilot-due-* reminders and schedules valid future ones
    const canceledIds: string[] = [];
    const scheduledCalls: Array<{
      identifier?: string;
      title?: string | null;
      triggerDate: Date | number;
    }> = [];
    const iosRes = await syncLocalNotifications(statements, cards, {
      now,
      platformOS: "ios",
      notificationsModule: {
        getPermissionsAsync: async () => ({ status: "granted" }),
        requestPermissionsAsync: async () => ({ status: "granted" }),
        getAllScheduledNotificationsAsync: async () => [
          { identifier: "kartpilot-due-old-d1" },
          { identifier: "unrelated-reminder" },
        ],
        cancelScheduledNotificationAsync: async (id) => {
          canceledIds.push(id);
        },
        scheduleNotificationAsync: async (req) => {
          scheduledCalls.push({
            identifier: req.identifier,
            title: req.content.title,
            triggerDate: req.trigger.date,
          });
          return req.identifier ?? "id";
        },
      },
    });
    expect(iosRes.canceled).toBe(1);
    expect(canceledIds).toEqual(["kartpilot-due-old-d1"]);
    expect(iosRes.scheduled).toBe(5);
    expect(scheduledCalls).toHaveLength(5);

    // Disabling reminders cancels ONLY kartpilot-due-* without requesting permissions, and leaves unrelated ones alone
    const getPermsMock = vi.fn(async () => ({ status: "denied" }));
    const reqPermsMock = vi.fn(async () => ({ status: "denied" }));
    const disableCanceledIds: string[] = [];
    const canceledCount = await cancelDueReminders({
      getPermissionsAsync: getPermsMock,
      requestPermissionsAsync: reqPermsMock,
      getAllScheduledNotificationsAsync: async () => [
        { identifier: "kartpilot-due-stmt1-d3" },
        { identifier: "kartpilot-due-stmt1-d0" },
        { identifier: "unrelated-reminder" },
        { identifier: "bank-promo-alert" },
      ],
      cancelScheduledNotificationAsync: async (id) => {
        disableCanceledIds.push(id);
      },
      scheduleNotificationAsync: async () => "unused",
    });
    expect(canceledCount).toBe(2);
    expect(disableCanceledIds).toEqual([
      "kartpilot-due-stmt1-d3",
      "kartpilot-due-stmt1-d0",
    ]);
    expect(getPermsMock).not.toHaveBeenCalled();
    expect(reqPermsMock).not.toHaveBeenCalled();

    // Web platform gracefully no-ops cancelDueReminders
    expect(
      await cancelDueReminders({
        platformOS: "web",
        notificationsModule: {
          getAllScheduledNotificationsAsync: async () => [
            { identifier: "kartpilot-due-stmt1-d3" },
          ],
          cancelScheduledNotificationAsync: async () => {
            throw new Error("must not run on web");
          },
        },
      }),
    ).toBe(0);
  });

  it("test_concurrent_offline_enqueues_are_serialized_without_lost_writes", async () => {
    const rawMap = new Map<string, string>();
    const asyncDelayedStorage = {
      async getItem(key: string): Promise<string | null> {
        await new Promise((resolve) => setTimeout(resolve, 4));
        return rawMap.get(key) ?? null;
      },
      async setItem(key: string, value: string): Promise<void> {
        await new Promise((resolve) => setTimeout(resolve, 4));
        rawMap.set(key, value);
      },
      async removeItem(key: string): Promise<void> {
        rawMap.delete(key);
      },
    };
    const store = new OfflineSyncStore(asyncDelayedStorage);

    const results = await Promise.all([
      store.enqueueMutation("upsert_card", { id: "card-1" }, "mut-1"),
      store.enqueueMutation("upsert_card", { id: "card-2" }, "mut-2"),
      store.enqueueMutation("record_payment", { id: "pay-3" }, "mut-3"),
    ]);

    expect(results.map((r) => r.client_mutation_id)).toEqual([
      "mut-1",
      "mut-2",
      "mut-3",
    ]);
    const queued = await store.getPendingMutations();
    expect(queued.map((q) => q.client_mutation_id)).toEqual([
      "mut-1",
      "mut-2",
      "mut-3",
    ]);
  });

  it("test_validation_invariants_and_api_client_timeout_multipart", async () => {
    // Multi-image conflict + BDDK + date-window + limit-bound violations
    const badParsed = parseBankBlocks([
      { text: "DenizBank", bbox: [0.05, 0.04, 0.3, 0.04], confidence: 0.99 },
      { text: "Ekstre Borcu", bbox: [0.05, 0.16, 0.3, 0.03], confidence: 0.99, source_image_index: 0 },
      { text: "20.000,00 TL", bbox: [0.65, 0.16, 0.28, 0.03], confidence: 0.99, source_image_index: 0 },
      { text: "Ekstre Borcu", bbox: [0.05, 0.16, 0.3, 0.03], confidence: 0.99, source_image_index: 1 },
      { text: "21.000,00 TL", bbox: [0.65, 0.16, 0.28, 0.03], confidence: 0.99, source_image_index: 1 },
      { text: "Asgari Ödeme Tutarı", bbox: [0.05, 0.23, 0.35, 0.03], confidence: 0.99, source_image_index: 0 },
      { text: "2.000,00 TL", bbox: [0.65, 0.23, 0.28, 0.03], confidence: 0.99, source_image_index: 0 },
      { text: "Hesap Kesim Tarihi", bbox: [0.05, 0.3, 0.35, 0.03], confidence: 0.99, source_image_index: 0 },
      { text: "01.12.2026", bbox: [0.7, 0.3, 0.22, 0.03], confidence: 0.99, source_image_index: 0 },
      { text: "Son Ödeme Tarihi", bbox: [0.05, 0.37, 0.35, 0.03], confidence: 0.99, source_image_index: 0 },
      { text: "25.12.2026", bbox: [0.7, 0.37, 0.22, 0.03], confidence: 0.99, source_image_index: 0 },
      { text: "Toplam Limit", bbox: [0.05, 0.44, 0.3, 0.03], confidence: 0.99, source_image_index: 0 },
      { text: "80.000,00 TL", bbox: [0.65, 0.44, 0.28, 0.03], confidence: 0.99, source_image_index: 0 },
      { text: "Kullanılabilir Limit", bbox: [0.05, 0.51, 0.35, 0.03], confidence: 0.99, source_image_index: 0 },
      { text: "90.000,00 TL", bbox: [0.65, 0.51, 0.28, 0.03], confidence: 0.99, source_image_index: 0 },
    ]);
    const badReport = validateExtraction(badParsed, null, null, DEFAULT_FINANCE_RULES);
    expect(badReport.zero_error_ready).toBe(false);
    expect(badReport.fields.statement_debt_kurus.status).toBe("needs_review");
    expect(badReport.fields.min_payment_kurus.status).toBe("needs_review");
    expect(badReport.fields.statement_date.status).toBe("needs_review");
    expect(badReport.fields.due_date.status).toBe("needs_review");
    expect(badReport.fields.available_limit_kurus.status).toBe("needs_review");
    expect(badReport.fields.total_limit_kurus.status).toBe("needs_review");

    // AbortController timeout guard
    const slowClient = new KartPilotApiClient({
      serverUrl: "http://192.168.1.44:8420",
      authToken: "tok",
      timeoutMs: 15,
      fetchImpl: (_input, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => {
            const abortErr = new Error("The operation was aborted");
            abortErr.name = "AbortError";
            reject(abortErr);
          });
        }),
    });
    await expect(slowClient.health()).rejects.toMatchObject({
      name: "ApiError",
      isTimeout: true,
      isNetworkError: true,
    });

    // Multipart OCR FormData submission with Apple Vision blocks
    let capturedForm: FormData | null = null;
    const ocrClient = new KartPilotApiClient({
      serverUrl: "http://192.168.1.44:8420",
      authToken: "tok",
      fetchImpl: async (input, init) => {
        expect(String(input)).toBe("http://192.168.1.44:8420/api/v1/ocr/analyze");
        capturedForm = init?.body as FormData;
        return new Response(
          JSON.stringify({
            bank_key: "garanti",
            bank_name: "Garanti BBVA",
            engines_used: ["rapidocr", "apple_vision"],
            dark_theme_detected: true,
            fields: {},
            validation_summary: { zero_error_ready: true, warnings: [] },
            reconciliation_hint: null,
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      },
    });
    const ocrRes = await ocrClient.analyzeScreenshots({
      images: [new Blob([new Uint8Array([1, 2, 3])], { type: "image/png" })],
      card_id: "card-1",
      hint_bank: "garanti",
      ios_vision_blocks: [
        { text: "Garanti BBVA", bbox: [0.05, 0.04, 0.4, 0.04], confidence: 0.99 },
      ],
    });
    expect(ocrRes.bank_key).toBe("garanti");
    expect(capturedForm).not.toBeNull();
    expect(capturedForm!.get("card_id")).toBe("card-1");
    expect(capturedForm!.get("hint_bank")).toBe("garanti");
    const visionPayload = JSON.parse(String(capturedForm!.get("ios_vision_blocks_json")));
    expect(visionPayload[0].source_image_index).toBe(0);
  });
});
