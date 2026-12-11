from __future__ import annotations

from collections.abc import Iterator
from pathlib import Path

from fastapi import Response
from fastapi.responses import StreamingResponse

CHUNK_SIZE = 65_536


def parse_byte_range(range_header: str, file_size: int) -> tuple[int, int]:
    """Parse an RFC 7233 single byte range header into inclusive `(start, end)` offsets."""
    if file_size <= 0:
        raise ValueError("Cannot satisfy a byte range on an empty file")
    if not isinstance(range_header, str) or not range_header.strip():
        raise ValueError("Range header must be a non-empty string")

    header = range_header.strip()
    unit, sep, spec = header.partition("=")
    if not sep or unit.strip().lower() != "bytes":
        raise ValueError(f"Unsupported Range unit in {range_header!r}")

    spec = spec.strip()
    if not spec or "," in spec or spec.count("-") != 1:
        raise ValueError(f"Invalid or multi-range byte specification: {range_header!r}")

    start_str, end_str = spec.split("-", 1)
    if not start_str and not end_str:
        raise ValueError(f"Empty byte range bounds in {range_header!r}")

    if not start_str:
        if not (end_str.isascii() and end_str.isdigit()):
            raise ValueError(f"Invalid suffix byte length in {range_header!r}")
        suffix_len = int(end_str)
        if suffix_len <= 0:
            raise ValueError(f"Suffix byte length must be positive: {range_header!r}")
        start = max(0, file_size - suffix_len)
        return start, file_size - 1

    if not (start_str.isascii() and start_str.isdigit()):
        raise ValueError(f"Invalid start byte offset in {range_header!r}")
    start = int(start_str)
    if start >= file_size:
        raise ValueError(f"Range start {start} exceeds file size {file_size}")

    if not end_str:
        return start, file_size - 1

    if not (end_str.isascii() and end_str.isdigit()):
        raise ValueError(f"Invalid end byte offset in {range_header!r}")
    end = int(end_str)
    if end < start:
        raise ValueError(f"Range end {end} precedes start {start}")

    return start, min(end, file_size - 1)


def _iter_file_range(
    file_path: Path,
    start: int,
    end: int,
    chunk_size: int = CHUNK_SIZE,
) -> Iterator[bytes]:
    remaining = end - start + 1
    if remaining <= 0:
        return
    with file_path.open("rb") as fh:
        if start > 0:
            fh.seek(start)
        while remaining > 0:
            chunk = fh.read(min(chunk_size, remaining))
            if not chunk:
                break
            remaining -= len(chunk)
            yield chunk


def build_range_response(
    file_path: Path,
    range_header: str | None,
    media_type: str,
    sha256: str,
) -> Response:
    """Build a 200, 206 Partial Content, or 416 response streamed in 64 KiB chunks."""
    if not file_path.is_file():
        raise FileNotFoundError(f"Blob file does not exist: {file_path}")

    file_size = file_path.stat().st_size
    base_headers = {
        "Accept-Ranges": "bytes",
        "X-Content-SHA256": sha256,
        "ETag": f'"{sha256}"',
    }

    if range_header is None or not range_header.strip():
        if file_size == 0:
            return Response(
                content=b"",
                status_code=200,
                media_type=media_type,
                headers={**base_headers, "Content-Length": "0"},
            )
        return StreamingResponse(
            _iter_file_range(file_path, 0, file_size - 1),
            status_code=200,
            media_type=media_type,
            headers={**base_headers, "Content-Length": str(file_size)},
        )

    try:
        start, end = parse_byte_range(range_header, file_size)
    except ValueError:
        return Response(
            status_code=416,
            headers={
                **base_headers,
                "Content-Range": f"bytes */{file_size}",
            },
        )

    content_length = end - start + 1
    return StreamingResponse(
        _iter_file_range(file_path, start, end),
        status_code=206,
        media_type=media_type,
        headers={
            **base_headers,
            "Content-Range": f"bytes {start}-{end}/{file_size}",
            "Content-Length": str(content_length),
        },
    )
