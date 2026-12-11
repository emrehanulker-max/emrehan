from __future__ import annotations

import re
from dataclasses import dataclass, field
from datetime import date, datetime

from app.ocr.bank_profiles import (
    BANK_PROFILES,
    OcrTextBlock,
    detect_bank_key,
    normalize_tr_spaceless,
    normalize_tr_text,
)

_CURRENCY_PREFIX_RE = re.compile(r"^(?:₺|TL|TRY)\s*", re.IGNORECASE)
_CURRENCY_SUFFIX_RE = re.compile(r"(?:\s*(?:₺|TL|TRY|tl|t))+$", re.IGNORECASE)
_STRICT_TR_GROUPED_RE = re.compile(r"^[+-]?\d{1,3}(?:\.\d{3})+,\d{2}$")
_STRICT_TR_PLAIN_RE = re.compile(r"^[+-]?\d+,\d{2}$")
_ANY_DIGIT_RE = re.compile(r"\d")
_NON_NUMERIC_ALPHA_RE = re.compile(r"[a-zA-ZçğıöşüÇĞİÖŞÜ]")
_PURE_NUMERIC_CHAR_RE = re.compile(r"^[+-]?[\d.,\s]+$")

_NUMERIC_DATE_RE = re.compile(
    r"(?<!\d)(\d{1,2})[./-](\d{1,2})[./-](\d{4})(?!\d)"
)
_ISO_DATE_RE = re.compile(r"(?<!\d)(\d{4})-(\d{2})-(\d{2})(?!\d)")
_TEXT_DATE_FULL_RE = re.compile(
    r"(?<!\d)(\d{1,2})\s*([a-z]+)\s*(\d{4})(?!\d)"
)
_TEXT_DATE_NO_YEAR_RE = re.compile(r"(?<!\d)(\d{1,2})\s*([a-z]{3,})(?!\d)")
_SHORT_NUMERIC_DATE_RE = re.compile(r"(?<!\d)(\d{1,2})[./](\d{1,2})(?!\d|[.,]\d)")

_TR_MONTHS: dict[str, int] = {
    "ocak": 1,
    "oca": 1,
    "subat": 2,
    "sub": 2,
    "mart": 3,
    "mar": 3,
    "nisan": 4,
    "nis": 4,
    "mayis": 5,
    "mayls": 5,
    "may": 5,
    "haziran": 6,
    "hazlran": 6,
    "haz": 6,
    "temmuz": 7,
    "tem": 7,
    "agustos": 8,
    "agu": 8,
    "eylul": 9,
    "eyl": 9,
    "ekim": 10,
    "eki": 10,
    "kasim": 11,
    "kaslm": 11,
    "kas": 11,
    "aralik": 12,
    "arallk": 12,
    "ara": 12,
}


@dataclass(frozen=True)
class ParsedAmount:
    """Result of strict Turkish Lira/kuruş amount parsing."""

    kurus: int | None
    ambiguous: bool
    reason: str | None
    raw: str


@dataclass
class ExtractedField:
    """Single extracted statement field with provenance and bounding box."""

    value: int | str | None
    raw_text: str | None
    label_text: str | None
    confidence: float
    ambiguous: bool = False
    ambiguity_reason: str | None = None
    source_image_index: int = 0
    bbox: tuple[float, float, float, float] | None = None


@dataclass
class ParsedCardStatement:
    """Structured extraction across one or more screenshots of a credit card."""

    bank_key: str | None
    bank_name: str | None
    bank_confidence: float
    fields: dict[str, ExtractedField] = field(default_factory=dict)
    conflicts: dict[str, list[ExtractedField]] = field(default_factory=dict)


def _strip_currency_tokens(raw: str) -> str:
    cleaned = raw.strip()
    cleaned = _CURRENCY_PREFIX_RE.sub("", cleaned).strip()
    cleaned = _CURRENCY_SUFFIX_RE.sub("", cleaned).strip()
    cleaned = _CURRENCY_PREFIX_RE.sub("", cleaned).strip()
    # Collapse spaces between sign and first digit, e.g. "- 14.250,75"
    cleaned = re.sub(r"^([+-])\s+", r"\1", cleaned)
    return cleaned


