from __future__ import annotations

import base64

import cv2
import numpy as np

from app.ocr.preprocessor import decode_image_bgr


def crop_field_proofs(
    images_bytes: list[bytes],
    field_bboxes: dict[str, tuple[int, tuple[float, float, float, float]]],
    *,
    padding_x: float = 0.04,
    padding_y: float = 0.015,
) -> dict[str, str]:
    """Crop padded proof strips in memory and encode each as a PNG data URI."""
    decoded_cache: dict[int, np.ndarray] = {}
    crops: dict[str, str] = {}

    for field_key, (img_idx, bbox) in field_bboxes.items():
        if img_idx < 0 or img_idx >= len(images_bytes) or bbox is None:
            continue

        if img_idx not in decoded_cache:
            decoded_cache[img_idx] = decode_image_bgr(images_bytes[img_idx])

        bgr = decoded_cache[img_idx]
        img_h, img_w = bgr.shape[:2]
        x, y, w, h = bbox

        x1 = max(0.0, x - padding_x)
        y1 = max(0.0, y - padding_y)
        x2 = min(1.0, x + w + padding_x)
        y2 = min(1.0, y + h + padding_y)

        # If bbox only covers one side of a row, widen across the strip so label & value appear
        if w < 0.40 and h <= 0.08:
            x1 = min(x1, 0.04)
            x2 = max(x2, 0.96)

        px1 = max(0, min(img_w - 1, int(round(x1 * img_w))))
        py1 = max(0, min(img_h - 1, int(round(y1 * img_h))))
        px2 = max(px1 + 1, min(img_w, int(round(x2 * img_w))))
        py2 = max(py1 + 1, min(img_h, int(round(y2 * img_h))))

        strip = bgr[py1:py2, px1:px2]
        ok, encoded = cv2.imencode(".png", strip)
        if not ok:
            continue
        b64 = base64.b64encode(encoded.tobytes()).decode("ascii")
        crops[field_key] = f"data:image/png;base64,{b64}"

    return crops
