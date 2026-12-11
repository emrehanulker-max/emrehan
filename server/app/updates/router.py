from __future__ import annotations

import hashlib
import json
import mimetypes
import os
import re
import uuid
from collections.abc import AsyncIterator, Callable
from pathlib import Path, PurePosixPath
from typing import Any
from urllib.parse import urlsplit

from fastapi import (
    APIRouter,
    Depends,
    File,
    Form,
    Header,
    HTTPException,
    Query,
    Request,
    Response,
    UploadFile,
    WebSocket,
    WebSocketDisconnect,
    status,
)
from fastapi.responses import JSONResponse, StreamingResponse
from pydantic import BaseModel, ConfigDict, Field, ValidationError, field_validator

from app.auth import (
    make_app_auth_dependency,
    make_publish_auth_dependency,
    require_publish_auth,
    verify_ws_token,
)
from app.config import Settings
from app.updates.hub import UpdateBroadcastHub, utc_now_iso
from app.updates.range_stream import CHUNK_SIZE, build_range_response

_SHA256_RE = re.compile(r"^[0-9a-f]{64}$")
_ALLOWED_PLATFORMS = frozenset({"ios", "web"})
_NO_STORE_HEADERS = {
    "Cache-Control": "no-store, no-cache, must-revalidate",
    "Pragma": "no-cache",
    "Expires": "0",
}
_MIME_OVERRIDES: dict[str, str] = {
    ".js": "application/javascript",
    ".mjs": "application/javascript",
    ".cjs": "application/javascript",
    ".jsbundle": "application/javascript",
    ".hbc": "application/octet-stream",
    ".css": "text/css",
    ".html": "text/html",
    ".htm": "text/html",
    ".json": "application/json",
    ".map": "application/json",
    ".webmanifest": "application/manifest+json",
    ".svg": "image/svg+xml",
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".webp": "image/webp",
    ".gif": "image/gif",
    ".ico": "image/x-icon",
    ".woff": "font/woff",
    ".woff2": "font/woff2",
    ".ttf": "font/ttf",
    ".otf": "font/otf",
    ".wasm": "application/wasm",
    ".txt": "text/plain",
}


def _contains_apk_reference(value: str) -> bool:
    raw_lower = value.strip().lower()
    url_path = urlsplit(raw_lower).path
    for candidate in (raw_lower, url_path):
        normalized = candidate.replace("\\", "/")
        if normalized.endswith(".apk") or PurePosixPath(normalized).suffix == ".apk":
            return True
        if any(seg.endswith(".apk") for seg in normalized.split("/") if seg):
            return True
    return False


def _validate_manifest_relative_path(value: str, field_name: str) -> str:
    cleaned = value.strip()
    if not cleaned:
        raise ValueError(f"{field_name} must not be empty")
    if "\x00" in cleaned:
        raise ValueError(f"{field_name} contains invalid null byte")
    if cleaned.startswith(("/", "\\")) or (len(cleaned) >= 2 and cleaned[1] == ":"):
        raise ValueError(f"{field_name} must be a relative path")
    segments = [seg for seg in re.split(r"[/\\]+", cleaned) if seg]
    if any(seg == ".." for seg in segments):
        raise ValueError(f"{field_name} must not contain '..' path traversal")
    if _contains_apk_reference(cleaned):
        raise ValueError(f"{field_name} references forbidden .apk artifact: {cleaned!r}")
    return cleaned


def _validate_non_empty_no_apk(value: str, field_name: str) -> str:
    cleaned = value.strip()
    if not cleaned:
        raise ValueError(f"{field_name} must not be empty")
    if "\x00" in cleaned:
        raise ValueError(f"{field_name} contains invalid null byte")
    if _contains_apk_reference(cleaned):
        raise ValueError(f"{field_name} references forbidden .apk artifact: {cleaned!r}")
    return cleaned


class _ManifestFileEntry(BaseModel):
    model_config = ConfigDict(extra="allow", strict=True)

    path: str
    url: str
    sha256: str
    size: int
    mimeType: str

    @field_validator("path")
    @classmethod
    def _check_path(cls, value: str) -> str:
        return _validate_manifest_relative_path(value, "path")

    @field_validator("url")
    @classmethod
    def _check_url(cls, value: str) -> str:
        return _validate_non_empty_no_apk(value, "url")

    @field_validator("sha256")
    @classmethod
    def _check_sha256(cls, value: str) -> str:
        if not _SHA256_RE.fullmatch(value):
            raise ValueError("sha256 must be a 64-character lowercase hex digest")
        return value

    @field_validator("size")
    @classmethod
    def _check_size(cls, value: int) -> int:
        if value < 0:
            raise ValueError("size must be non-negative")
        return value

    @field_validator("mimeType")
    @classmethod
    def _check_mime_type(cls, value: str) -> str:
        if not value.strip():
            raise ValueError("mimeType must not be empty")
        return value.strip()


