from __future__ import annotations

import re
import unicodedata
from dataclasses import dataclass

CANONICAL_FIELD_KEYS: tuple[str, ...] = (
    "statement_debt_kurus",
    "remaining_statement_debt_kurus",
    "min_payment_kurus",
    "remaining_min_payment_kurus",
    "unbilled_spending_kurus",
    "total_limit_kurus",
    "available_limit_kurus",
    "statement_date",
    "due_date",
)

CORE_FINANCIAL_FIELDS: frozenset[str] = frozenset(
    {
        "statement_debt_kurus",
        "remaining_statement_debt_kurus",
        "min_payment_kurus",
        "remaining_min_payment_kurus",
        "unbilled_spending_kurus",
        "total_limit_kurus",
        "available_limit_kurus",
    }
)

_TR_CHAR_MAP = str.maketrans(
    {
        "İ": "i",
        "I": "i",
        "ı": "i",
        "Ş": "s",
        "ş": "s",
        "Ğ": "g",
        "ğ": "g",
        "Ü": "u",
        "ü": "u",
        "Ö": "o",
        "ö": "o",
        "Ç": "c",
        "ç": "c",
    }
)


@dataclass
class OcrTextBlock:
    """Normalized OCR bounding box and text extracted from a screenshot."""

    text: str
    bbox: tuple[float, float, float, float]
    confidence: float
    source_image_index: int = 0


@dataclass(frozen=True)
class BankProfile:
    """Calibrated Turkish label dictionary and exclusion rules for one bank."""

    key: str
    display_name: str
    brand_keywords: tuple[str, ...]
    field_labels: dict[str, tuple[str, ...]]
    forbidden_neighbors: tuple[str, ...]
    theme_primary_hex: str
    theme_secondary_hex: str


def normalize_tr_text(text: str) -> str:
    """Transliterate Turkish diacritics and repair common OCR glyph confusions."""
    mapped = text.translate(_TR_CHAR_MAP)
    decomposed = unicodedata.normalize("NFKD", mapped)
    stripped = "".join(ch for ch in decomposed if unicodedata.category(ch) != "Mn")
    lowered = stripped.lower()
    # Repair frequent PP-OCR Turkish word confusions on label tokens
    lowered = re.sub(r"\btutar[l1i]\b", "tutari", lowered)
    lowered = re.sub(r"\btarih[l1i]\b", "tarihi", lowered)
    lowered = re.sub(r"\blimit[l1i]\b", "limiti", lowered)
    lowered = re.sub(r"\btoplam[l1i]\b", "toplami", lowered)
    lowered = re.sub(r"\bi[cg]i\b", "ici", lowered)
    lowered = re.sub(r"\bbor[cg]\b", "borc", lowered)
    lowered = re.sub(r"\s+", " ", lowered).strip()
    return lowered


def normalize_tr_spaceless(text: str) -> str:
    """Produce alphanumeric-only normalized text for space-dropped OCR blocks."""
    return re.sub(r"[^a-z0-9]+", "", normalize_tr_text(text))


