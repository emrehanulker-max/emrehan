from __future__ import annotations

import contextlib
import json
from typing import Any

from fastapi import (
    APIRouter,
    Depends,
    File,
    Form,
    HTTPException,
    UploadFile,
    status,
)
from starlette.concurrency import run_in_threadpool

from app.auth import make_app_auth_dependency
from app.config import Settings
from app.database import DEFAULT_FINANCE_RULES, Database
from app.ocr.bank_parser import parse_bank_blocks
from app.ocr.bank_profiles import CANONICAL_FIELD_KEYS, OcrTextBlock
from app.ocr.cropper import crop_field_proofs
from app.ocr.engine import get_ocr_engine
from app.ocr.validator import validate_extraction


def _parse_ios_vision_blocks(raw_json: str) -> list[OcrTextBlock]:
    try:
        payload = json.loads(raw_json)
    except json.JSONDecodeError as exc:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=f"Invalid ios_vision_blocks_json: {exc.msg}",
        ) from exc

    if not isinstance(payload, list):
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="ios_vision_blocks_json must be a JSON array of block objects",
        )

    blocks: list[OcrTextBlock] = []
    for idx, item in enumerate(payload):
        if not isinstance(item, dict):
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail=f"ios_vision_blocks_json[{idx}] must be an object",
            )
        text = item.get("text")
        raw_bbox = item.get("bbox")
        if not isinstance(text, str):
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail=f"ios_vision_blocks_json[{idx}].text must be a string",
            )

        bbox_tuple: tuple[float, float, float, float]
        if isinstance(raw_bbox, (list, tuple)) and len(raw_bbox) == 4:
            try:
                bbox_tuple = (
                    float(raw_bbox[0]),
                    float(raw_bbox[1]),
                    float(raw_bbox[2]),
                    float(raw_bbox[3]),
                )
            except (TypeError, ValueError) as exc:
                raise HTTPException(
                    status_code=status.HTTP_400_BAD_REQUEST,
                    detail=f"ios_vision_blocks_json[{idx}].bbox values must be numeric",
                ) from exc
        elif isinstance(raw_bbox, dict) and {"x", "y", "w", "h"}.issubset(raw_bbox.keys()):
            try:
                bbox_tuple = (
                    float(raw_bbox["x"]),
                    float(raw_bbox["y"]),
                    float(raw_bbox["w"]),
                    float(raw_bbox["h"]),
                )
            except (TypeError, ValueError) as exc:
                raise HTTPException(
                    status_code=status.HTTP_400_BAD_REQUEST,
                    detail=f"ios_vision_blocks_json[{idx}].bbox values must be numeric",
                ) from exc
        else:
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail=f"ios_vision_blocks_json[{idx}].bbox must be [x,y,w,h] or {{x,y,w,h}}",
            )

        try:
            confidence = float(item.get("confidence", 0.95))
            source_image_index = int(item.get("source_image_index", 0))
        except (TypeError, ValueError) as exc:
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail=f"Invalid confidence/source_image_index at ios_vision_blocks_json[{idx}]",
            ) from exc

        cleaned_text = text.strip()
        if cleaned_text:
            blocks.append(
                OcrTextBlock(
                    text=cleaned_text,
                    bbox=bbox_tuple,
                    confidence=max(0.0, min(1.0, confidence)),
                    source_image_index=max(0, source_image_index),
                )
            )
    return blocks


def _lookup_card_context(
    db: Database,
    card_id: str | None,
) -> tuple[int | None, str | None]:
    if not card_id or not card_id.strip():
        return None, None
    with contextlib.closing(db.connect()) as conn:
        row = conn.execute(
            "SELECT bank_key, total_limit_kurus FROM cards WHERE id = ?",
            (card_id.strip(),),
        ).fetchone()
    if row is None:
        return None, None
    limit_val = int(row["total_limit_kurus"])
    return (limit_val if limit_val > 0 else None), str(row["bank_key"])


def _lookup_reconciliation_hint(
    db: Database,
    card_id: str | None,
    statement_date: str | None,
) -> dict[str, Any] | None:
    if not card_id or not card_id.strip() or not statement_date:
        return None
    period_key = statement_date[:7]
    with contextlib.closing(db.connect()) as conn:
        row = conn.execute(
            """
            SELECT id, period_key, statement_date, statement_debt_kurus,
                   remaining_statement_debt_kurus, paid_amount_kurus, status
            FROM statements
            WHERE card_id = ?
              AND paid_amount_kurus > 0
              AND (statement_date = ? OR period_key = ?)
            ORDER BY updated_at DESC
            LIMIT 1
            """,
            (card_id.strip(), statement_date, period_key),
        ).fetchone()
    if row is None:
        return None

    paid_kurus = int(row["paid_amount_kurus"])
    return {
        "statement_id": row["id"],
        "period_key": row["period_key"],
        "statement_date": row["statement_date"],
        "existing_statement_debt_kurus": int(row["statement_debt_kurus"]),
        "remaining_statement_debt_kurus": (
            int(row["remaining_statement_debt_kurus"])
            if row["remaining_statement_debt_kurus"] is not None
            else None
        ),
        "paid_amount_kurus": paid_kurus,
        "status": row["status"],
        "recommended_reconcile_mode": "sync_remaining",
        "message": (
            f"Bu dönem ({row['period_key']}) için daha önce {paid_kurus} kuruş "
            "ödeme kaydedilmiş; çift sayımı önlemek için kalan borç uzlaştırması önerilir."
        ),
    }