def parse_try_kurus(raw: str) -> ParsedAmount:
    """Parse strict Turkish monetary amounts into integer kuruş; flag ambiguous inputs."""
    if not raw or not _ANY_DIGIT_RE.search(raw):
        return ParsedAmount(kurus=None, ambiguous=False, reason=None, raw=raw)

    cleaned = _strip_currency_tokens(raw)
    if not cleaned or not _ANY_DIGIT_RE.search(cleaned):
        return ParsedAmount(kurus=None, ambiguous=False, reason=None, raw=raw)

    # Non-monetary prose that happens to contain digits (labels, card numbers, dates, etc.)
    if _NON_NUMERIC_ALPHA_RE.search(cleaned) or not _PURE_NUMERIC_CHAR_RE.fullmatch(cleaned):
        return ParsedAmount(kurus=None, ambiguous=False, reason=None, raw=raw)

    compact = cleaned.replace(" ", "")

    if _STRICT_TR_GROUPED_RE.fullmatch(compact) or _STRICT_TR_PLAIN_RE.fullmatch(compact):
        sign = -1 if compact.startswith("-") else 1
        unsigned = compact.lstrip("+-")
        whole_str, frac_str = unsigned.split(",", 1)
        whole = int(whole_str.replace(".", ""))
        frac = int(frac_str)
        return ParsedAmount(
            kurus=sign * (whole * 100 + frac),
            ambiguous=False,
            reason=None,
            raw=raw,
        )

    # Determine specific ambiguity cause instead of silent coercion
    if "," in compact and "." in compact:
        last_dot = compact.rfind(".")
        last_comma = compact.rfind(",")
        if last_dot > last_comma:
            reason = "Belirsiz para biçimi: ABD/İngilizce noktalı ondalık (14,250.75)"
        else:
            reason = "Belirsiz noktalama/basamak gruplaması"
    elif "." in compact and "," not in compact:
        reason = "Kuruş hanesi (virgül) olmayan noktalı tutar"
    elif "," in compact:
        reason = "Virgülden sonra tam 2 kuruş hanesi bekleniyor"
    else:
        reason = "Kuruş ayracı (,00) eksik tam sayı tutar"

    return ParsedAmount(kurus=None, ambiguous=True, reason=reason, raw=raw)


def _safe_iso_date(year: int, month: int, day: int) -> str | None:
    try:
        return date(year, month, day).isoformat()
    except ValueError:
        return None


def parse_tr_date(raw: str, ref_year: int | None = None) -> str | None:
    """Parse Turkish numeric or month-name dates into ISO `YYYY-MM-DD`."""
    if not raw or not raw.strip():
        return None

    iso_match = _ISO_DATE_RE.search(raw)
    if iso_match:
        y, m, d = map(int, iso_match.groups())
        return _safe_iso_date(y, m, d)

    num_match = _NUMERIC_DATE_RE.search(raw)
    if num_match:
        d, m, y = map(int, num_match.groups())
        return _safe_iso_date(y, m, d)

    norm = normalize_tr_text(raw)
    text_full = _TEXT_DATE_FULL_RE.search(norm)
    if text_full:
        day = int(text_full.group(1))
        month_token = text_full.group(2)
        year = int(text_full.group(3))
        month = _TR_MONTHS.get(month_token)
        if month is not None:
            return _safe_iso_date(year, month, day)

    text_no_year = _TEXT_DATE_NO_YEAR_RE.search(norm)
    if text_no_year:
        day = int(text_no_year.group(1))
        month_token = text_no_year.group(2)
        month = _TR_MONTHS.get(month_token)
        if month is not None:
            year = ref_year if ref_year is not None else datetime.now().year
            return _safe_iso_date(year, month, day)

    if ref_year is not None:
        short_num = _SHORT_NUMERIC_DATE_RE.search(raw.strip())
        if short_num:
            d, m = map(int, short_num.groups())
            return _safe_iso_date(ref_year, m, d)

    return None


@dataclass(frozen=True)
class _LabelRule:
    field_key: str
    raw_label: str
    norm_label: str
    spaceless_label: str


