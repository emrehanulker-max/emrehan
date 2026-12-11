from __future__ import annotations

import threading
from typing import Any

try:
    from rapidocr_onnxruntime import RapidOCR
except ImportError:  # Python 3.13+ (e.g. Raspberry Pi OS Trixie ARM64) uses rapidocr v2/v3
    from rapidocr import RapidOCR  # type: ignore[no-redef]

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

        output = model(prep.ocr_ready)
        items = _normalize_rapidocr_output(output)
        blocks: list[OcrTextBlock] = []
        if not items:
            return blocks, prep.is_dark_theme

        for box_points, text_raw, score in items:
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


def _normalize_rapidocr_output(output: Any) -> list[tuple[Any, str, float]]:
    """Support both legacy `rapidocr_onnxruntime` tuple output and `rapidocr` v2/v3 RapidOCROutput."""
    if output is None:
        return []
    if isinstance(output, tuple):
        raw_results = output[0] if len(output) > 0 else None
        if not raw_results:
            return []
        return [_unpack_rapidocr_item(item) for item in raw_results]
    boxes = getattr(output, "boxes", None)
    txts = getattr(output, "txts", None)
    scores = getattr(output, "scores", None)
    if boxes is not None and txts is not None:
        score_list = scores if scores is not None else [1.0] * len(txts)
        return [
            (box, str(txt), float(score))
            for box, txt, score in zip(boxes, txts, score_list)
        ]
    return []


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
