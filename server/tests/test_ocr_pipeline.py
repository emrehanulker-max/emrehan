from __future__ import annotations

import base64
import contextlib
import io
import json
from pathlib import Path

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient
from PIL import Image, ImageDraw, ImageFont

from app.config import load_settings
from app.database import DEFAULT_FINANCE_RULES, Database
from app.ocr import (
    BANK_PROFILES,
    OcrTextBlock,
    RapidOcrEngine,
    create_ocr_router,
    crop_field_proofs,
    detect_bank_key,
    parse_bank_blocks,
    parse_tr_date,
    parse_try_kurus,
    preprocess_screenshot,
    validate_extraction,
)


def _load_legible_font(size: int = 32) -> ImageFont.FreeTypeFont | ImageFont.ImageFont:
    candidates = [
        Path("C:/Windows/Fonts/arial.ttf"),
        Path("C:/Windows/Fonts/segoeui.ttf"),
        Path("/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf"),
        Path("/usr/share/fonts/truetype/liberation/LiberationSans-Regular.ttf"),
    ]
    for font_path in candidates:
        if font_path.is_file():
            return ImageFont.truetype(str(font_path), size=size)
    return ImageFont.load_default(size=size)


def _render_synthetic_bank_screenshot(
    *,
    header: str,
    rows: list[tuple[str, str]],
    bg_rgb: tuple[int, int, int],
    fg_rgb: tuple[int, int, int],
    header_bg_rgb: tuple[int, int, int] | None = None,
    width: int = 1080,
    height: int = 1440,
) -> bytes:
    img = Image.new("RGB", (width, height), bg_rgb)
    draw = ImageDraw.Draw(img)
    title_font = _load_legible_font(38)
    row_font = _load_legible_font(30)

    if header_bg_rgb is not None:
        draw.rectangle([0, 0, width, 150], fill=header_bg_rgb)
    draw.text((56, 52), header, fill=fg_rgb, font=title_font)

    start_y = 200
    row_step = 104
    for idx, (label, value) in enumerate(rows):
        y = start_y + idx * row_step
        draw.text((56, y), label, fill=fg_rgb, font=row_font)
        if value:
            bbox = draw.textbbox((0, 0), value, font=row_font)
            text_w = bbox[2] - bbox[0]
            draw.text((width - 56 - text_w, y), value, fill=fg_rgb, font=row_font)

    buf = io.BytesIO()
    img.save(buf, format="PNG")
    return buf.getvalue()


def _assert_valid_png_data_uri(uri: str | None) -> tuple[int, int]:
    assert isinstance(uri, str)
    prefix = "data:image/png;base64,"
    assert uri.startswith(prefix)
    raw = base64.b64decode(uri[len(prefix) :])
    with Image.open(io.BytesIO(raw)) as cropped:
        assert cropped.format == "PNG"
        assert cropped.width > 20
        assert cropped.height > 10
        return cropped.size


def test_parse_try_kurus_strict_and_ambiguous() -> None:
    p1 = parse_try_kurus("14.250,75 TL")
    assert p1.kurus == 1425075
    assert p1.ambiguous is False

    p2 = parse_try_kurus("0,00 ₺")
    assert p2.kurus == 0
    assert p2.ambiguous is False

    p3 = parse_try_kurus("250,00 TL")
    assert p3.kurus == 25000
    assert p3.ambiguous is False

    p4 = parse_try_kurus("1250,50")
    assert p4.kurus == 125050
    assert p4.ambiguous is False

    p5 = parse_try_kurus("-14.250,75 TL")
    assert p5.kurus == -1425075
    assert p5.ambiguous is False

    # Turkish dates
    assert parse_tr_date("15 Aralık 2026") == "2026-12-15"
    assert parse_tr_date("05 Ocak 2027") == "2027-01-05"
    assert parse_tr_date("11 Kas 2026") == "2026-11-11"
    assert parse_tr_date("05.12.2026") == "2026-12-05"
    assert parse_tr_date("15/12/2026") == "2026-12-15"
    assert parse_tr_date("05-12-2026") == "2026-12-05"
    assert parse_tr_date("31.02.2026") is None


def test_ambiguous_currency_flagged_for_review() -> None:
    us_fmt = parse_try_kurus("14,250.75")
    assert us_fmt.kurus is None
    assert us_fmt.ambiguous is True

    no_decimal = parse_try_kurus("14.250")
    assert no_decimal.kurus is None
    assert no_decimal.ambiguous is True

    no_decimal_tl = parse_try_kurus("14.250 TL")
    assert no_decimal_tl.kurus is None
    assert no_decimal_tl.ambiguous is True

    # Parser + Validator integration must flag ambiguous amounts as needs_review
    blocks = [
        OcrTextBlock("Garanti BBVA Mobil", (0.05, 0.04, 0.45, 0.04), 0.99),
        OcrTextBlock("Ekstre Borcu", (0.05, 0.20, 0.30, 0.03), 0.98),
        OcrTextBlock("14.250", (0.70, 0.20, 0.20, 0.03), 0.97),
        OcrTextBlock("Asgari Ödeme Tutarı", (0.05, 0.28, 0.35, 0.03), 0.98),
        OcrTextBlock("5.700,00 TL", (0.70, 0.28, 0.22, 0.03), 0.98),
    ]
    parsed = parse_bank_blocks(blocks)
    assert parsed.fields["statement_debt_kurus"].ambiguous is True
    assert parsed.fields["statement_debt_kurus"].value is None
    report = validate_extraction(parsed, None, 8000000, DEFAULT_FINANCE_RULES)
    assert report.fields["statement_debt_kurus"].status == "needs_review"
    assert report.zero_error_ready is False