def _build_label_rules(bank_key: str | None) -> tuple[list[_LabelRule], tuple[str, ...]]:
    if bank_key and bank_key in BANK_PROFILES:
        profile = BANK_PROFILES[bank_key]
        label_map = profile.field_labels
        forbidden = profile.forbidden_neighbors
    else:
        merged: dict[str, list[str]] = {}
        forbidden_set: list[str] = []
        for prof in BANK_PROFILES.values():
            for fkey, labels in prof.field_labels.items():
                bucket = merged.setdefault(fkey, [])
                for lbl in labels:
                    if lbl not in bucket:
                        bucket.append(lbl)
            for f_tok in prof.forbidden_neighbors:
                if f_tok not in forbidden_set:
                    forbidden_set.append(f_tok)
        label_map = {k: tuple(v) for k, v in merged.items()}
        forbidden = tuple(forbidden_set)

    rules: list[_LabelRule] = []
    for fkey, labels in label_map.items():
        for lbl in labels:
            rules.append(
                _LabelRule(
                    field_key=fkey,
                    raw_label=lbl,
                    norm_label=normalize_tr_text(lbl),
                    spaceless_label=normalize_tr_spaceless(lbl),
                )
            )
    # Match longest/most specific labels first (e.g. "Kalan Ekstre Borcu" before "Ekstre Borcu")
    rules.sort(key=lambda r: (len(r.spaceless_label), len(r.norm_label)), reverse=True)
    return rules, forbidden


def _is_forbidden_block(text: str, forbidden_tokens: tuple[str, ...]) -> bool:
    norm = normalize_tr_text(text)
    spaceless = normalize_tr_spaceless(text)
    if not norm:
        return False

    for token in forbidden_tokens:
        tok_norm = normalize_tr_text(token)
        tok_spaceless = normalize_tr_spaceless(token)
        # Word-boundary check on normalized text to avoid false hits inside unrelated words
        if re.search(rf"(?<![a-z0-9]){re.escape(tok_norm)}(?![a-z0-9])", norm):
            return True
        if len(tok_spaceless) >= 6 and tok_spaceless in spaceless:
            return True
    return False


def _extract_inline_tail(block_text: str, rule: _LabelRule) -> str | None:
    """Return trailing value text if `block_text` starts with `rule`, else None."""
    norm_full = normalize_tr_text(block_text)
    spaceless_full = normalize_tr_spaceless(block_text)

    if norm_full.startswith(rule.norm_label):
        # Verify word boundary after label unless followed by colon/digit
        after_pos = len(rule.norm_label)
        if after_pos < len(norm_full) and norm_full[after_pos].isalpha():
            return None

        token_count = len(rule.norm_label.split())
        word_tok = r"[a-zA-ZçğıöşüÇĞİÖŞÜ]+"
        last_tok = r"[a-zA-ZçğıöşüÇĞİÖŞÜ]+(?:1(?=[\s:]|$))?"
        parts = [word_tok] * (token_count - 1) + [last_tok]
        pattern = r"^\s*" + r"[\s:\-]+".join(parts)
        m = re.match(pattern, block_text)
        if m:
            tail = block_text[m.end() :]
            return re.sub(r"^(?:[\s:]+|-\s+)+", "", tail).strip()

        raw_parts = block_text.strip().split(None, token_count)
        tail = raw_parts[token_count] if len(raw_parts) > token_count else ""
        return re.sub(r"^(?:[\s:]+|-\s+)+", "", tail).strip()

    if spaceless_full.startswith(rule.spaceless_label):
        # Space-dropped inline block like "KullanilabilirLimit35.749,25TL"
        # Extract the first date or numeric/currency tail from block_text
        date_match = re.search(r"(\d{1,2}[./-]\d{1,2}[./-]\d{2,4}|\d{1,2}\s*[a-zA-ZçğıöşüÇĞİÖŞÜ]{3,}\s*\d{4})", block_text)
        if date_match:
            return date_match.group(1)
        amt_match = re.search(r"([+-]?\d[\d.,]*\s*(?:₺|TL|TRY|tl|t)?)\s*$", block_text)
        if amt_match:
            return amt_match.group(1)
        return ""

    return None


def _match_label_rule(
    block_text: str,
    rules: list[_LabelRule],
) -> tuple[_LabelRule, str] | None:
    """Match a block against label rules, returning (rule, inline_tail_text)."""
    norm_full = normalize_tr_text(block_text)
    if not norm_full:
        return None

    for rule in rules:
        tail = _extract_inline_tail(block_text, rule)
        if tail is None:
            continue
        # Guard against long disclaimer sentences that happen to start similarly
        if not tail and len(norm_full) > len(rule.norm_label) + 20:
            continue
        return rule, tail
    return None