BANK_PROFILES: dict[str, BankProfile] = {
    "denizbank": BankProfile(
        key="denizbank",
        display_name="DenizBank",
        brand_keywords=(
            "mobildeniz",
            "denizbank",
            "denizbonus",
            "deniz kart",
        ),
        field_labels={
            "statement_debt_kurus": (
                "Ekstre Borcu",
                "Dönem Borcu",
                "Kesilmiş Dönem Borcu",
            ),
            "remaining_statement_debt_kurus": (
                "Kalan Ekstre Borcu",
                "Kalan Dönem Borcu",
            ),
            "min_payment_kurus": (
                "Asgari Ödeme Tutarı",
                "Asgari Ödeme",
            ),
            "remaining_min_payment_kurus": (
                "Kalan Asgari Borç",
                "Kalan Asgari Ödeme Tutarı",
                "Kalan Asgari Ödeme",
                "Kalan Asgari Tutar",
            ),
            "unbilled_spending_kurus": (
                "Güncel Borç",
                "Dönem İçi Harcama",
                "Dönem İçi Harcamalar",
            ),
            "statement_date": ("Hesap Kesim Tarihi",),
            "due_date": ("Son Ödeme Tarihi",),
            "available_limit_kurus": ("Kullanılabilir Limit",),
            "total_limit_kurus": ("Toplam Limit", "Kart Limiti"),
        },
        forbidden_neighbors=(
            "DenizBonus",
            "Bonus",
            "Mil",
            "Puan",
        ),
        theme_primary_hex="#0A1A44",
        theme_secondary_hex="#00A6D6",
    ),
    "ziraat": BankProfile(
        key="ziraat",
        display_name="Ziraat Bankası",
        brand_keywords=(
            "ziraat mobil",
            "ziraat bankasi",
            "bankkart combo",
            "bankkart lira",
            "bankkart",
            "ziraat",
        ),
        field_labels={
            "statement_debt_kurus": (
                "Dönem Borcu",
                "Ekstre Borcu",
            ),
            "remaining_statement_debt_kurus": (
                "Kalan Dönem Borcu",
                "Kalan Ekstre Borcu",
            ),
            "min_payment_kurus": (
                "Asgari Ödeme Tutarı",
                "Asgari Ödeme",
            ),
            "remaining_min_payment_kurus": (
                "Kalan Asgari Tutar",
                "Kalan Asgari Ödeme Tutarı",
                "Kalan Asgari Ödeme",
                "Kalan Asgari Borç",
            ),
            "unbilled_spending_kurus": (
                "Güncel Dönem İçi Harcamalar",
                "Dönem İçi Harcama",
                "Dönem İçi Harcamalar",
                "Güncel Borç",
            ),
            "statement_date": ("Hesap Kesim Tarihi",),
            "due_date": ("Son Ödeme Tarihi",),
            "available_limit_kurus": ("Kullanılabilir Limit",),
            "total_limit_kurus": ("Kart Limiti", "Toplam Limit"),
        },
        forbidden_neighbors=(
            "Vadesiz Hesap Bakiyesi",
            "Hesap Bakiyesi",
            "Bankkart Lira",
            "Kullanılabilir Bakiye",
            "Vadesiz",
        ),
        theme_primary_hex="#C8102E",
        theme_secondary_hex="#1E1E24",
    ),
    "isbank": BankProfile(
        key="isbank",
        display_name="İş Bankası",
        brand_keywords=(
            "turkiye is bankasi",
            "is bankasi",
            "iscep",
            "maximum mobil",
            "maxipuan",
            "maximum",
        ),
        field_labels={
            "statement_debt_kurus": (
                "Dönem Borcu",
                "Ekstre Borcu",
            ),
            "remaining_statement_debt_kurus": (
                "Kalan Dönem Borcu",
                "Kalan Ekstre Borcu",
            ),
            "min_payment_kurus": (
                "Asgari Ödeme Tutarı",
                "Asgari Ödeme",
            ),
            "remaining_min_payment_kurus": (
                "Kalan Asgari Ödeme Tutarı",
                "Kalan Asgari Ödeme",
                "Kalan Asgari Tutar",
                "Kalan Asgari Borç",
            ),
            "unbilled_spending_kurus": (
                "Güncel Borç",
                "Dönem İçi Harcama",
                "Dönem İçi Harcamalar",
            ),
            "statement_date": ("Hesap Kesim Tarihi",),
            "due_date": ("Son Ödeme Tarihi",),
            "available_limit_kurus": ("Kullanılabilir Limit",),
            "total_limit_kurus": ("Kart Limiti", "Toplam Limit"),
        },
        forbidden_neighbors=(
            "MaxiPuan",
            "Bekleyen Provizyon",
            "Taksitli Borç Toplamı",
            "Toplam Taksit",
        ),
        theme_primary_hex="#003B7E",
        theme_secondary_hex="#D91E63",
    ),
    "garanti": BankProfile(
        key="garanti",
        display_name="Garanti BBVA",
        brand_keywords=(
            "garanti bbva",
            "garanti mobil",
            "bonusflas",
            "garanti",
        ),
        field_labels={
            "statement_debt_kurus": (
                "Ekstre Borcu",
                "Dönem Borcu",
            ),
            "remaining_statement_debt_kurus": (
                "Kalan Ekstre Borcu",
                "Kalan Dönem Borcu",
            ),
            "min_payment_kurus": (
                "Asgari Ödeme Tutarı",
                "Asgari Ödeme",
            ),
            "remaining_min_payment_kurus": (
                "Kalan Asgari Ödeme",
                "Kalan Asgari Ödeme Tutarı",
                "Kalan Asgari Tutar",
                "Kalan Asgari Borç",
            ),
            "unbilled_spending_kurus": (
                "Dönem İçi Harcama",
                "Dönem İçi Harcamalar",
                "Güncel Borç",
                "Güncel Dönem İçi Harcamalar",
            ),
            "statement_date": ("Hesap Kesim Tarihi",),
            "due_date": ("Son Ödeme Tarihi",),
            "available_limit_kurus": ("Kullanılabilir Limit",),
            "total_limit_kurus": ("Kart Limiti", "Toplam Limit"),
        },
        forbidden_neighbors=(
            "Bonus Bakiye",
            "Toplam Bonus",
            "Kullanılabilir Nakit",
            "Bonus",
        ),
        theme_primary_hex="#00875A",
        theme_secondary_hex="#0D0F14",
    ),
}