def test_ziraat_bankkart_ignores_vadesiz_and_bankkart_lira() -> None:
    blocks = [
        OcrTextBlock("Ziraat Mobil", (0.05, 0.04, 0.35, 0.04), 0.99),
        OcrTextBlock("Vadesiz Hesap Bakiyesi", (0.05, 0.14, 0.42, 0.03), 0.98),
        OcrTextBlock("48.200,00 TL", (0.65, 0.14, 0.28, 0.03), 0.99),
        OcrTextBlock("Bankkart Lira", (0.05, 0.21, 0.30, 0.03), 0.98),
        OcrTextBlock("320,50 TL", (0.70, 0.21, 0.23, 0.03), 0.98),
        OcrTextBlock("Dönem Borcu", (0.05, 0.30, 0.30, 0.03), 0.99),
        OcrTextBlock("12.450,75 TL", (0.65, 0.30, 0.28, 0.03), 0.99),
        OcrTextBlock("Asgari Ödeme Tutarı", (0.05, 0.38, 0.38, 0.03), 0.99),
        OcrTextBlock("4.980,30 TL", (0.68, 0.38, 0.25, 0.03), 0.99),
        OcrTextBlock("Hesap Kesim Tarihi", (0.05, 0.46, 0.35, 0.03), 0.98),
        OcrTextBlock("05.12.2026", (0.72, 0.46, 0.21, 0.03), 0.98),
        OcrTextBlock("Son Ödeme Tarihi", (0.05, 0.54, 0.33, 0.03), 0.98),
        OcrTextBlock("15.12.2026", (0.72, 0.54, 0.21, 0.03), 0.98),
        OcrTextBlock("Kart Limiti", (0.05, 0.62, 0.26, 0.03), 0.98),
        OcrTextBlock("80.000,00 TL", (0.65, 0.62, 0.28, 0.03), 0.99),
    ]

    detected_key, conf = detect_bank_key(blocks)
    assert detected_key == "ziraat"
    assert conf >= 0.8

    parsed = parse_bank_blocks(blocks)
    assert parsed.bank_key == "ziraat"
    assert parsed.fields["statement_debt_kurus"].value == 1245075
    assert parsed.fields["min_payment_kurus"].value == 498030
    assert parsed.fields["total_limit_kurus"].value == 8000000
    assert parsed.fields["statement_date"].value == "2026-12-05"
    assert parsed.fields["due_date"].value == "2026-12-15"

    extracted_values = {f.value for f in parsed.fields.values()}
    assert 4820000 not in extracted_values
    assert 32050 not in extracted_values

    report = validate_extraction(parsed, None, None, DEFAULT_FINANCE_RULES)
    assert report.zero_error_ready is True
    assert report.fields["statement_debt_kurus"].status == "verified"
    assert report.fields["min_payment_kurus"].status == "verified"