def _union_bbox(
    b1: tuple[float, float, float, float],
    b2: tuple[float, float, float, float],
) -> tuple[float, float, float, float]:
    x1 = min(b1[0], b2[0])
    y1 = min(b1[1], b2[1])
    x2 = max(b1[0] + b1[2], b2[0] + b2[2])
    y2 = max(b1[1] + b1[3], b2[1] + b2[3])
    return (
        round(max(0.0, x1), 6),
        round(max(0.0, y1), 6),
        round(min(1.0, x2 - x1), 6),
        round(min(1.0, y2 - y1), 6),
    )


def _same_horizontal_row(
    lbl_bbox: tuple[float, float, float, float],
    val_bbox: tuple[float, float, float, float],
) -> tuple[bool, float, float]:
    lx, ly, lw, lh = lbl_bbox
    vx, vy, vw, vh = val_bbox
    cy_lbl = ly + lh * 0.5
    cy_val = vy + vh * 0.5
    dy = abs(cy_val - cy_lbl)
    row_tol = max(0.035, 1.4 * lh)
    if dy > row_tol:
        return False, 0.0, dy
    if vx < lx - 0.02:
        return False, 0.0, dy
    horiz_gap = max(0.0, vx - (lx + lw))
    return True, horiz_gap, dy


def _directly_below(
    lbl_bbox: tuple[float, float, float, float],
    val_bbox: tuple[float, float, float, float],
) -> tuple[bool, float, float]:
    lx, ly, lw, lh = lbl_bbox
    vx, vy, vw, vh = val_bbox
    lbl_bottom = ly + lh
    v_gap = vy - lbl_bottom
    cy_lbl = ly + lh * 0.5
    cy_val = vy + vh * 0.5
    if not (-0.004 <= v_gap <= 0.07 and cy_val > cy_lbl):
        return False, 0.0, 0.0
    overlap_x = min(lx + lw, vx + vw) - max(lx, vx)
    cx_lbl = lx + lw * 0.5
    cx_val = vx + vw * 0.5
    if overlap_x < -0.06 and abs(cx_val - cx_lbl) > 0.22:
        return False, 0.0, 0.0
    return True, max(0.0, v_gap), abs(cx_val - cx_lbl)


def _has_intervening_label(
    lbl_idx: int,
    val_idx: int,
    label_indices: set[int],
    blocks: list[OcrTextBlock],
    *,
    horizontal: bool,
) -> bool:
    lb = blocks[lbl_idx].bbox
    vb = blocks[val_idx].bbox
    for other_idx in label_indices:
        if other_idx in (lbl_idx, val_idx):
            continue
        ob = blocks[other_idx].bbox
        if horizontal:
            cy_l = lb[1] + lb[3] * 0.5
            cy_o = ob[1] + ob[3] * 0.5
            if abs(cy_o - cy_l) <= max(0.035, 1.4 * lb[3]):
                if lb[0] < ob[0] < vb[0]:
                    return True
        else:
            lbl_bottom = lb[1] + lb[3]
            cy_l = lb[1] + lb[3] * 0.5
            cy_o = ob[1] + ob[3] * 0.5
            cy_v = vb[1] + vb[3] * 0.5
            if lbl_bottom - 0.004 <= ob[1] and cy_o < cy_v:
                overlap_x = min(lb[0] + lb[2], ob[0] + ob[2]) - max(lb[0], ob[0])
                if overlap_x > -0.04:
                    return True
            # Treat any legitimate label sharing the candidate's horizontal row as intervening
            if cy_o > cy_l and _same_horizontal_row(ob, vb)[0]:
                return True
    return False


def _is_numeric_or_date_block(text: str, ref_year: int | None = None) -> bool:
    if parse_tr_date(text, ref_year=ref_year) is not None:
        return True
    parsed_amt = parse_try_kurus(text)
    return parsed_amt.kurus is not None or parsed_amt.ambiguous


def _has_inline_numeric_or_date(text: str, ref_year: int | None = None) -> bool:
    if parse_tr_date(text, ref_year=ref_year) is not None:
        return True
    for token in re.findall(r"[+-]?\d[\d.,]*(?:\s*(?:₺|TL|TRY|tl|t))?", text):
        parsed = parse_try_kurus(token)
        if parsed.kurus is not None or parsed.ambiguous:
            return True
    return False


