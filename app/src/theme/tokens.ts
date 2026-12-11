import { Platform, type TextStyle } from "react-native";
import type { BankKey, CanonicalFieldKey } from "../domain/types";

export type ThemeMode = "dark" | "light";

export interface ThemeTokens {
  mode: ThemeMode;
  background: string;
  surface: string;
  surfaceElevated: string;
  surfaceMuted: string;
  surfaceFrosted: string;
  border: string;
  borderStrong: string;
  text: string;
  textSecondary: string;
  textMuted: string;
  accent: string;
  accentSoft: string;
  success: string;
  successSoft: string;
  warning: string;
  warningSoft: string;
  danger: string;
  dangerSoft: string;
  shadowColor: string;
}

export const DARK_THEME: ThemeTokens = {
  mode: "dark",
  background: "#000000",
  surface: "#111318",
  surfaceElevated: "#1C1C1E",
  surfaceMuted: "#16181F",
  surfaceFrosted: "rgba(22, 24, 30, 0.90)",
  border: "rgba(255, 255, 255, 0.10)",
  borderStrong: "rgba(255, 255, 255, 0.19)",
  text: "#F8FAFC",
  textSecondary: "#A3ACB9",
  textMuted: "#6B7280",
  accent: "#0A84FF",
  accentSoft: "rgba(10, 132, 255, 0.18)",
  success: "#30D158",
  successSoft: "rgba(48, 209, 88, 0.16)",
  warning: "#FF9F0A",
  warningSoft: "rgba(255, 159, 10, 0.18)",
  danger: "#FF453A",
  dangerSoft: "rgba(255, 69, 58, 0.18)",
  shadowColor: "#000000",
};

export const LIGHT_THEME: ThemeTokens = {
  mode: "light",
  background: "#F2F2F7",
  surface: "#FFFFFF",
  surfaceElevated: "#F8FAFC",
  surfaceMuted: "#E5E7EB",
  surfaceFrosted: "rgba(255, 255, 255, 0.92)",
  border: "rgba(15, 23, 42, 0.08)",
  borderStrong: "rgba(15, 23, 42, 0.16)",
  text: "#0F172A",
  textSecondary: "#475569",
  textMuted: "#64748B",
  accent: "#007AFF",
  accentSoft: "rgba(0, 122, 255, 0.12)",
  success: "#16A34A",
  successSoft: "rgba(22, 163, 74, 0.12)",
  warning: "#D97706",
  warningSoft: "rgba(217, 119, 6, 0.14)",
  danger: "#DC2626",
  dangerSoft: "rgba(220, 38, 38, 0.12)",
  shadowColor: "#0F172A",
};

export function getTheme(mode: ThemeMode): ThemeTokens {
  return mode === "light" ? LIGHT_THEME : DARK_THEME;
}

export interface BankCardPalette {
  key: BankKey;
  displayName: string;
  appBadge: string;
  startColor: string;
  endColor: string;
  accentColor: string;
  chipColor: string;
}

export const BANK_CARD_PALETTES: Readonly<Record<BankKey, BankCardPalette>> = {
  denizbank: {
    key: "denizbank",
    displayName: "DenizBank",
    appBadge: "MobilDeniz",
    startColor: "#002D72",
    endColor: "#00A3E0",
    accentColor: "#38BDF8",
    chipColor: "#E2E8F0",
  },
  ziraat: {
    key: "ziraat",
    displayName: "Ziraat Bankası",
    appBadge: "Bankkart",
    startColor: "#C8102E",
    endColor: "#7A0A1C",
    accentColor: "#FF6B78",
    chipColor: "#FDE68A",
  },
  isbank: {
    key: "isbank",
    displayName: "Türkiye İş Bankası",
    appBadge: "Maximum",
    startColor: "#00338D",
    endColor: "#E6007E",
    accentColor: "#F472B6",
    chipColor: "#E2E8F0",
  },
  garanti: {
    key: "garanti",
    displayName: "Garanti BBVA",
    appBadge: "Bonus",
    startColor: "#007A3D",
    endColor: "#004B23",
    accentColor: "#34D399",
    chipColor: "#D1FAE5",
  },
};

