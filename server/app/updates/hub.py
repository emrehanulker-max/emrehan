from __future__ import annotations

import asyncio
import json
from collections.abc import AsyncIterator
from datetime import datetime, timezone
from typing import Any

from fastapi import WebSocket

_SSE_QUEUE_MAXSIZE = 128
_SSE_KEEPALIVE_SECONDS = 25.0


def utc_now_iso() -> str:
    """Return the current UTC timestamp in ISO-8601 `Z` notation."""
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def _format_sse_data(payload: dict[str, Any]) -> str:
    serialized = json.dumps(payload, separators=(",", ":"), ensure_ascii=False)
    return f"data: {serialized}\n\n"


class _SseSubscription(AsyncIterator[str]):
    """Async iterator for one SSE subscriber with eager registration & deterministic cleanup."""

    def __init__(self, hub: UpdateBroadcastHub, queue: asyncio.Queue[str]) -> None:
        self._hub = hub
        self._queue = queue
        self._closed = False

    def __aiter__(self) -> _SseSubscription:
        return self

    async def __anext__(self) -> str:
        if self._closed:
            raise StopAsyncIteration
        try:
            while not self._closed:
                try:
                    return await asyncio.wait_for(
                        self._queue.get(), timeout=_SSE_KEEPALIVE_SECONDS
                    )
                except TimeoutError:
                    return ": keepalive\n\n"
        except asyncio.CancelledError:
            self.close_sync()
            raise
        raise StopAsyncIteration

    def close_sync(self) -> None:
        """Idempotently unregister this subscriber queue from the hub."""
        if not self._closed:
            self._closed = True
            self._hub._remove_sse_queue(self._queue)

    async def aclose(self) -> None:
        """Close the SSE subscription and remove it from the hub."""
        self.close_sync()


class UpdateBroadcastHub:
    """In-memory broadcast hub pushing live-update events to WebSocket & SSE clients."""

    def __init__(self) -> None:
        self._websockets: set[WebSocket] = set()
        self._sse_subscribers: set[asyncio.Queue[str]] = set()

    @property
    def connected_count(self) -> int:
        """Total number of currently attached WebSocket and SSE clients."""
        return len(self._websockets) + len(self._sse_subscribers)

    def _remove_sse_queue(self, queue: asyncio.Queue[str]) -> None:
        self._sse_subscribers.discard(queue)

    def _build_connected_payload(self, current_version: str | None) -> dict[str, Any]:
        return {
            "type": "CONNECTED",
            "serverTime": utc_now_iso(),
            "currentVersion": current_version,
            "connectedClients": self.connected_count,
        }

    async def connect_ws(
        self,
        websocket: WebSocket,
        current_version: str | None = None,
    ) -> None:
        """Accept a WebSocket client, track it, and immediately send `CONNECTED`."""
        await websocket.accept()
        self._websockets.add(websocket)
        try:
            await websocket.send_json(self._build_connected_payload(current_version))
        except Exception:
            self._websockets.discard(websocket)
            raise

    def disconnect_ws(self, websocket: WebSocket) -> None:
        """Remove a WebSocket client from the active broadcast set."""
        self._websockets.discard(websocket)

    def subscribe_sse(self, current_version: str | None = None) -> AsyncIterator[str]:
        """Register an SSE subscriber queue and yield `CONNECTED` plus live events."""
        queue: asyncio.Queue[str] = asyncio.Queue(maxsize=_SSE_QUEUE_MAXSIZE)
        self._sse_subscribers.add(queue)
        queue.put_nowait(_format_sse_data(self._build_connected_payload(current_version)))
        return _SseSubscription(self, queue)

    async def broadcast_update(
        self,
        version: str,
        build_number: int,
        release_hash: str,
    ) -> int:
        """Broadcast `UPDATE_AVAILABLE` to all live clients and prune dead ones."""
        payload = {
            "type": "UPDATE_AVAILABLE",
            "version": version,
            "buildNumber": build_number,
            "releaseHash": release_hash,
            "timestamp": utc_now_iso(),
        }
        delivered = 0

        for websocket in list(self._websockets):
            try:
                await websocket.send_json(payload)
                delivered += 1
            except Exception:
                self._websockets.discard(websocket)

        sse_frame = _format_sse_data(payload)
        for queue in list(self._sse_subscribers):
            try:
                queue.put_nowait(sse_frame)
                delivered += 1
            except asyncio.QueueFull:
                self._sse_subscribers.discard(queue)

        return delivered