def _parse_value_for_field(
    field_key: str,
    raw_text: str,
    ref_year: int | None,
) -> tuple[bool, int | str | None, bool, str | None]:
    """Return (matched_candidate, value, ambiguous, reason) for a field type."""
    if field_key in ("statement_date", "due_date"):
        iso_date = parse_tr_date(raw_text, ref_year=ref_year)
        if iso_date is not None:
            return True, iso_date, False, None
        return False, None, False, None

    # Amount field: skip explicit full date tokens so dates are never misread as ambiguous amounts
    if parse_tr_date(raw_text, ref_year=None) is not None and "tl" not in raw_text.lower() and "₺" not in raw_text:
        return False, None, False, None

    parsed_amt = parse_try_kurus(raw_text)
    if parsed_amt.kurus is not None:
        return True, parsed_amt.kurus, False, None
    if parsed_amt.ambiguous:
        return True, None, True, parsed_amt.reason
    return False, None, False, None


def _find_forbidden_owned_indices(
    image_blocks: list[OcrTextBlock],
    forbidden_block_indices: set[int],
    label_indices: set[int],
    ref_year: int | None = None,
) -> set[int]:
    """Identify value blocks belonging to forbidden neighbor labels (e.g. Vadesiz balance)."""
    owned = set(forbidden_block_indices)
    for f_idx in forbidden_block_indices:
        if _has_inline_numeric_or_date(image_blocks[f_idx].text, ref_year=ref_year):
            continue
        fb = image_blocks[f_idx].bbox
        best_idx: int | None = None
        best_rank: tuple[int, float, float] | None = None
        for v_idx, v_block in enumerate(image_blocks):
            if v_idx in forbidden_block_indices or v_idx in label_indices:
                continue
            if not _is_numeric_or_date_block(v_block.text, ref_year=ref_year):
                continue
            ok_row, gap, dy = _same_horizontal_row(fb, v_block.bbox)
            if ok_row and not _has_intervening_label(
                f_idx, v_idx, label_indices | forbidden_block_indices, image_blocks, horizontal=True
            ):
                rank = (0, gap, dy)
                if best_rank is None or rank < best_rank:
                    best_rank = rank
                    best_idx = v_idx
                continue
            ok_below, v_gap, dx = _directly_below(fb, v_block.bbox)
            if ok_below and not _has_intervening_label(
                f_idx, v_idx, label_indices | forbidden_block_indices, image_blocks, horizontal=False
            ):
                rank = (1, v_gap, dx)
                if best_rank is None or rank < best_rank:
                    best_rank = rank
                    best_idx = v_idx
        if best_idx is not None:
            owned.add(best_idx)
    return owned