class _IosPlatformManifest(BaseModel):
    model_config = ConfigDict(extra="allow", strict=True)

    entryBundle: str
    files: list[_ManifestFileEntry]

    @field_validator("entryBundle")
    @classmethod
    def _check_entry_bundle(cls, value: str) -> str:
        return _validate_manifest_relative_path(value, "entryBundle")

    @field_validator("files")
    @classmethod
    def _check_files(cls, value: list[_ManifestFileEntry]) -> list[_ManifestFileEntry]:
        if not value:
            raise ValueError("ios.files must contain at least one file")
        return value


class _WebPlatformManifest(BaseModel):
    model_config = ConfigDict(extra="allow", strict=True)

    entryHtml: str
    entryPoint: str | None = None
    stylesheets: list[str] = Field(default_factory=list)
    files: list[_ManifestFileEntry]

    @field_validator("entryHtml")
    @classmethod
    def _check_entry_html(cls, value: str) -> str:
        return _validate_manifest_relative_path(value, "entryHtml")

    @field_validator("entryPoint")
    @classmethod
    def _check_entry_point(cls, value: str | None) -> str | None:
        if value is None:
            return None
        return _validate_manifest_relative_path(value, "entryPoint")

    @field_validator("stylesheets")
    @classmethod
    def _check_stylesheets(cls, value: list[str]) -> list[str]:
        return [
            _validate_manifest_relative_path(item, "stylesheets[]")
            for item in value
        ]

    @field_validator("files")
    @classmethod
    def _check_files(cls, value: list[_ManifestFileEntry]) -> list[_ManifestFileEntry]:
        if not value:
            raise ValueError("web.files must contain at least one file")
        return value


class _UpdateManifest(BaseModel):
    model_config = ConfigDict(extra="allow", strict=True)

    schemaVersion: int = 1
    version: str
    buildNumber: int
    releasedAt: str = Field(default_factory=utc_now_iso)
    releaseHash: str
    minNativeShellVersion: str = "1.0.0"
    releaseNotes: str = ""
    platforms: dict[str, Any]

    @field_validator("schemaVersion")
    @classmethod
    def _check_schema_version(cls, value: int) -> int:
        if value != 1:
            raise ValueError("schemaVersion must equal 1")
        return value

    @field_validator("version")
    @classmethod
    def _check_version(cls, value: str) -> str:
        cleaned = value.strip()
        if not cleaned:
            raise ValueError("version must not be empty")
        return cleaned

    @field_validator("buildNumber")
    @classmethod
    def _check_build_number(cls, value: int) -> int:
        if value < 0:
            raise ValueError("buildNumber must be non-negative")
        return value

    @field_validator("releaseHash")
    @classmethod
    def _check_release_hash(cls, value: str) -> str:
        if not _SHA256_RE.fullmatch(value):
            raise ValueError("releaseHash must be a 64-character lowercase hex digest")
        return value


def _register_expected_blob(
    expected_by_hash: dict[str, int],
    sha256: str,
    size: int,
) -> None:
    existing_size = expected_by_hash.get(sha256)
    if existing_size is not None and existing_size != size:
        raise ValueError(
            f"Conflicting sizes for sha256 {sha256}: {existing_size} vs {size}"
        )
    expected_by_hash[sha256] = size