_BANK_SUB_CUES: dict[str, tuple[str, ...]] = {
    "denizbank": ("kalan asgari borc",),
    "ziraat": ("kalan asgari tutar", "guncel donem ici harcamalar", "vadesiz hesap bakiyesi"),
    "isbank": ("kalan asgari odeme tutari", "bekleyen provizyon", "taksitli borc toplami"),
    "garanti": ("bonus bakiye", "toplam bonus", "kullanilabilir nakit"),
}


def detect_bank_key(
    blocks: list[OcrTextBlock],
    hint_bank: str | None = None,
) -> tuple[str | None, float]:
    """Identify which of the 4 supported banks a screenshot belongs to."""
    normalized_hint = hint_bank.strip().lower() if hint_bank else None
    if normalized_hint not in BANK_PROFILES:
        normalized_hint = None

    scores: dict[str, float] = {key: 0.0 for key in BANK_PROFILES}
    brand_scores: dict[str, float] = {key: 0.0 for key in BANK_PROFILES}
    confidences: dict[str, list[float]] = {key: [] for key in BANK_PROFILES}
    brand_confidences: dict[str, list[float]] = {key: [] for key in BANK_PROFILES}

    for block in blocks:
        norm = normalize_tr_text(block.text)
        spaceless = normalize_tr_spaceless(block.text)
        if not norm:
            continue

        for bank_key, profile in BANK_PROFILES.items():
            matched_brand = False
            for kw in profile.brand_keywords:
                kw_norm = normalize_tr_text(kw)
                kw_spaceless = normalize_tr_spaceless(kw)
                if kw_norm in norm or (kw_spaceless and kw_spaceless in spaceless):
                    scores[bank_key] += 3.0
                    brand_scores[bank_key] += 3.0
                    confidences[bank_key].append(block.confidence)
                    brand_confidences[bank_key].append(block.confidence)
                    matched_brand = True
            if not matched_brand:
                for cue in _BANK_SUB_CUES.get(bank_key, ()):
                    cue_spaceless = normalize_tr_spaceless(cue)
                    if cue in norm or (cue_spaceless and cue_spaceless in spaceless):
                        scores[bank_key] += 1.0
                        confidences[bank_key].append(block.confidence)

    best_key = max(scores, key=lambda k: scores[k])
    best_score = scores[best_key]

    if best_score <= 0.0:
        if normalized_hint is not None:
            return normalized_hint, 0.75
        return None, 0.0

    # Only override an explicit hint when a different bank has a high-confidence brand match
    if normalized_hint is not None:
        best_brand_confs = brand_confidences[best_key]
        best_brand_avg = (
            sum(best_brand_confs) / len(best_brand_confs) if best_brand_confs else 0.0
        )
        high_conf_brand_override = (
            brand_scores[best_key] >= 3.0 and best_brand_avg >= 0.70
        )
        if scores[normalized_hint] >= best_score * 0.5 or not high_conf_brand_override:
            best_key = normalized_hint
            best_score = max(scores[best_key], 3.0)

    confs = confidences[best_key]
    avg_conf = sum(confs) / len(confs) if confs else 0.85
    final_conf = min(0.99, max(0.70, avg_conf * min(1.0, 0.85 + 0.05 * best_score)))
    return best_key, round(final_conf, 4)