def _extract_image_fields(
    image_blocks: list[OcrTextBlock],
    image_index: int,
    rules: list[_LabelRule],
    forbidden_tokens: tuple[str, ...],
    ref_year: int | None,
) -> dict[str, ExtractedField]:
    forbidden_indices = {
        idx
        for idx, blk in enumerate(image_blocks)
        if _is_forbidden_block(blk.text, forbidden_tokens)
    }

    matched_labels: dict[int, tuple[_LabelRule, str]] = {}
    for idx, blk in enumerate(image_blocks):
        if idx in forbidden_indices:
            continue
        hit = _match_label_rule(blk.text, rules)
        if hit is not None:
            matched_labels[idx] = hit

    all_label_indices = set(matched_labels.keys())
    blocked_indices = _find_forbidden_owned_indices(
        image_blocks, forbidden_indices, all_label_indices, ref_year=ref_year
    )

    extracted: dict[str, ExtractedField] = {}
    used_value_indices: set[int] = set()

    # First pass: inline values inside the same OCR block
    pending_labels: list[tuple[int, _LabelRule]] = []
    for idx, (rule, inline_tail) in matched_labels.items():
        lbl_blk = image_blocks[idx]
        if inline_tail:
            ok, val, amb, reason = _parse_value_for_field(
                rule.field_key, inline_tail, ref_year
            )
            if ok:
                candidate = ExtractedField(
                    value=val,
                    raw_text=inline_tail.strip(),
                    label_text=lbl_blk.text.strip(),
                    confidence=round(lbl_blk.confidence, 4),
                    ambiguous=amb,
                    ambiguity_reason=reason,
                    source_image_index=image_index,
                    bbox=lbl_blk.bbox,
                )
                if rule.field_key not in extracted:
                    extracted[rule.field_key] = candidate
                used_value_indices.add(idx)
                continue
        pending_labels.append((idx, rule))

    # Second pass: spatial neighbor search (same horizontal row, then directly below)
    for idx, rule in pending_labels:
        if rule.field_key in extracted:
            continue
        lbl_blk = image_blocks[idx]
        best_candidate: tuple[tuple[int, float, float], int, ExtractedField] | None = None

        for v_idx, v_blk in enumerate(image_blocks):
            if (
                v_idx == idx
                or v_idx in blocked_indices
                or v_idx in all_label_indices
                or v_idx in used_value_indices
            ):
                continue

            ok, val, amb, reason = _parse_value_for_field(
                rule.field_key, v_blk.text, ref_year
            )
            if not ok:
                continue

            ok_row, horiz_gap, dy = _same_horizontal_row(lbl_blk.bbox, v_blk.bbox)
            if ok_row and not _has_intervening_label(
                idx,
                v_idx,
                all_label_indices | forbidden_indices,
                image_blocks,
                horizontal=True,
            ):
                rank = (0, horiz_gap, dy)
            else:
                ok_below, v_gap, dx = _directly_below(lbl_blk.bbox, v_blk.bbox)
                if not ok_below or _has_intervening_label(
                    idx,
                    v_idx,
                    all_label_indices | forbidden_indices,
                    image_blocks,
                    horizontal=False,
                ):
                    continue
                rank = (1, v_gap, dx)

            field_obj = ExtractedField(
                value=val,
                raw_text=v_blk.text.strip(),
                label_text=lbl_blk.text.strip(),
                confidence=round(min(lbl_blk.confidence, v_blk.confidence), 4),
                ambiguous=amb,
                ambiguity_reason=reason,
                source_image_index=image_index,
                bbox=_union_bbox(lbl_blk.bbox, v_blk.bbox),
            )
            if best_candidate is None or rank < best_candidate[0]:
                best_candidate = (rank, v_idx, field_obj)

        if best_candidate is not None:
            _, chosen_v_idx, chosen_field = best_candidate
            extracted[rule.field_key] = chosen_field
            used_value_indices.add(chosen_v_idx)

    return extracted


def parse_bank_blocks(
    blocks: list[OcrTextBlock],
    hint_bank: str | None = None,
    ref_year: int | None = None,
) -> ParsedCardStatement:
    """Detect bank profile and spatially parse fields across 1+ screenshots."""
    bank_key, bank_confidence = detect_bank_key(blocks, hint_bank=hint_bank)
    bank_name = BANK_PROFILES[bank_key].display_name if bank_key in BANK_PROFILES else None
    rules, forbidden_tokens = _build_label_rules(bank_key)

    by_image: dict[int, list[OcrTextBlock]] = {}
    for blk in blocks:
        by_image.setdefault(blk.source_image_index, []).append(blk)

    merged_fields: dict[str, ExtractedField] = {}
    conflicts: dict[str, list[ExtractedField]] = {}

    for image_idx in sorted(by_image.keys()):
        per_image = _extract_image_fields(
            by_image[image_idx],
            image_idx,
            rules,
            forbidden_tokens,
            ref_year,
        )
        for fkey, cand in per_image.items():
            existing = merged_fields.get(fkey)
            if existing is None:
                merged_fields[fkey] = cand
                continue

            if existing.value == cand.value and not existing.ambiguous and not cand.ambiguous:
                if cand.confidence > existing.confidence:
                    merged_fields[fkey] = cand
                continue

            # Preserve multi-screenshot disagreement for validator
            bucket = conflicts.setdefault(fkey, [existing])
            bucket.append(cand)
            merged_fields[fkey] = ExtractedField(
                value=existing.value,
                raw_text=existing.raw_text,
                label_text=existing.label_text,
                confidence=min(existing.confidence, cand.confidence),
                ambiguous=True,
                ambiguity_reason=(
                    f"Çoklu ekran görüntüsü çakışması ({fkey}): "
                    f"görsel#{existing.source_image_index}={existing.value} vs "
                    f"görsel#{cand.source_image_index}={cand.value}"
                ),
                source_image_index=existing.source_image_index,
                bbox=existing.bbox,
            )

    return ParsedCardStatement(
        bank_key=bank_key,
        bank_name=bank_name,
        bank_confidence=bank_confidence,
        fields=merged_fields,
        conflicts=conflicts,
    )
