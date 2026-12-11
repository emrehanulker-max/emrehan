from __future__ import annotations

import threading
from typing import Any

from rapidocr_onnxruntime import RapidOCR

from app.ocr.bank_profiles import OcrTextBlock
from app.ocr.preprocessor import preprocess_screenshot


class RapidOcrEngine:
    """Lazy-loading ONNX RapidOCR wrapper optimized for Raspberry Pi 4 memory limits."""

    def __init__(self) -> None:
        self._model: RapidOCR | None = None
        self._lock = threading.Lock()

    def _get_model(self) -> RapidOCR:
        if self._model is None:
            with self._lock:
                if self._model is None:
                    self._model = RapidOCR()
        return self._model

    def recognize(
        self,
        image_bytes: bytes,
        source_image_index: int = 0,
    ) -> tuple[list[OcrTextBlock], bool]:
        """Preprocess image bytes in memory and return normalized OCR blocks + dark-theme flag."""
        prep = preprocess_screenshot(image_bytes)
        ready_h, ready_w = prep.ocr_ready.shape[:2]
        model = self._get_model()

        raw_results, _ = model(prep.ocr_ready)
        blocks: list[OcrTextBlock] = []
        if not raw_results:
            return blocks, prep.is_dark_theme

        for item in raw_results:
            box_points, text_raw, score = _unpack_rapidocr_item(item)
            text = str(text_raw).strip()
            if not text:
                continue

            xs = [float(pt[0]) for pt in box_points]
            ys = [float(pt[1]) for pt in box_points]
            x1 = max(0.0, min(1.0, min(xs) / ready_w))
            y1 = max(0.0, min(1.0, min(ys) / ready_h))
            x2 = max(x1, min(1.0, max(xs) / ready_w))
            y2 = max(y1, min(1.0, max(ys) / ready_h))

            conf = max(0.0, min(1.0, float(score)))
            blocks.append(
                OcrTextBlock(
                    text=text,
                    bbox=(
                        round(x1, 6),
                        round(y1, 6),
                        round(x2 - x1, 6),
                        round(y2 - y1, 6),
                    ),
                    confidence=round(conf, 4),
                    source_image_index=source_image_index,
                )
            )

        blocks.sort(key=lambda b: (round(b.bbox[1], 3), b.bbox[0]))
        return blocks, prep.is_dark_theme


def _unpack_rapidocr_item(item: Any) -> tuple[list[Any], str, float]:
    box_points = item[0]
    text = str(item[1])
    score = float(item[2])
    return box_points, text, score


_singleton_lock = threading.Lock()
_singleton_engine: RapidOcrEngine | None = None


def get_ocr_engine() -> RapidOcrEngine:
    """Return the process-wide lazy-initialized `RapidOcrEngine` singleton."""
    global _singleton_engine
    if _singleton_engine is None:
        with _singleton_lock:
            if _singleton_engine is None:
                _singleton_engine = RapidOcrEngine()
    return _singleton_engine