def _parse_and_validate_manifest(
    raw_manifest: str,
) -> tuple[dict[str, Any], dict[str, int]]:
    try:
        parsed_raw = json.loads(raw_manifest)
    except json.JSONDecodeError as exc:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=f"Invalid manifest JSON: {exc.msg}",
        ) from exc

    if not isinstance(parsed_raw, dict):
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Manifest payload must be a JSON object",
        )

    raw_platforms = parsed_raw.get("platforms")
    if not isinstance(raw_platforms, dict) or not raw_platforms:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="manifest.platforms must be a non-empty object containing 'ios' and/or 'web'",
        )

    for platform_key in raw_platforms:
        if platform_key.lower() == "android":
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail="Platform 'android' is strictly forbidden; only 'ios' and 'web' are permitted",
            )
        if platform_key not in _ALLOWED_PLATFORMS:
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail=f"Unsupported platform {platform_key!r}; only 'ios' and 'web' are permitted",
            )

    try:
        manifest_model = _UpdateManifest.model_validate(parsed_raw)
        validated_platforms: dict[str, Any] = {}
        expected_by_hash: dict[str, int] = {}

        if "ios" in raw_platforms:
            ios_model = _IosPlatformManifest.model_validate(raw_platforms["ios"])
            validated_platforms["ios"] = ios_model.model_dump()
            for entry in ios_model.files:
                _register_expected_blob(expected_by_hash, entry.sha256, entry.size)

        if "web" in raw_platforms:
            web_model = _WebPlatformManifest.model_validate(raw_platforms["web"])
            validated_platforms["web"] = web_model.model_dump()
            for entry in web_model.files:
                _register_expected_blob(expected_by_hash, entry.sha256, entry.size)
    except (ValidationError, ValueError) as exc:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=f"Invalid manifest contract: {exc}",
        ) from exc

    manifest_dict = manifest_model.model_dump()
    manifest_dict["platforms"] = validated_platforms
    return manifest_dict, expected_by_hash


async def _stream_and_verify_uploads(
    uploaded_files: list[UploadFile],
    expected_by_hash: dict[str, int],
    tmp_dir: Path,
    staged_tmp_paths: list[Path],
) -> dict[str, Path]:
    """Stream uploads in 64 KiB chunks to temp files, validating `.apk`, SHA-256, and size."""
    for upload in uploaded_files:
        if upload.filename and _contains_apk_reference(upload.filename):
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail=f"Forbidden .apk upload rejected: {upload.filename!r}",
            )

    staged_by_hash: dict[str, Path] = {}
    for upload in uploaded_files:
        tmp_blob = tmp_dir / f".upload-{uuid.uuid4().hex}.tmp"
        staged_tmp_paths.append(tmp_blob)
        hasher = hashlib.sha256()
        actual_size = 0

        with tmp_blob.open("wb") as out_fh:
            while chunk := await upload.read(CHUNK_SIZE):
                out_fh.write(chunk)
                hasher.update(chunk)
                actual_size += len(chunk)

        actual_sha256 = hasher.hexdigest()
        if actual_sha256 not in expected_by_hash:
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail=(
                    f"Uploaded file {upload.filename!r} SHA-256 {actual_sha256} "
                    "does not match any manifest entry"
                ),
            )
        expected_size = expected_by_hash[actual_sha256]
        if actual_size != expected_size:
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail=(
                    f"Uploaded file {upload.filename!r} size {actual_size} "
                    f"does not match manifest size {expected_size}"
                ),
            )
        staged_by_hash.setdefault(actual_sha256, tmp_blob)

    return staged_by_hash


def _resolve_delta_blobs(
    expected_by_hash: dict[str, int],
    staged_by_hash: dict[str, Path],
    blobs_dir: Path,
) -> set[str]:
    """Verify every expected hash is staged or cached on disk, returning reused hashes."""
    missing_hashes: list[str] = []
    reused_hashes: set[str] = set()
    for expected_hash, expected_size in expected_by_hash.items():
        if expected_hash in staged_by_hash:
            continue
        existing_blob = blobs_dir / expected_hash
        if existing_blob.is_file() and existing_blob.stat().st_size == expected_size:
            reused_hashes.add(expected_hash)
        else:
            missing_hashes.append(expected_hash)

    if missing_hashes:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=(
                "Missing blobs not uploaded and absent from server cache: "
                + ", ".join(sorted(missing_hashes))
            ),
        )
    return reused_hashes