def _run_ocr_pipeline_sync(
    images_bytes: list[bytes],
    hint_bank: str | None,
    ios_blocks: list[OcrTextBlock] | None,
    card_limit_kurus: int | None,
    finance_rules: dict[str, Any],
) -> dict[str, Any]:
    engine = get_ocr_engine()
    rapid_blocks: list[OcrTextBlock] = []
    dark_flags: list[bool] = []

    for idx, img_bytes in enumerate(images_bytes):
        blocks, is_dark = engine.recognize(img_bytes, source_image_index=idx)
        rapid_blocks.extend(blocks)
        dark_flags.append(is_dark)

    primary = parse_bank_blocks(rapid_blocks, hint_bank=hint_bank)
    secondary = (
        parse_bank_blocks(ios_blocks, hint_bank=primary.bank_key or hint_bank)
        if ios_blocks
        else None
    )
    engines_used = ["rapidocr", "apple_vision"] if secondary is not None else ["rapidocr"]

    report = validate_extraction(primary, secondary, card_limit_kurus, finance_rules)

    field_bboxes: dict[str, tuple[int, tuple[float, float, float, float]]] = {}
    for fkey in CANONICAL_FIELD_KEYS:
        val_report = report.fields[fkey]
        if val_report.bbox is not None and 0 <= val_report.source_image_index < len(images_bytes):
            field_bboxes[fkey] = (val_report.source_image_index, val_report.bbox)

    crops = crop_field_proofs(images_bytes, field_bboxes)

    fields_payload: dict[str, dict[str, Any]] = {}
    for fkey in CANONICAL_FIELD_KEYS:
        f_val = report.fields[fkey]
        fields_payload[fkey] = {
            "value": f_val.value,
            "raw_text": f_val.raw_text,
            "status": f_val.status,
            "reasons": f_val.reasons,
            "confidence": f_val.confidence,
            "crop_data_uri": crops.get(fkey),
            "source_image_index": f_val.source_image_index,
        }

    bank_key = primary.bank_key or (secondary.bank_key if secondary else None)
    bank_name = primary.bank_name or (secondary.bank_name if secondary else None)

    return {
        "bank_key": bank_key,
        "bank_name": bank_name,
        "engines_used": engines_used,
        "dark_theme_detected": any(dark_flags),
        "fields": fields_payload,
        "validation_summary": {
            "zero_error_ready": report.zero_error_ready,
            "warnings": report.warnings,
        },
    }


def create_ocr_router(db: Database, settings: Settings) -> APIRouter:
    """Create the authenticated OCR analysis router (`POST /api/v1/ocr/analyze`)."""
    app_auth = make_app_auth_dependency(settings)
    router = APIRouter()

    @router.post("/api/v1/ocr/analyze", dependencies=[Depends(app_auth)])
    async def analyze_screenshots(
        images: list[UploadFile] = File(default_factory=list),
        images_brackets: list[UploadFile] = File(default_factory=list, alias="images[]"),
        card_id: str | None = Form(default=None),
        hint_bank: str | None = Form(default=None),
        ios_vision_blocks_json: str | None = Form(default=None),
    ) -> dict[str, Any]:
        all_uploads = [*images, *images_brackets]
        images_bytes: list[bytes] = []
        try:
            if not all_uploads:
                raise HTTPException(
                    status_code=status.HTTP_400_BAD_REQUEST,
                    detail="At least one screenshot image is required",
                )
            for upload in all_uploads:
                raw = await upload.read()
                if not raw:
                    raise HTTPException(
                        status_code=status.HTTP_400_BAD_REQUEST,
                        detail=f"Uploaded image {upload.filename!r} is empty",
                    )
                images_bytes.append(raw)
        finally:
            for upload in all_uploads:
                await upload.close()

        ios_blocks: list[OcrTextBlock] | None = None
        if ios_vision_blocks_json is not None and ios_vision_blocks_json.strip():
            parsed_ios = _parse_ios_vision_blocks(ios_vision_blocks_json)
            if parsed_ios:
                ios_blocks = parsed_ios

        card_limit_kurus, card_bank_key = _lookup_card_context(db, card_id)
        effective_hint = (
            hint_bank.strip().lower()
            if hint_bank and hint_bank.strip()
            else card_bank_key
        )
        raw_rules = db.get_setting("finance_rules", DEFAULT_FINANCE_RULES)
        finance_rules = (
            raw_rules if isinstance(raw_rules, dict) else dict(DEFAULT_FINANCE_RULES)
        )

        try:
            result = await run_in_threadpool(
                _run_ocr_pipeline_sync,
                images_bytes,
                effective_hint,
                ios_blocks,
                card_limit_kurus,
                finance_rules,
            )
        except ValueError as exc:
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail=str(exc),
            ) from exc

        stmt_date_val = result["fields"]["statement_date"]["value"]
        stmt_date_str = stmt_date_val if isinstance(stmt_date_val, str) else None
        result["reconciliation_hint"] = _lookup_reconciliation_hint(
            db, card_id, stmt_date_str
        )
        return result

    return router
