from __future__ import annotations

from pathlib import Path

from fastapi import FastAPI
from fastapi.middleware.cors import CORSMiddleware

from app.config import load_settings
from app.database import Database
from app.finance import create_finance_router
from app.ocr import create_ocr_router
from app.updates import UpdateBroadcastHub, create_updates_router

APP_VERSION = "1.0.0"


def create_app(data_dir: Path | None = None) -> FastAPI:
    """Create and configure the self-hosted KartPilot FastAPI application."""
    settings = load_settings(data_dir=data_dir)
    db = Database(settings.db_path)
    db.init_schema()
    hub = UpdateBroadcastHub()

    application = FastAPI(
        title="KartPilot Server",
        version=APP_VERSION,
        description="Self-hosted credit card OCR, payment planner, and live-update server",
    )
    application.state.settings = settings
    application.state.db = db
    application.state.hub = hub

    application.add_middleware(
        CORSMiddleware,
        allow_origins=["*"],
        allow_credentials=False,
        allow_methods=["*"],
        allow_headers=[
            "*",
            "X-Auth-Token",
            "X-Publish-Secret",
            "Authorization",
            "Range",
            "Content-Type",
        ],
        expose_headers=[
            "Content-Range",
            "Accept-Ranges",
            "X-Content-SHA256",
            "ETag",
            "Content-Length",
        ],
    )

    @application.get("/health")
    def health() -> dict[str, str]:
        return {
            "status": "ok",
            "service": "kartpilot-server",
            "version": APP_VERSION,
        }

    application.include_router(create_updates_router(settings, hub))
    application.include_router(create_ocr_router(db, settings))
    application.include_router(create_finance_router(db, settings))
    return application


def get_app() -> FastAPI:
    """Factory entrypoint returning a configured FastAPI instance."""
    return create_app()


if __name__ == "__main__":
    import uvicorn

    app = create_app()
    runtime_settings = app.state.settings
    uvicorn.run(
        app,
        host=runtime_settings.host,
        port=runtime_settings.port,
    )