def _commit_staged_release(
    manifest_dict: dict[str, Any],
    expected_by_hash: dict[str, int],
    staged_by_hash: dict[str, Path],
    blobs_dir: Path,
    updates_dir: Path,
    manifest_path: Path,
) -> None:
    """Persist new blobs and atomically swap `<updates_dir>/manifest.json`."""
    for blob_hash, tmp_blob in staged_by_hash.items():
        target_blob = blobs_dir / blob_hash
        expected_size = expected_by_hash[blob_hash]
        if target_blob.is_file() and target_blob.stat().st_size == expected_size:
            tmp_blob.unlink(missing_ok=True)
        else:
            os.replace(tmp_blob, target_blob)

    tmp_manifest_path = updates_dir / f".manifest-{uuid.uuid4().hex}.tmp"
    try:
        serialized = json.dumps(manifest_dict, indent=2, ensure_ascii=False) + "\n"
        tmp_manifest_path.write_text(serialized, encoding="utf-8")
        os.replace(tmp_manifest_path, manifest_path)
    finally:
        tmp_manifest_path.unlink(missing_ok=True)


def _infer_media_type(filename: str) -> str:
    suffix = PurePosixPath(filename.replace("\\", "/")).suffix.lower()
    if suffix in _MIME_OVERRIDES:
        return _MIME_OVERRIDES[suffix]
    guessed, _ = mimetypes.guess_type(filename)
    return guessed or "application/octet-stream"


def _read_current_manifest_version(manifest_path: Path) -> str | None:
    if not manifest_path.is_file():
        return None
    try:
        raw = json.loads(manifest_path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        return None
    if isinstance(raw, dict):
        version = raw.get("version")
        if isinstance(version, str) and version.strip():
            return version.strip()
    return None


def _make_app_or_query_auth_dependency(settings: Settings) -> Callable[..., str]:
    header_auth = make_app_auth_dependency(settings)

    def _app_or_query_auth(
        x_auth_token: str | None = Header(default=None, alias="X-Auth-Token"),
        authorization: str | None = Header(default=None, alias="Authorization"),
        token: str | None = Query(default=None),
    ) -> str:
        if x_auth_token is not None or authorization is not None:
            return header_auth(x_auth_token=x_auth_token, authorization=authorization)
        if verify_ws_token(token, settings):
            assert token is not None
            return token
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Invalid or missing authentication token",
            headers={"WWW-Authenticate": "Bearer"},
        )

    return _app_or_query_auth


def _make_manifest_auth_dependency(settings: Settings) -> Callable[..., str]:
    app_or_query_auth = _make_app_or_query_auth_dependency(settings)

    def _manifest_auth(
        x_auth_token: str | None = Header(default=None, alias="X-Auth-Token"),
        authorization: str | None = Header(default=None, alias="Authorization"),
        x_publish_secret: str | None = Header(default=None, alias="X-Publish-Secret"),
        token: str | None = Query(default=None),
    ) -> str:
        if x_publish_secret is not None:
            return require_publish_auth(
                settings=settings,
                x_publish_secret=x_publish_secret,
            )
        return app_or_query_auth(
            x_auth_token=x_auth_token,
            authorization=authorization,
            token=token,
        )

    return _manifest_auth


async def _handle_ws_loop(websocket: WebSocket) -> None:
    while True:
        event = await websocket.receive()
        if event.get("type") == "websocket.disconnect":
            break
        text = event.get("text")
        if text is None:
            continue
        stripped = text.strip()
        if stripped.lower() == "ping":
            await websocket.send_json({"type": "PONG", "serverTime": utc_now_iso()})
        elif stripped.startswith("{"):
            try:
                parsed = json.loads(stripped)
            except json.JSONDecodeError:
                parsed = None
            if (
                isinstance(parsed, dict)
                and str(parsed.get("type", "")).upper() == "PING"
            ):
                await websocket.send_json({"type": "PONG", "serverTime": utc_now_iso()})


