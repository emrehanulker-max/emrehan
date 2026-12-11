from __future__ import annotations

import asyncio
import hashlib
import json
from pathlib import Path
from typing import Any

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient
from starlette.websockets import WebSocketDisconnect

from app.config import Settings, load_settings
from app.updates import (
    UpdateBroadcastHub,
    build_range_response,
    create_updates_router,
    parse_byte_range,
)


def _sha256_hex(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def _make_manifest(
    version: str,
    build_number: int,
    ios_files: list[tuple[str, bytes, str]],
    web_files: list[tuple[str, bytes, str]] | None = None,
    *,
    entry_bundle: str = "ios/main.ios.jsbundle",
    entry_html: str = "web/index.html",
    entry_point: str = "web/assets/index.js",
    stylesheets: list[str] | None = None,
    extra_platforms: dict[str, Any] | None = None,
) -> dict[str, Any]:
    platforms: dict[str, Any] = {
        "ios": {
            "entryBundle": entry_bundle,
            "files": [
                {
                    "path": path,
                    "url": f"/updates/packages/sha256/{_sha256_hex(content)}/{Path(path).name}",
                    "sha256": _sha256_hex(content),
                    "size": len(content),
                    "mimeType": mime,
                }
                for path, content, mime in ios_files
            ],
        }
    }
    if web_files is not None:
        platforms["web"] = {
            "entryHtml": entry_html,
            "entryPoint": entry_point,
            "stylesheets": stylesheets if stylesheets is not None else [],
            "files": [
                {
                    "path": path,
                    "url": f"/updates/packages/sha256/{_sha256_hex(content)}/{Path(path).name}",
                    "sha256": _sha256_hex(content),
                    "size": len(content),
                    "mimeType": mime,
                }
                for path, content, mime in web_files
            ],
        }
    if extra_platforms:
        platforms.update(extra_platforms)

    release_seed = json.dumps(platforms, sort_keys=True).encode("utf-8")
    return {
        "schemaVersion": 1,
        "version": version,
        "buildNumber": build_number,
        "releasedAt": "2026-12-11T20:00:00Z",
        "releaseHash": _sha256_hex(release_seed),
        "minNativeShellVersion": "1.0.0",
        "releaseNotes": f"Release {version}",
        "platforms": platforms,
    }


def _create_test_app(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> tuple[FastAPI, Settings, UpdateBroadcastHub]:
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
    hub = UpdateBroadcastHub()
    app = FastAPI()
    app.include_router(create_updates_router(settings, hub))
    return app, settings, hub


def test_manifest_returns_no_store_headers(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    app, settings, _ = _create_test_app(tmp_path, monkeypatch)
    ios_bytes = b"console.log('kartpilot ios v1.0.0');\n"
    web_html = b"<!doctype html><html><body>KartPilot</body></html>\n"
    web_js = b"export const version = '1.0.0';\n"
    web_css = b"body { background: #000; }\n"

    manifest = _make_manifest(
        "1.0.0",
        1,
        ios_files=[("ios/main.ios.jsbundle", ios_bytes, "application/javascript")],
        web_files=[
            ("web/index.html", web_html, "text/html"),
            ("web/assets/index.js", web_js, "application/javascript"),
            ("web/assets/index.css", web_css, "text/css"),
        ],
        stylesheets=["web/assets/index.css"],
    )

    with TestClient(app) as client:
        assert client.get("/updates/manifest.json").status_code == 401

        before_resp = client.get(
            "/updates/manifest.json",
            headers={"X-Auth-Token": settings.app_token},
        )
        assert before_resp.status_code == 404
        assert before_resp.json() == {"detail": "No release published yet"}
        assert "no-store" in before_resp.headers["cache-control"].lower()
        assert before_resp.headers["pragma"].lower() == "no-cache"
        assert before_resp.headers["expires"] == "0"

        pub_resp = client.post(
            "/admin/publish",
            headers={"X-Publish-Secret": settings.publish_secret},
            data={"manifest": json.dumps(manifest)},
            files=[
                ("files", ("main.ios.jsbundle", ios_bytes, "application/javascript")),
                ("files", ("index.html", web_html, "text/html")),
                ("files", ("index.js", web_js, "application/javascript")),
                ("files", ("index.css", web_css, "text/css")),
            ],
        )
        assert pub_resp.status_code == 200
        assert pub_resp.json()["version"] == "1.0.0"

        for kwargs in (
            {"headers": {"X-Auth-Token": settings.app_token}},
            {"params": {"token": settings.app_token}},
        ):
            r = client.get("/updates/manifest.json", **kwargs)
            assert r.status_code == 200
            cc = r.headers["cache-control"].lower()
            assert "no-store" in cc
            assert "no-cache" in cc
            assert "must-revalidate" in cc
            assert r.headers["pragma"].lower() == "no-cache"
            assert r.headers["expires"] == "0"
            body = r.json()
            assert body["version"] == "1.0.0"
            assert body["buildNumber"] == 1
            assert set(body["platforms"].keys()) == {"ios", "web"}


def test_publish_rejects_android_platform_and_sha256_mismatch(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    app, settings, _ = _create_test_app(tmp_path, monkeypatch)
    v1_ios = b"console.log('v1.0.0-good');\n"
    v1_manifest = _make_manifest(
        "1.0.0",
        1,
        ios_files=[("ios/main.ios.jsbundle", v1_ios, "application/javascript")],
    )

    with TestClient(app) as client:
        assert client.post("/admin/publish", data={"manifest": json.dumps(v1_manifest)}).status_code == 401
        assert (
            client.post(
                "/admin/publish",
                headers={"X-Publish-Secret": settings.app_token},
                data={"manifest": json.dumps(v1_manifest)},
            ).status_code
            == 401
        )

        ok_resp = client.post(
            "/admin/publish",
            headers={"X-Publish-Secret": settings.publish_secret},
            data={"manifest": json.dumps(v1_manifest)},
            files=[("files", ("main.ios.jsbundle", v1_ios, "application/javascript"))],
        )
        assert ok_resp.status_code == 200

        # 1. Android platform key rejected
        android_bytes = b"fake-apk"
        android_manifest = _make_manifest(
            "1.0.1",
            2,
            ios_files=[("ios/main.ios.jsbundle", v1_ios, "application/javascript")],
            extra_platforms={
                "android": {
                    "entryBundle": "android/index.android.bundle",
                    "files": [
                        {
                            "path": "android/app-release.apk",
                            "url": f"/updates/packages/sha256/{_sha256_hex(android_bytes)}/app-release.apk",
                            "sha256": _sha256_hex(android_bytes),
                            "size": len(android_bytes),
                            "mimeType": "application/vnd.android.package-archive",
                        }
                    ],
                }
            },
        )
        r_android = client.post(
            "/admin/publish",
            headers={"X-Publish-Secret": settings.publish_secret},
            data={"manifest": json.dumps(android_manifest)},
            files=[("files", ("app-release.apk", android_bytes, "application/octet-stream"))],
        )
        assert r_android.status_code == 400

        # 2. .apk path inside ios platform rejected
        apk_inside_ios = _make_manifest(
            "1.0.1",
            2,
            ios_files=[("ios/kartpilot.apk", v1_ios, "application/octet-stream")],
        )
        r_apk = client.post(
            "/admin/publish",
            headers={"X-Publish-Secret": settings.publish_secret},
            data={"manifest": json.dumps(apk_inside_ios)},
            files=[("files", ("kartpilot.apk", v1_ios, "application/octet-stream"))],
        )
        assert r_apk.status_code == 400

        # 3. Corrupted uploaded bytes (SHA-256 mismatch) rejected
        v2_expected = b"console.log('expected v1.0.1');"
        v2_corrupted = b"console.log('tampered v1.0.1');"
        v2_manifest = _make_manifest(
            "1.0.1",
            2,
            ios_files=[("ios/main.ios.jsbundle", v2_expected, "application/javascript")],
        )
        r_corrupt = client.post(
            "/admin/publish",
            headers={"X-Publish-Secret": settings.publish_secret},
            data={"manifest": json.dumps(v2_manifest)},
            files=[("files", ("main.ios.jsbundle", v2_corrupted, "application/javascript"))],
        )
        assert r_corrupt.status_code == 400

        # Active manifest must remain v1.0.0 untouched
        active = client.get(
            "/updates/manifest.json",
            headers={"X-Auth-Token": settings.app_token},
        )
        assert active.status_code == 200
        assert active.json()["version"] == "1.0.0"

    # No leaked temp files left behind
    tmp_leftovers = [
        p for p in settings.updates_dir.rglob("*") if p.is_file() and ".tmp" in p.name
    ]
    assert tmp_leftovers == []


def test_delta_publish_reuses_existing_blobs(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    app, settings, _ = _create_test_app(tmp_path, monkeypatch)
    ios_v1 = b"ios-bundle-v1"
    web_unchanged = b"<html><body>static-shell</body></html>"
    manifest_v1 = _make_manifest(
        "1.0.0",
        1,
        ios_files=[("ios/main.ios.jsbundle", ios_v1, "application/javascript")],
        web_files=[("web/index.html", web_unchanged, "text/html")],
    )

    ios_v2 = b"ios-bundle-v2-updated"
    manifest_v2 = _make_manifest(
        "1.0.1",
        2,
        ios_files=[("ios/main.ios.jsbundle", ios_v2, "application/javascript")],
        web_files=[("web/index.html", web_unchanged, "text/html")],
    )

    with TestClient(app) as client:
        r1 = client.post(
            "/admin/publish",
            headers={"X-Publish-Secret": settings.publish_secret},
            data={"manifest": json.dumps(manifest_v1)},
            files=[
                ("files", ("main.ios.jsbundle", ios_v1, "application/javascript")),
                ("files", ("index.html", web_unchanged, "text/html")),
            ],
        )
        assert r1.status_code == 200
        assert r1.json()["uploadedFiles"] == 2
        assert r1.json()["reusedDeltaFiles"] == 0

        # Upload ONLY ios_v2 while referencing web_unchanged by sha256
        r2 = client.post(
            "/admin/publish",
            headers={"X-Publish-Secret": settings.publish_secret},
            data={"manifest": json.dumps(manifest_v2)},
            files=[("files", ("main.ios.jsbundle", ios_v2, "application/javascript"))],
        )
        assert r2.status_code == 200
        body2 = r2.json()
        assert body2["status"] == "published"
        assert body2["version"] == "1.0.1"
        assert body2["buildNumber"] == 2
        assert body2["uploadedFiles"] == 1
        assert body2["reusedDeltaFiles"] == 1

        # Missing blob that is neither uploaded nor on disk must fail cleanly with 400
        missing_bytes = b"never-uploaded-anywhere"
        missing_manifest = _make_manifest(
            "1.0.2",
            3,
            ios_files=[("ios/main.ios.jsbundle", missing_bytes, "application/javascript")],
        )
        r_missing = client.post(
            "/admin/publish",
            headers={"X-Publish-Secret": settings.publish_secret},
            data={"manifest": json.dumps(missing_manifest)},
        )
        assert r_missing.status_code == 400
        assert _sha256_hex(missing_bytes) in r_missing.json()["detail"]

        # Active manifest remains v1.0.1 and reused blob is downloadable
        active = client.get(
            "/updates/manifest.json",
            headers={"X-Auth-Token": settings.app_token},
        )
        assert active.json()["version"] == "1.0.1"
        web_dl = client.get(
            f"/updates/packages/sha256/{_sha256_hex(web_unchanged)}/index.html",
            headers={"X-Auth-Token": settings.app_token},
        )
        assert web_dl.status_code == 200
        assert web_dl.content == web_unchanged


def test_range_resume_and_416(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    app, settings, _ = _create_test_app(tmp_path, monkeypatch)
    payload = bytes((i * 37 + 13) % 256 for i in range(4096))
    payload_sha = _sha256_hex(payload)
    manifest = _make_manifest(
        "1.0.0",
        1,
        ios_files=[("ios/main.ios.jsbundle", payload, "application/javascript")],
    )

    with TestClient(app) as client:
        pub = client.post(
            "/admin/publish",
            headers={"X-Publish-Secret": settings.publish_secret},
            data={"manifest": json.dumps(manifest)},
            files=[("files", ("main.ios.jsbundle", payload, "application/javascript"))],
        )
        assert pub.status_code == 200

        pkg_url = f"/updates/packages/sha256/{payload_sha}/main.ios.jsbundle"

        assert client.get(pkg_url).status_code == 401

        full = client.get(pkg_url, headers={"X-Auth-Token": settings.app_token})
        assert full.status_code == 200
        assert full.headers["accept-ranges"] == "bytes"
        assert full.headers["x-content-sha256"] == payload_sha
        assert "etag" in full.headers
        assert full.headers["content-type"].startswith("application/javascript")
        assert full.content == payload

        part1 = client.get(
            pkg_url,
            headers={"X-Auth-Token": settings.app_token, "Range": "bytes=0-1023"},
        )
        assert part1.status_code == 206
        assert part1.headers["content-range"] == "bytes 0-1023/4096"
        assert part1.headers["content-length"] == "1024"
        assert part1.headers["accept-ranges"] == "bytes"
        assert part1.headers["x-content-sha256"] == payload_sha

        part2 = client.get(
            pkg_url,
            params={"token": settings.app_token},
            headers={"Range": "bytes=1024-"},
        )
        assert part2.status_code == 206
        assert part2.headers["content-range"] == "bytes 1024-4095/4096"
        assert part2.headers["content-length"] == "3072"

        assembled = part1.content + part2.content
        assert assembled == payload
        assert _sha256_hex(assembled) == payload_sha

        suffix = client.get(
            pkg_url,
            headers={"X-Auth-Token": settings.app_token, "Range": "bytes=-512"},
        )
        assert suffix.status_code == 206
        assert suffix.headers["content-range"] == "bytes 3584-4095/4096"
        assert suffix.content == payload[-512:]

        bad_range = client.get(
            pkg_url,
            headers={"X-Auth-Token": settings.app_token, "Range": "bytes=99999-"},
        )
        assert bad_range.status_code == 416
        assert bad_range.headers["content-range"] == "bytes */4096"

        multi_range = client.get(
            pkg_url,
            headers={"X-Auth-Token": settings.app_token, "Range": "bytes=0-10,20-30"},
        )
        assert multi_range.status_code == 416
        assert multi_range.headers["content-range"] == "bytes */4096"

        traversal = client.get(
            "/updates/packages/sha256/not_a_valid_sha256_digest/main.ios.jsbundle",
            headers={"X-Auth-Token": settings.app_token},
        )
        assert traversal.status_code == 400

    # Verify parse_byte_range & >64 KiB multi-chunk streaming directly
    assert parse_byte_range("bytes=0-1023", 4096) == (0, 1023)
    assert parse_byte_range("bytes=1024-", 4096) == (1024, 4095)
    assert parse_byte_range("bytes=-512", 4096) == (3584, 4095)
    with pytest.raises(ValueError):
        parse_byte_range("bytes=0-1,2-3", 4096)
    with pytest.raises(ValueError):
        parse_byte_range("bytes=5000-", 4096)

    large_data = bytes((i * 19) % 256 for i in range(150_000))
    large_sha = _sha256_hex(large_data)
    large_manifest = _make_manifest(
        "1.0.2",
        3,
        ios_files=[("ios/large.jsbundle", large_data, "application/javascript")],
    )
    with TestClient(app) as client:
        assert (
            client.post(
                "/admin/publish",
                headers={"X-Publish-Secret": settings.publish_secret},
                data={"manifest": json.dumps(large_manifest)},
                files=[("files", ("large.jsbundle", large_data, "application/javascript"))],
            ).status_code
            == 200
        )
        large_url = f"/updates/packages/sha256/{large_sha}/large.jsbundle"
        r_chunk1 = client.get(
            large_url,
            headers={"Authorization": f"Bearer {settings.app_token}", "Range": "bytes=0-69999"},
        )
        r_chunk2 = client.get(
            large_url,
            headers={"Authorization": f"Bearer {settings.app_token}", "Range": "bytes=70000-"},
        )
        assert r_chunk1.status_code == 206
        assert r_chunk2.status_code == 206
        assert r_chunk1.content + r_chunk2.content == large_data
        assert _sha256_hex(r_chunk1.content + r_chunk2.content) == large_sha

    large_file = tmp_path / "large.bin"
    large_file.write_bytes(large_data)
    resp = build_range_response(large_file, "bytes=1000-149999", "application/octet-stream", large_sha)
    assert resp.status_code == 206
    assert resp.headers["content-range"] == "bytes 1000-149999/150000"


def test_websocket_receives_update_available_on_publish(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    app, settings, hub = _create_test_app(tmp_path, monkeypatch)
    v1_bytes = b"console.log('v1.0.0');"
    v2_bytes = b"console.log('v1.0.1');"
    m1 = _make_manifest(
        "1.0.0",
        1,
        ios_files=[("ios/main.ios.jsbundle", v1_bytes, "application/javascript")],
    )
    m2 = _make_manifest(
        "1.0.1",
        2,
        ios_files=[("ios/main.ios.jsbundle", v2_bytes, "application/javascript")],
    )

    with TestClient(app) as client:
        # Unauthorized WebSocket connections close with 1008
        for bad_url in ("/updates/ws", "/updates/ws?token=wrong-token"):
            with pytest.raises(WebSocketDisconnect) as exc_info:
                with client.websocket_connect(bad_url):
                    pass
            assert exc_info.value.code == 1008

        # Publish initial v1.0.0
        assert (
            client.post(
                "/admin/publish",
                headers={"X-Publish-Secret": settings.publish_secret},
                data={"manifest": json.dumps(m1)},
                files=[("files", ("main.ios.jsbundle", v1_bytes, "application/javascript"))],
            ).status_code
            == 200
        )

        with client.websocket_connect(f"/updates/ws?token={settings.app_token}") as ws:
            connected = ws.receive_json()
            assert connected["type"] == "CONNECTED"
            assert connected["currentVersion"] == "1.0.0"
            assert connected["connectedClients"] >= 1
            assert isinstance(connected["serverTime"], str)

            ws.send_text("ping")
            pong1 = ws.receive_json()
            assert pong1["type"] == "PONG"

            ws.send_json({"type": "PING"})
            pong2 = ws.receive_json()
            assert pong2["type"] == "PONG"

            pub2 = client.post(
                "/admin/publish",
                headers={"X-Publish-Secret": settings.publish_secret},
                data={"manifest": json.dumps(m2)},
                files=[("files", ("main.ios.jsbundle", v2_bytes, "application/javascript"))],
            )
            assert pub2.status_code == 200
            assert pub2.json()["notifiedClients"] >= 1

            update_msg = ws.receive_json()
            assert update_msg["type"] == "UPDATE_AVAILABLE"
            assert update_msg["version"] == "1.0.1"
            assert update_msg["buildNumber"] == 2
            assert update_msg["releaseHash"] == m2["releaseHash"]
            assert isinstance(update_msg["timestamp"], str)

        assert hub.connected_count == 0


def test_sse_events_and_hub_prunes_dead_connections(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    app, settings, hub = _create_test_app(tmp_path, monkeypatch)

    with TestClient(app) as client:
        assert client.get("/updates/events").status_code == 401
        assert client.get("/updates/events?token=invalid").status_code == 401

        with client.stream(
            "GET",
            "/updates/events",
            params={"token": settings.app_token},
        ) as stream_resp:
            assert stream_resp.status_code == 200
            assert stream_resp.headers["content-type"].startswith("text/event-stream")
            first_event: dict[str, Any] | None = None
            for line in stream_resp.iter_lines():
                if line.startswith("data: "):
                    first_event = json.loads(line[len("data: "):])
                    break
            assert first_event is not None
            assert first_event["type"] == "CONNECTED"
            assert first_event["currentVersion"] is None

    assert hub.connected_count == 0

    async def _exercise_hub() -> None:
        class _BrokenOnBroadcastWs:
            async def accept(self) -> None:
                return None

            async def send_json(self, data: dict[str, Any]) -> None:
                if data.get("type") == "UPDATE_AVAILABLE":
                    raise RuntimeError("socket closed")

        dead_ws = _BrokenOnBroadcastWs()
        await hub.connect_ws(dead_ws, current_version="1.0.0")  # type: ignore[arg-type]
        sse_iter = hub.subscribe_sse()
        connected_line = await anext(sse_iter)
        assert connected_line.startswith("data: ")
        assert json.loads(connected_line[len("data: "):])["type"] == "CONNECTED"

        assert hub.connected_count == 2
        delivered = await hub.broadcast_update("1.0.1", 2, "a" * 64)
        assert delivered == 1
        assert hub.connected_count == 1

        update_line = await anext(sse_iter)
        payload = json.loads(update_line[len("data: "):])
        assert payload["type"] == "UPDATE_AVAILABLE"
        assert payload["version"] == "1.0.1"
        assert payload["buildNumber"] == 2
        assert payload["releaseHash"] == "a" * 64

        await sse_iter.aclose()  # type: ignore[attr-defined]
        assert hub.connected_count == 0

        # Closing an SSE subscription before consuming any event must also clean up
        unstarted_iter = hub.subscribe_sse()
        assert hub.connected_count == 1
        await unstarted_iter.aclose()  # type: ignore[attr-defined]
        assert hub.connected_count == 0

    asyncio.run(_exercise_hub())


def test_manifest_accepts_publish_secret_and_rejects_bad_secret(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    app, settings, _ = _create_test_app(tmp_path, monkeypatch)
    ios_bytes = b"console.log('publish secret manifest auth');\n"
    manifest = _make_manifest(
        "1.0.0",
        1,
        ios_files=[("ios/main.ios.jsbundle", ios_bytes, "application/javascript")],
    )

    with TestClient(app) as client:
        assert (
            client.get(
                "/updates/manifest.json",
                headers={"X-Publish-Secret": settings.publish_secret},
            ).status_code
            == 404
        )
        assert client.get("/updates/manifest.json").status_code == 401
        assert (
            client.get(
                "/updates/manifest.json",
                headers={"X-Publish-Secret": "wrong-publish-secret"},
            ).status_code
            == 401
        )
        assert (
            client.get(
                "/updates/manifest.json",
                headers={"X-Publish-Secret": settings.app_token},
            ).status_code
            == 401
        )
        assert (
            client.get(
                "/updates/manifest.json",
                headers={"X-Publish-Secret": ""},
            ).status_code
            == 401
        )

        pub = client.post(
            "/admin/publish",
            headers={"X-Publish-Secret": settings.publish_secret},
            data={"manifest": json.dumps(manifest)},
            files=[("files", ("main.ios.jsbundle", ios_bytes, "application/javascript"))],
        )
        assert pub.status_code == 200

        resp = client.get(
            "/updates/manifest.json",
            headers={"X-Publish-Secret": settings.publish_secret},
        )
        assert resp.status_code == 200
        assert "no-store" in resp.headers["cache-control"].lower()
        assert resp.json()["version"] == "1.0.0"
        assert resp.json()["buildNumber"] == 1

        # Reject wrong publish secret even after release exists
        assert (
            client.get(
                "/updates/manifest.json",
                headers={"X-Publish-Secret": "invalid"},
            ).status_code
            == 401
        )
