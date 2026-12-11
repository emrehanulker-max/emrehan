"""4-bank screenshot OCR preprocessing, spatial parsing, BDDK validation, and cropper."""

from app.ocr.bank_parser import (
    ExtractedField,
    ParsedAmount,
    ParsedCardStatement,
    parse_bank_blocks,
    parse_tr_date,
    parse_try_kurus,
)
from app.ocr.bank_profiles import (
    BANK_PROFILES,
    CANONICAL_FIELD_KEYS,
    CORE_FINANCIAL_FIELDS,
    BankProfile,
    OcrTextBlock,
    detect_bank_key,
)
from app.ocr.cropper import crop_field_proofs
from app.ocr.engine import RapidOcrEngine, get_ocr_engine
from app.ocr.preprocessor import PreprocessedImage, preprocess_screenshot
from app.ocr.router import create_ocr_router
from app.ocr.validator import FieldValidation, ValidationReport, validate_extraction

__all__ = [
    "BANK_PROFILES",
    "CANONICAL_FIELD_KEYS",
    "CORE_FINANCIAL_FIELDS",
    "BankProfile",
    "ExtractedField",
    "FieldValidation",
    "OcrTextBlock",
    "ParsedAmount",
    "ParsedCardStatement",
    "PreprocessedImage",
    "RapidOcrEngine",
    "ValidationReport",
    "create_ocr_router",
    "crop_field_proofs",
    "detect_bank_key",
    "get_ocr_engine",
    "parse_bank_blocks",
    "parse_tr_date",
    "parse_try_kurus",
    "preprocess_screenshot",
    "validate_extraction",
]