def test_all_four_banks_profiles_and_dark_theme_ocr() -> None:
    assert set(BANK_PROFILES.keys()) == {"denizbank", "ziraat", "isbank", "garanti"}

    engine = RapidOcrEngine()

    scenarios = [
        {
            "bank_key": "garanti",
            "expect_dark": True,
            "header": "Garanti BBVA BonusFlaş",
            "bg_rgb": (8, 10, 14),
            "fg_rgb": (244, 246, 250),
            "header_bg_rgb": (0, 110, 74),
            "rows": [
                ("Bonus Bakiye", "950,25 TL"),
                ("Ekstre Borcu", "18.500,00 TL"),
                ("Kalan Ekstre Borcu", "18.500,00 TL"),
                ("Asgari Ödeme Tutarı", "7.400,00 TL"),
                ("Dönem İçi Harcama", "1.240,50 TL"),
                ("Hesap Kesim Tarihi", "05 Aralık 2026"),
                ("Son Ödeme Tarihi", "15 Aralık 2026"),
                ("Kullanılabilir Limit", "60.259,50 TL"),
                ("Kart Limiti", "80.000,00 TL"),
            ],
            "expected": {
                "statement_debt_kurus": 1850000,
                "remaining_statement_debt_kurus": 1850000,
                "min_payment_kurus": 740000,
                "unbilled_spending_kurus": 124050,
                "available_limit_kurus": 6025950,
                "total_limit_kurus": 8000000,
                "statement_date": "2026-12-05",
                "due_date": "2026-12-15",
            },
            "forbidden_values": {95025},
        },
        {
            "bank_key": "isbank",
            "expect_dark": False,
            "header": "İşCep Maximum Mobil",
            "bg_rgb": (246, 248, 252),
            "fg_rgb": (18, 24, 38),
            "header_bg_rgb": None,
            "rows": [
                ("MaxiPuan", "1.420,00 TL"),
                ("Bekleyen Provizyon", "680,00 TL"),
                ("Dönem Borcu", "10.000,00 TL"),
                ("Asgari Ödeme Tutarı", "2.000,00 TL"),
                ("Güncel Borç", "450,00 TL"),
                ("Hesap Kesim Tarihi", "03.12.2026"),
                ("Son Ödeme Tarihi", "13.12.2026"),
                ("Kullanılabilir Limit", "29.550,00 TL"),
                ("Kart Limiti", "40.000,00 TL"),
            ],
            "expected": {
                "statement_debt_kurus": 1000000,
                "min_payment_kurus": 200000,
                "unbilled_spending_kurus": 45000,
                "available_limit_kurus": 2955000,
                "total_limit_kurus": 4000000,
                "statement_date": "2026-12-03",
                "due_date": "2026-12-13",
            },
            "forbidden_values": {142000, 68000},
        },
        {
            "bank_key": "denizbank",
            "expect_dark": True,
            "header": "MobilDeniz DenizBank",
            "bg_rgb": (10, 26, 68),
            "fg_rgb": (242, 246, 255),
            "header_bg_rgb": (16, 40, 96),
            "rows": [
                ("DenizBonus Puan", "540,00 TL"),
                ("Ekstre Borcu", "15.000,00 TL"),
                ("Kalan Ekstre Borcu", "10.000,00 TL"),
                ("Asgari Ödeme Tutarı", "6.000,00 TL"),
                ("Kalan Asgari Borç", "1.000,00 TL"),
                ("Güncel Borç", "2.100,00 TL"),
                ("Hesap Kesim Tarihi", "01.12.2026"),
                ("Son Ödeme Tarihi", "11.12.2026"),
                ("Kullanılabilir Limit", "47.900,00 TL"),
                ("Toplam Limit", "60.000,00 TL"),
            ],
            "expected": {
                "statement_debt_kurus": 1500000,
                "remaining_statement_debt_kurus": 1000000,
                "min_payment_kurus": 600000,
                "remaining_min_payment_kurus": 100000,
                "unbilled_spending_kurus": 210000,
                "available_limit_kurus": 4790000,
                "total_limit_kurus": 6000000,
                "statement_date": "2026-12-01",
                "due_date": "2026-12-11",
            },
            "forbidden_values": {54000},
        },
        {
            "bank_key": "ziraat",
            "expect_dark": False,
            "header": "Ziraat Mobil Bankkart",
            "bg_rgb": (250, 250, 250),
            "fg_rgb": (22, 22, 24),
            "header_bg_rgb": None,
            "rows": [
                ("Vadesiz Hesap Bakiyesi", "48.200,00 TL"),
                ("Bankkart Lira", "320,50 TL"),
                ("Dönem Borcu", "12.450,75 TL"),
                ("Asgari Ödeme Tutarı", "4.980,30 TL"),
                ("Güncel Dönem İçi Harcamalar", "750,00 TL"),
                ("Hesap Kesim Tarihi", "05.12.2026"),
                ("Son Ödeme Tarihi", "15.12.2026"),
                ("Kullanılabilir Limit", "66.799,25 TL"),
                ("Kart Limiti", "80.000,00 TL"),
            ],
            "expected": {
                "statement_debt_kurus": 1245075,
                "min_payment_kurus": 498030,
                "unbilled_spending_kurus": 75000,
                "available_limit_kurus": 6679925,
                "total_limit_kurus": 8000000,
                "statement_date": "2026-12-05",
                "due_date": "2026-12-15",
            },
            "forbidden_values": {4820000, 32050},
        },
    ]

    for case in scenarios:
        img_bytes = _render_synthetic_bank_screenshot(
            header=case["header"],
            rows=case["rows"],
            bg_rgb=case["bg_rgb"],
            fg_rgb=case["fg_rgb"],
            header_bg_rgb=case["header_bg_rgb"],
        )

        prep = preprocess_screenshot(img_bytes)
        assert prep.is_dark_theme is case["expect_dark"], case["bank_key"]
        assert prep.ocr_ready.shape[1] == 2160  # 2x upscale from 1080px width

        blocks, is_dark = engine.recognize(img_bytes, source_image_index=0)
        assert is_dark is case["expect_dark"]
        assert len(blocks) >= 10

        parsed = parse_bank_blocks(blocks)
        assert parsed.bank_key == case["bank_key"]

        for field_key, expected_val in case["expected"].items():
            assert field_key in parsed.fields, f"{case['bank_key']} missing {field_key}"
            assert parsed.fields[field_key].value == expected_val, (
                f"{case['bank_key']} {field_key}: got {parsed.fields[field_key].value}, expected {expected_val}"
            )

        all_vals = {f.value for f in parsed.fields.values()}
        assert all_vals.isdisjoint(case["forbidden_values"])

        report = validate_extraction(parsed, None, None, DEFAULT_FINANCE_RULES)
        assert report.zero_error_ready is True, f"{case['bank_key']} warnings: {report.warnings}"

        field_bboxes = {
            k: (f.source_image_index, f.bbox)
            for k, f in parsed.fields.items()
            if f.bbox is not None
        }
        crops = crop_field_proofs([img_bytes], field_bboxes)
        assert set(crops.keys()) == set(case["expected"].keys())
        for uri in crops.values():
            _assert_valid_png_data_uri(uri)


