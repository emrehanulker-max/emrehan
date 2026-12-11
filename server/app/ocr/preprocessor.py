from __future__ import annotations

import io
from dataclasses import dataclass

import cv2
import numpy as np
from PIL import Image, ImageOps, UnidentifiedImageError

_DARK_THEME_LUMINANCE_THRESHOLD = 110.0
_UPSCALE_WIDTH_THRESHOLD = 1400


@dataclass
class PreprocessedImage:
    """In-memory preprocessed screenshot artifacts ready for OCR."""

    original_bgr: np.ndarray
    ocr_ready: np.ndarray
    is_dark_theme: bool
    width: int
    height: int


def decode_image_bgr(image_bytes: bytes) -> np.ndarray:
    """Decode raw screenshot bytes purely in memory into an OpenCV BGR array."""
    if not image_bytes:
        raise ValueError("Empty image payload")

    buf = np.frombuffer(image_bytes, dtype=np.uint8)
    decoded = cv2.imdecode(buf, cv2.IMREAD_COLOR)
    if decoded is not None and decoded.size > 0:
        return decoded

    # Fallback via Pillow (handles EXIF orientation or edge image containers in memory)
    try:
        with Image.open(io.BytesIO(image_bytes)) as pil_img:
            transposed = ImageOps.exif_transpose(pil_img)
            rgb = transposed.convert("RGB")
            arr = np.array(rgb, dtype=np.uint8)
    except (UnidentifiedImageError, OSError, ValueError) as exc:
        raise ValueError("Invalid or unreadable image bytes") from exc

    if arr.size == 0:
        raise ValueError("Decoded image is empty")
    return cv2.cvtColor(arr, cv2.COLOR_RGB2BGR)


def preprocess_screenshot(image_bytes: bytes) -> PreprocessedImage:
    """Detect dark theme, invert if dark, 2x Lanczos upscale if narrow, and enhance contrast."""
    original_bgr = decode_image_bgr(image_bytes)
    height, width = original_bgr.shape[:2]

    gray = cv2.cvtColor(original_bgr, cv2.COLOR_BGR2GRAY)
    median_luminance = float(np.median(gray))
    is_dark_theme = median_luminance < _DARK_THEME_LUMINANCE_THRESHOLD

    working = cv2.bitwise_not(original_bgr) if is_dark_theme else original_bgr.copy()

    if width < _UPSCALE_WIDTH_THRESHOLD:
        working = cv2.resize(
            working,
            (width * 2, height * 2),
            interpolation=cv2.INTER_LANCZOS4,
        )

    lab = cv2.cvtColor(working, cv2.COLOR_BGR2LAB)
    l_channel, a_channel, b_channel = cv2.split(lab)
    clahe = cv2.createCLAHE(clipLimit=2.0, tileGridSize=(8, 8))
    l_enhanced = clahe.apply(l_channel)
    ocr_ready = cv2.cvtColor(
        cv2.merge((l_enhanced, a_channel, b_channel)),
        cv2.COLOR_LAB2BGR,
    )

    return PreprocessedImage(
        original_bgr=original_bgr,
        ocr_ready=ocr_ready,
        is_dark_theme=is_dark_theme,
        width=width,
        height=height,
    )
