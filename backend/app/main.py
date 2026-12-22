"""Start with: uvicorn --factory app.main:create_app

Run a single process. The job worker lives inside it, and login throttling is kept in memory.
"""

import hashlib
import hmac
import logging
import shutil
from contextlib import asynccontextmanager

from fastapi import FastAPI

from .auth import Auth, load_secret_key
from .config import Settings
from .db import open_database
from .routers import auth, share, videos
from .storage import local
from .storage.s3 import S3Storage
from .worker.pipeline import Worker
from .worker.transcribe import Transcriber, build_transcriber


def create_app(
    settings: Settings | None = None,
    *,
    transcriber: Transcriber | None = None,
    start_worker: bool = True,
) -> FastAPI:
    logging.basicConfig(level=logging.INFO, format="%(levelname)s %(name)s: %(message)s")
    settings = settings or Settings()
    secret_key = load_secret_key(settings)
    engine, sessions = open_database(settings.data_dir / "loom.db")

    if settings.storage_mode == "s3":
        storage = S3Storage(settings)
    else:
        media_key = hmac.new(secret_key, b"media", hashlib.sha256).digest()
        storage = local.LocalStorage(settings.storage_dir, media_key, settings.media_url_ttl_sec)

    # Uploads that were still arriving when the server stopped. The browser sends them again.
    shutil.rmtree(settings.data_dir / "uploads", ignore_errors=True)
    worker = Worker(
        sessions,
        storage,
        transcriber or build_transcriber(settings),
        settings.data_dir.resolve() / "tmp",
    )

    @asynccontextmanager
    async def lifespan(_app: FastAPI):
        if start_worker:
            worker.start()
        yield
        if start_worker:
            worker.stop()

    app = FastAPI(title="Personal Loom", lifespan=lifespan, docs_url=None, redoc_url=None)
    app.state.settings = settings
    app.state.sessions = sessions
    app.state.storage = storage
    app.state.worker = worker
    app.state.auth = Auth(settings, secret_key)

    app.include_router(auth.router)
    app.include_router(videos.router)
    app.include_router(share.router)
    if settings.storage_mode == "local":
        app.include_router(local.router)

    @app.get("/api/health")
    def health() -> dict[str, str]:
        return {"status": "ok"}

    return app