export function getBankPalette(bankKey: string): BankCardPalette {
  if (bankKey in BANK_CARD_PALETTES) {
    return BANK_CARD_PALETTES[bankKey as BankKey];
  }
  return BANK_CARD_PALETTES.denizbank;
}

export const TABULAR_NUMS: TextStyle = {
  fontVariant: ["tabular-nums"],
};

export const FIELD_DISPLAY_LABELS: Readonly<Record<CanonicalFieldKey, string>> = {
  statement_debt_kurus: "Dönem Borcu",
  remaining_statement_debt_kurus: "Kalan Ekstre Borcu",
  min_payment_kurus: "Asgari Ödeme",
  remaining_min_payment_kurus: "Kalan Asgari",
  unbilled_spending_kurus: "Dönem İçi Harcama",
  statement_date: "Hesap Kesim",
  due_date: "Son Ödeme",
  total_limit_kurus: "Toplam Limit",
  available_limit_kurus: "Kullanılabilir Limit",
};

export type HapticStyle =
  | "selection"
  | "light"
  | "medium"
  | "success"
  | "warning"
  | "error";

export function triggerHaptic(style: HapticStyle = "light"): void {
  if (Platform.OS !== "ios") {
    return;
  }
  void import("expo-haptics")
    .then((Haptics) => {
      if (style === "selection") {
        return Haptics.selectionAsync();
      }
      if (style === "light") {
        return Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
      }
      if (style === "medium") {
        return Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium);
      }
      if (style === "success") {
        return Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
      }
      if (style === "warning") {
        return Haptics.notificationAsync(Haptics.NotificationFeedbackType.Warning);
      }
      return Haptics.notificationAsync(Haptics.NotificationFeedbackType.Error);
    })
    .catch(() => {
      // Safe no-op when native haptics module is unavailable
    });
}

export function formatKurusForInput(kurus: number | null | undefined): string {
  if (kurus === null || kurus === undefined || !Number.isFinite(kurus)) {
    return "";
  }
  const safe = Math.max(0, Math.round(kurus));
  const whole = Math.floor(safe / 100);
  const frac = String(safe % 100).padStart(2, "0");
  const wholeStr = String(whole).replace(/\B(?=(\d{3})+(?!\d))/g, ".");
  return `${wholeStr},${frac}`;
}

/**
 * Parse manual user money input (`14.250,75`, `35000`, `1250.50`) into non-negative integer kuruş.
 */
export function parseManualMoneyToKurus(raw: string): number | null {
  const cleaned = raw
    .replace(/₺|TL|TRY/gi, "")
    .replace(/\s+/g, "")
    .trim();
  if (!cleaned) {
    return null;
  }

  if (/^\d{1,3}(?:\.\d{3})*,\d{1,2}$/.test(cleaned) || /^\d+,\d{1,2}$/.test(cleaned)) {
    const [wholePart, fracPart] = cleaned.split(",");
    const whole = parseInt(wholePart.replace(/\./g, ""), 10);
    const frac = parseInt(fracPart.padEnd(2, "0").slice(0, 2), 10);
    return whole * 100 + frac;
  }

  if (/^\d{1,3}(?:\.\d{3})+$/.test(cleaned)) {
    const whole = parseInt(cleaned.replace(/\./g, ""), 10);
    return whole * 100;
  }

  if (/^\d+\.\d{1,2}$/.test(cleaned)) {
    const [wholePart, fracPart] = cleaned.split(".");
    const whole = parseInt(wholePart, 10);
    const frac = parseInt(fracPart.padEnd(2, "0").slice(0, 2), 10);
    return whole * 100 + frac;
  }

  if (/^\d+$/.test(cleaned)) {
    return parseInt(cleaned, 10) * 100;
  }

  return null;
}

export function formatIsoDateShortTr(isoDate: string | null | undefined): string {
  if (!isoDate) {
    return "—";
  }
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(isoDate.trim());
  if (!match) {
    return isoDate;
  }
  return `${match[3]}.${match[2]}.${match[1]}`;
}