def test_dual_engine_one_kurus_diff_triggers_needs_review() -> None:
    primary_blocks = [
        OcrTextBlock("Garanti BBVA Mobil", (0.05, 0.04, 0.45, 0.04), 0.99),
        OcrTextBlock("Ekstre Borcu", (0.05, 0.20, 0.30, 0.03), 0.99),
        OcrTextBlock("12.450,75 TL", (0.65, 0.20, 0.28, 0.03), 0.99),
        OcrTextBlock("Asgari Ödeme Tutarı", (0.05, 0.28, 0.38, 0.03), 0.99),
        OcrTextBlock("4.980,30 TL", (0.68, 0.28, 0.25, 0.03), 0.99),
        OcrTextBlock("Kart Limiti", (0.05, 0.36, 0.26, 0.03), 0.99),
        OcrTextBlock("80.000,00 TL", (0.65, 0.36, 0.28, 0.03), 0.99),
    ]
    secondary_blocks = [
        OcrTextBlock("Garanti BBVA Mobil", (0.05, 0.04, 0.45, 0.04), 0.99),
        OcrTextBlock("Ekstre Borcu", (0.05, 0.20, 0.30, 0.03), 0.99),
        OcrTextBlock("12.450,75 TL", (0.65, 0.20, 0.28, 0.03), 0.99),
        OcrTextBlock("Asgari Ödeme Tutarı", (0.05, 0.28, 0.38, 0.03), 0.99),
        OcrTextBlock("4.980,31 TL", (0.68, 0.28, 0.25, 0.03), 0.98),
        OcrTextBlock("Kart Limiti", (0.05, 0.36, 0.26, 0.03), 0.99),
        OcrTextBlock("80.000,00 TL", (0.65, 0.36, 0.28, 0.03), 0.99),
    ]

    primary = parse_bank_blocks(primary_blocks)
    secondary = parse_bank_blocks(secondary_blocks)

    report = validate_extraction(primary, secondary, None, DEFAULT_FINANCE_RULES)
    assert report.fields["min_payment_kurus"].status == "needs_review"
    assert report.fields["statement_debt_kurus"].status == "verified"
    assert report.zero_error_ready is False
    joined_reasons = " ".join(report.fields["min_payment_kurus"].reasons)
    assert "498030" in joined_reasons
    assert "498031" in joined_reasons