def create_updates_router(settings: Settings, hub: UpdateBroadcastHub) -> APIRouter:
    """Create the FastAPI router serving manifests, Range packages, WS/SSE, and publish."""
    updates_dir = settings.updates_dir
    blobs_dir = updates_dir / "blobs"
    tmp_dir = updates_dir / ".tmp"
    updates_dir.mkdir(parents=True, exist_ok=True)
    blobs_dir.mkdir(parents=True, exist_ok=True)
    tmp_dir.mkdir(parents=True, exist_ok=True)
    blobs_dir_resolved = blobs_dir.resolve()
    manifest_path = updates_dir / "manifest.json"

    app_or_query_auth = _make_app_or_query_auth_dependency(settings)
    manifest_auth = _make_manifest_auth_dependency(settings)
    publish_auth = make_publish_auth_dependency(settings)

    router = APIRouter()

    @router.get("/updates/manifest.json", dependencies=[Depends(manifest_auth)])
    async def get_manifest() -> Response:
        if not manifest_path.is_file():
            return JSONResponse(
                status_code=status.HTTP_404_NOT_FOUND,
                content={"detail": "No release published yet"},
                headers=_NO_STORE_HEADERS,
            )
        return Response(
            content=manifest_path.read_bytes(),
            status_code=status.HTTP_200_OK,
            media_type="application/json",
            headers=_NO_STORE_HEADERS,
        )

    @router.get(
        "/updates/packages/sha256/{sha256}/{filename:path}",
        dependencies=[Depends(app_or_query_auth)],
    )
    async def get_package_blob(
        sha256: str,
        filename: str,
        request: Request,
    ) -> Response:
        if not _SHA256_RE.fullmatch(sha256):
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail="Invalid sha256 digest",
            )
        if "\x00" in filename:
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail="Invalid filename",
            )
        blob_path = (blobs_dir / sha256).resolve()
        if not blob_path.is_relative_to(blobs_dir_resolved):
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail="Invalid blob path",
            )
        if not blob_path.is_file():
            raise HTTPException(
                status_code=status.HTTP_404_NOT_FOUND,
                detail="Package blob not found",
            )
        return build_range_response(
            blob_path,
            range_header=request.headers.get("range"),
            media_type=_infer_media_type(filename),
            sha256=sha256,
        )

    @router.websocket("/updates/ws")
    async def updates_websocket(
        websocket: WebSocket,
        token: str | None = Query(default=None),
    ) -> None:
        if not verify_ws_token(token, settings):
            await websocket.close(
                code=status.WS_1008_POLICY_VIOLATION,
                reason="Unauthorized",
            )
            return

        current_version = _read_current_manifest_version(manifest_path)
        try:
            await hub.connect_ws(websocket, current_version=current_version)
            await _handle_ws_loop(websocket)
        except WebSocketDisconnect:
            pass
        finally:
            hub.disconnect_ws(websocket)

    @router.get("/updates/events", dependencies=[Depends(app_or_query_auth)])
    async def updates_sse() -> StreamingResponse:
        current_version = _read_current_manifest_version(manifest_path)
        subscription = hub.subscribe_sse(current_version=current_version)

        async def _stream_events() -> AsyncIterator[str]:
            try:
                async for frame in subscription:
                    yield frame
            finally:
                aclose = getattr(subscription, "aclose", None)
                if aclose is not None:
                    await aclose()

        return StreamingResponse(
            _stream_events(),
            media_type="text/event-stream",
            headers={
                **_NO_STORE_HEADERS,
                "Connection": "keep-alive",
                "X-Accel-Buffering": "no",
            },
        )

    @router.post("/admin/publish", dependencies=[Depends(publish_auth)])
    async def publish_release(
        manifest: str | None = Form(default=None),
        files: list[UploadFile] = File(default_factory=list),
        files_brackets: list[UploadFile] = File(default_factory=list, alias="files[]"),
    ) -> dict[str, Any]:
        uploaded_files = [*files, *files_brackets]
        staged_tmp_paths: list[Path] = []

        try:
            if manifest is None:
                raise HTTPException(
                    status_code=status.HTTP_400_BAD_REQUEST,
                    detail="Missing manifest form field",
                )

            manifest_dict, expected_by_hash = _parse_and_validate_manifest(manifest)
            staged_by_hash = await _stream_and_verify_uploads(
                uploaded_files, expected_by_hash, tmp_dir, staged_tmp_paths
            )
            reused_hashes = _resolve_delta_blobs(
                expected_by_hash, staged_by_hash, blobs_dir
            )
            _commit_staged_release(
                manifest_dict,
                expected_by_hash,
                staged_by_hash,
                blobs_dir,
                updates_dir,
                manifest_path,
            )
        finally:
            for upload in uploaded_files:
                await upload.close()
            for tmp_path in staged_tmp_paths:
                tmp_path.unlink(missing_ok=True)

        notified_clients = await hub.broadcast_update(
            version=manifest_dict["version"],
            build_number=manifest_dict["buildNumber"],
            release_hash=manifest_dict["releaseHash"],
        )

        return {
            "status": "published",
            "version": manifest_dict["version"],
            "buildNumber": manifest_dict["buildNumber"],
            "uploadedFiles": len(staged_by_hash),
            "reusedDeltaFiles": len(reused_hashes),
            "notifiedClients": notified_clients,
        }

    return router