def test_multi_screenshot_fusion_merges_limit_and_statement(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    for key in (
        "KARTPILOT_DATA_DIR",
        "KARTPILOT_HOST",
        "KARTPILOT_PORT",
        "KARTPILOT_APP_TOKEN",
        "KARTPILOT_PUBLISH_SECRET",
        "KARTPILOT_PIN_HASH",
    ):
        monkeypatch.delenv(key, raising=False)

    settings = load_settings(data_dir=tmp_path)
    db = Database(settings.db_path)
    db.init_schema()

    now = "2026-12-11T17:30:00+00:00"
    with contextlib.closing(db.connect()) as conn, conn:
        conn.execute(
            """
            INSERT INTO cards (
                id, bank_key, bank_name, card_alias, statement_day, total_limit_kurus, created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
            """,
            ("card-garanti-1", "garanti", "Garanti BBVA", "Bonus Gold", 1, 10000000, now, now),
        )
        conn.execute(
            """
            INSERT INTO statements (
                id, card_id, period_key, statement_date, due_date,
                statement_debt_kurus, min_payment_kurus, paid_amount_kurus, status, created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            """,
            ("stmt-dec-2026", "card-garanti-1", "2026-12", "2026-12-01", "2026-12-11", 2500000, 1000000, 500000, "partial", now, now),
        )

    app = FastAPI()
    app.include_router(create_ocr_router(db, settings))

    summary_bytes = _render_synthetic_bank_screenshot(
        header="Garanti BBVA Kart Özeti",
        rows=[
            ("Toplam Limit", "100.000,00 TL"),
            ("Kullanılabilir Limit", "62.500,00 TL"),
            ("Bonus Bakiye", "410,00 TL"),
        ],
        bg_rgb=(12, 14, 18),
        fg_rgb=(245, 247, 250),
    )
    statement_bytes = _render_synthetic_bank_screenshot(
        header="Garanti BBVA Ekstre Detayı",
        rows=[
            ("Ekstre Borcu", "25.000,00 TL"),
            ("Asgari Ödeme Tutarı", "10.000,00 TL"),
            ("Hesap Kesim Tarihi", "01.12.2026"),
            ("Son Ödeme Tarihi", "11.12.2026"),
        ],
        bg_rgb=(12, 14, 18),
        fg_rgb=(245, 247, 250),
    )

    with TestClient(app) as client:
        unauth = client.post(
            "/api/v1/ocr/analyze",
            files=[("images", ("summary.png", summary_bytes, "image/png"))],
        )
        assert unauth.status_code == 401

        resp = client.post(
            "/api/v1/ocr/analyze",
            headers={"X-Auth-Token": settings.app_token},
            data={"card_id": "card-garanti-1"},
            files=[
                ("images", ("summary.png", summary_bytes, "image/png")),
                ("images", ("statement.png", statement_bytes, "image/png")),
            ],
        )
        assert resp.status_code == 200
        body = resp.json()

        assert body["bank_key"] == "garanti"
        assert body["bank_name"] == "Garanti BBVA"
        assert body["engines_used"] == ["rapidocr"]
        assert body["dark_theme_detected"] is True

        fields = body["fields"]
        assert fields["total_limit_kurus"]["value"] == 10000000
        assert fields["total_limit_kurus"]["source_image_index"] == 0
        assert fields["available_limit_kurus"]["value"] == 6250000
        assert fields["available_limit_kurus"]["source_image_index"] == 0

        assert fields["statement_debt_kurus"]["value"] == 2500000
        assert fields["statement_debt_kurus"]["source_image_index"] == 1
        assert fields["min_payment_kurus"]["value"] == 1000000
        assert fields["min_payment_kurus"]["source_image_index"] == 1
        assert fields["statement_date"]["value"] == "2026-12-01"
        assert fields["due_date"]["value"] == "2026-12-11"

        for key in (
            "total_limit_kurus",
            "available_limit_kurus",
            "statement_debt_kurus",
            "min_payment_kurus",
            "statement_date",
            "due_date",
        ):
            assert fields[key]["status"] == "verified"
            _assert_valid_png_data_uri(fields[key]["crop_data_uri"])

        assert body["validation_summary"]["zero_error_ready"] is True
        assert body["reconciliation_hint"] is not None
        assert body["reconciliation_hint"]["statement_id"] == "stmt-dec-2026"
        assert body["reconciliation_hint"]["paid_amount_kurus"] == 500000

        # Dual-engine JSON payload (Apple Vision blocks) cross-verification test
        vision_blocks = [
            {
                "text": "Garanti BBVA",
                "bbox": [0.05, 0.04, 0.4, 0.04],
                "confidence": 0.99,
                "source_image_index": 0,
            },
            {
                "text": "Toplam Limit",
                "bbox": [0.05, 0.14, 0.3, 0.03],
                "confidence": 0.99,
                "source_image_index": 0,
            },
            {
                "text": "100.000,00 TL",
                "bbox": [0.65, 0.14, 0.3, 0.03],
                "confidence": 0.99,
                "source_image_index": 0,
            },
            {
                "text": "Kullanılabilir Limit",
                "bbox": [0.05, 0.21, 0.3, 0.03],
                "confidence": 0.99,
                "source_image_index": 0,
            },
            {
                "text": "62.500,00 TL",
                "bbox": [0.65, 0.21, 0.3, 0.03],
                "confidence": 0.99,
                "source_image_index": 0,
            },
            {
                "text": "Ekstre Borcu",
                "bbox": [0.05, 0.14, 0.3, 0.03],
                "confidence": 0.99,
                "source_image_index": 1,
            },
            {
                "text": "25.000,00 TL",
                "bbox": [0.65, 0.14, 0.3, 0.03],
                "confidence": 0.99,
                "source_image_index": 1,
            },
            {
                "text": "Asgari Ödeme Tutarı",
                "bbox": [0.05, 0.21, 0.3, 0.03],
                "confidence": 0.99,
                "source_image_index": 1,
            },
            {
                "text": "10.000,00 TL",
                "bbox": [0.65, 0.21, 0.3, 0.03],
                "confidence": 0.99,
                "source_image_index": 1,
            },
            {
                "text": "Hesap Kesim Tarihi",
                "bbox": [0.05, 0.28, 0.3, 0.03],
                "confidence": 0.99,
                "source_image_index": 1,
            },
            {
                "text": "01.12.2026",
                "bbox": [0.7, 0.28, 0.25, 0.03],
                "confidence": 0.99,
                "source_image_index": 1,
            },
            {
                "text": "Son Ödeme Tarihi",
                "bbox": [0.05, 0.35, 0.3, 0.03],
                "confidence": 0.99,
                "source_image_index": 1,
            },
            {
                "text": "11.12.2026",
                "bbox": [0.7, 0.35, 0.25, 0.03],
                "confidence": 0.99,
                "source_image_index": 1,
            },
        ]
        dual_resp = client.post(
            "/api/v1/ocr/analyze",
            headers={"X-Auth-Token": settings.app_token},
            data={
                "card_id": "card-garanti-1",
                "ios_vision_blocks_json": json.dumps(vision_blocks),
            },
            files=[
                ("images", ("summary.png", summary_bytes, "image/png")),
                ("images", ("statement.png", statement_bytes, "image/png")),
            ],
        )
        assert dual_resp.status_code == 200
        dual_body = dual_resp.json()
        assert dual_body["engines_used"] == ["rapidocr", "apple_vision"]
        assert dual_body["validation_summary"]["zero_error_ready"] is True

        # Ensure zero raw image files were persisted anywhere in data_dir
    persisted_images = [
        p
        for p in settings.data_dir.rglob("*")
        if p.is_file() and p.suffix.lower() in {".png", ".jpg", ".jpeg", ".webp", ".bmp"}
    ]
    assert persisted_images == []


def test_inline_vertical_layouts_and_validation_invariants(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    # 1. Inline values including PP-OCR space-dropped/colon-tight/negative/t-symbol variants
    inline_blocks = [
        OcrTextBlock("Ziraat Mobil", (0.05, 0.04, 0.35, 0.04), 0.99),
        OcrTextBlock("Donem Borcu: 14.250,75 TL", (0.05, 0.16, 0.65, 0.03), 0.98),
        OcrTextBlock("Asgari Odeme Tutarl: 5.700,30 t", (0.05, 0.23, 0.65, 0.03), 0.97),
        OcrTextBlock("Donem igi Harcama:890,10 TL", (0.05, 0.30, 0.65, 0.03), 0.96),
        OcrTextBlock("KullanilabilirLimit35.749,25TL", (0.05, 0.37, 0.65, 0.03), 0.97),
        OcrTextBlock("Hesap Kesim Tarihi05 Aralik 2026", (0.05, 0.44, 0.65, 0.03), 0.98),
        OcrTextBlock("Son Odeme Tarihi", (0.05, 0.51, 0.30, 0.03), 0.98),
        # Directly below label (stacked card layout)
        OcrTextBlock("15 Aralik 2026", (0.05, 0.56, 0.28, 0.03), 0.98),
        OcrTextBlock("Kart Limiti", (0.55, 0.51, 0.24, 0.03), 0.98),
        OcrTextBlock("80.000,00 TL", (0.55, 0.56, 0.28, 0.03), 0.98),
    ]
    parsed_inline = parse_bank_blocks(inline_blocks)
    assert parsed_inline.bank_key == "ziraat"
    assert parsed_inline.fields["statement_debt_kurus"].value == 1425075
    assert parsed_inline.fields["min_payment_kurus"].value == 570030
    assert parsed_inline.fields["unbilled_spending_kurus"].value == 89010
    assert parsed_inline.fields["available_limit_kurus"].value == 3574925
    assert parsed_inline.fields["total_limit_kurus"].value == 8000000
    assert parsed_inline.fields["statement_date"].value == "2026-12-05"
    assert parsed_inline.fields["due_date"].value == "2026-12-15"
    inline_report = validate_extraction(parsed_inline, None, None, DEFAULT_FINANCE_RULES)
    assert inline_report.zero_error_ready is True

    # Negative adjustment amount inline
    neg_parsed = parse_try_kurus(" -14.250,75 TL")
    assert neg_parsed.kurus == -1425075
    neg_inline = parse_bank_blocks(
        [
            OcrTextBlock("Garanti BBVA", (0.05, 0.04, 0.35, 0.04), 0.99),
            OcrTextBlock("Guncel Borc: -120,50 TL", (0.05, 0.16, 0.65, 0.03), 0.98),
        ]
    )
    assert neg_inline.fields["unbilled_spending_kurus"].value == -12050

    # 2. BDDK, date-window, limit-bound, and multi-image conflict violations
    bad_blocks = [
        OcrTextBlock("DenizBank", (0.05, 0.04, 0.30, 0.04), 0.99),
        OcrTextBlock("Ekstre Borcu", (0.05, 0.16, 0.30, 0.03), 0.99, source_image_index=0),
        OcrTextBlock("20.000,00 TL", (0.65, 0.16, 0.28, 0.03), 0.99, source_image_index=0),
        OcrTextBlock("Ekstre Borcu", (0.05, 0.16, 0.30, 0.03), 0.99, source_image_index=1),
        OcrTextBlock("21.000,00 TL", (0.65, 0.16, 0.28, 0.03), 0.99, source_image_index=1),
        OcrTextBlock("Asgari Ödeme Tutarı", (0.05, 0.23, 0.35, 0.03), 0.99, source_image_index=0),
        OcrTextBlock("2.000,00 TL", (0.65, 0.23, 0.28, 0.03), 0.99, source_image_index=0),
        OcrTextBlock("Hesap Kesim Tarihi", (0.05, 0.30, 0.35, 0.03), 0.99, source_image_index=0),
        OcrTextBlock("01.12.2026", (0.70, 0.30, 0.22, 0.03), 0.99, source_image_index=0),
        OcrTextBlock("Son Ödeme Tarihi", (0.05, 0.37, 0.35, 0.03), 0.99, source_image_index=0),
        OcrTextBlock("25.12.2026", (0.70, 0.37, 0.22, 0.03), 0.99, source_image_index=0),
        OcrTextBlock("Toplam Limit", (0.05, 0.44, 0.30, 0.03), 0.99, source_image_index=0),
        OcrTextBlock("80.000,00 TL", (0.65, 0.44, 0.28, 0.03), 0.99, source_image_index=0),
        OcrTextBlock("Kullanılabilir Limit", (0.05, 0.51, 0.35, 0.03), 0.99, source_image_index=0),
        OcrTextBlock("90.000,00 TL", (0.65, 0.51, 0.28, 0.03), 0.99, source_image_index=0),
    ]
    bad_parsed = parse_bank_blocks(bad_blocks)
    bad_report = validate_extraction(bad_parsed, None, None, DEFAULT_FINANCE_RULES)
    assert bad_report.zero_error_ready is False
    assert bad_report.fields["statement_debt_kurus"].status == "needs_review"
    assert bad_report.fields["min_payment_kurus"].status == "needs_review"
    assert bad_report.fields["statement_date"].status == "needs_review"
    assert bad_report.fields["due_date"].status == "needs_review"
    assert bad_report.fields["available_limit_kurus"].status == "needs_review"
    assert bad_report.fields["total_limit_kurus"].status == "needs_review"

    # 3. Router bad input rejections (corrupted image, invalid ios_vision_blocks_json)
    for key in (
        "KARTPILOT_DATA_DIR",
        "KARTPILOT_HOST",
        "KARTPILOT_PORT",
        "KARTPILOT_APP_TOKEN",
        "KARTPILOT_PUBLISH_SECRET",
        "KARTPILOT_PIN_HASH",
    ):
        monkeypatch.delenv(key, raising=False)
    settings = load_settings(data_dir=tmp_path)
    db = Database(settings.db_path)
    db.init_schema()
    app = FastAPI()
    app.include_router(create_ocr_router(db, settings))

    with TestClient(app) as client:
        r_no_img = client.post(
            "/api/v1/ocr/analyze",
            headers={"X-Auth-Token": settings.app_token},
        )
        assert r_no_img.status_code == 400

        r_bad_img = client.post(
            "/api/v1/ocr/analyze",
            headers={"X-Auth-Token": settings.app_token},
            files=[("images", ("corrupt.png", b"not-a-valid-png", "image/png"))],
        )
        assert r_bad_img.status_code == 400

        valid_png = _render_synthetic_bank_screenshot(
            header="Ziraat Mobil",
            rows=[("Dönem Borcu", "10.000,00 TL")],
            bg_rgb=(255, 255, 255),
            fg_rgb=(0, 0, 0),
        )
        r_bad_json = client.post(
            "/api/v1/ocr/analyze",
            headers={"X-Auth-Token": settings.app_token},
            data={"ios_vision_blocks_json": "{not-json"},
            files=[("images", ("ok.png", valid_png, "image/png"))],
        )
        assert r_bad_json.status_code == 400


def test_headerless_summary_with_hint_bank_not_misidentified_as_denizbank() -> None:
    headerless_summary = [
        OcrTextBlock("Toplam Limit", (0.05, 0.20, 0.30, 0.03), 0.99),
        OcrTextBlock("100.000,00 TL", (0.65, 0.20, 0.28, 0.03), 0.99),
        OcrTextBlock("Kullanılabilir Limit", (0.05, 0.28, 0.35, 0.03), 0.99),
        OcrTextBlock("62.500,00 TL", (0.65, 0.28, 0.28, 0.03), 0.99),
    ]

    # Without hint, generic labels must not invent DenizBank
    detected_none, conf_none = detect_bank_key(headerless_summary, hint_bank=None)
    assert detected_none is None
    assert conf_none == 0.0

    # With explicit hint_bank (e.g. from card_id), headerless summary preserves hint & its forbidden shield
    for expected_bank in ("garanti", "ziraat", "isbank"):
        detected_key, conf = detect_bank_key(headerless_summary, hint_bank=expected_bank)
        assert detected_key == expected_bank
        assert conf >= 0.75

        parsed = parse_bank_blocks(headerless_summary, hint_bank=expected_bank)
        assert parsed.bank_key == expected_bank
        assert parsed.fields["total_limit_kurus"].value == 10000000
        assert parsed.fields["available_limit_kurus"].value == 6250000

    # A weak non-brand sub-cue alone must not override an explicit hint_bank
    subcue_only = [
        OcrTextBlock("Kalan Asgari Borç", (0.05, 0.20, 0.32, 0.03), 0.98),
        OcrTextBlock("1.000,00 TL", (0.65, 0.20, 0.28, 0.03), 0.98),
    ]
    detected_with_subcue, _ = detect_bank_key(subcue_only, hint_bank="garanti")
    assert detected_with_subcue == "garanti"

    # A high-confidence explicit brand header still overrides a stale hint
    strong_brand_blocks = [
        OcrTextBlock("Garanti BBVA Mobil", (0.05, 0.04, 0.45, 0.04), 0.98),
        *headerless_summary,
    ]
    override_key, _ = detect_bank_key(strong_brand_blocks, hint_bank="ziraat")
    assert override_key == "garanti"


def test_inline_forbidden_block_does_not_hijack_next_row_values() -> None:
    # Wide inline forbidden block above a standard left-label / right-value row at y=0.20
    ziraat_inline_trap = [
        OcrTextBlock("Ziraat Mobil", (0.05, 0.04, 0.35, 0.04), 0.99),
        OcrTextBlock("Vadesiz Hesap Bakiyesi: 48.200,00 TL", (0.05, 0.14, 0.88, 0.03), 0.99),
        OcrTextBlock("Dönem Borcu", (0.05, 0.20, 0.30, 0.03), 0.99),
        OcrTextBlock("12.450,75 TL", (0.65, 0.20, 0.28, 0.03), 0.99),
        OcrTextBlock("Asgari Ödeme Tutarı", (0.05, 0.28, 0.38, 0.03), 0.99),
        OcrTextBlock("4.980,30 TL", (0.68, 0.28, 0.25, 0.03), 0.99),
    ]
    parsed_ziraat = parse_bank_blocks(ziraat_inline_trap)
    assert parsed_ziraat.bank_key == "ziraat"
    assert parsed_ziraat.fields["statement_debt_kurus"].value == 1245075
    assert parsed_ziraat.fields["min_payment_kurus"].value == 498030

    # Label-less forbidden header above next row's right-aligned value + inline Bonus block
    garanti_trap = [
        OcrTextBlock("Garanti BBVA", (0.05, 0.04, 0.35, 0.04), 0.99),
        OcrTextBlock("Bonus: 120,00 TL", (0.05, 0.14, 0.88, 0.03), 0.99),
        OcrTextBlock("Ekstre Borcu", (0.05, 0.20, 0.30, 0.03), 0.99),
        OcrTextBlock("18.500,00 TL", (0.65, 0.20, 0.28, 0.03), 0.99),
    ]
    parsed_garanti = parse_bank_blocks(garanti_trap)
    assert parsed_garanti.bank_key == "garanti"
    assert parsed_garanti.fields["statement_debt_kurus"].value == 1850000

    # Label-less forbidden header directly above next row's value block (same y as next row's label)
    labelless_above_value = [
        OcrTextBlock("Ziraat Mobil", (0.05, 0.04, 0.35, 0.04), 0.99),
        OcrTextBlock("Vadesiz", (0.62, 0.14, 0.25, 0.03), 0.99),
        OcrTextBlock("Dönem Borcu", (0.05, 0.20, 0.30, 0.03), 0.99),
        OcrTextBlock("12.450,75 TL", (0.65, 0.20, 0.28, 0.03), 0.99),
        OcrTextBlock("Asgari Ödeme Tutarı", (0.05, 0.42, 0.38, 0.03), 0.99),
        OcrTextBlock("4.980,30 TL", (0.68, 0.42, 0.25, 0.03), 0.99),
    ]
    parsed_labelless = parse_bank_blocks(labelless_above_value)
    assert parsed_labelless.fields["statement_debt_kurus"].value == 1245075
    assert parsed_labelless.fields["min_payment_kurus"].value == 498030

    # Decorative non-numeric text on forbidden row must not prevent forbidden label from claiming its value below
    decorative_forbidden_row = [
        OcrTextBlock("Ziraat Mobil", (0.05, 0.04, 0.35, 0.04), 0.99),
        OcrTextBlock("Bankkart Lira", (0.55, 0.30, 0.22, 0.03), 0.99),
        OcrTextBlock("Hesap Özeti", (0.82, 0.30, 0.15, 0.03), 0.99),
        OcrTextBlock("Dönem Borcu", (0.05, 0.34, 0.30, 0.03), 0.99),
        OcrTextBlock("320,50 TL", (0.55, 0.34, 0.22, 0.03), 0.99),
    ]
    parsed_decorative = parse_bank_blocks(decorative_forbidden_row)
    assert "statement_debt_kurus" not in parsed_decorative.fields
