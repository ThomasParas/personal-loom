import hashlib
import hmac
import shutil
import time
from pathlib import Path
from urllib.parse import quote, urlencode

from fastapi import APIRouter, HTTPException, Request
from fastapi.responses import FileResponse

from .base import UploadTarget, attachment

CONTENT_TYPES = {".mp4": "video/mp4", ".jpg": "image/jpeg", ".webm": "video/webm"}


class LocalStorage:
    def __init__(self, root: Path, signing_key: bytes, url_ttl: int) -> None:
        self.root = root.resolve()
        self.root.mkdir(parents=True, exist_ok=True)
        self._signing_key = signing_key
        self._url_ttl = url_ttl

    def path(self, key: str) -> Path:
        path = (self.root / key).resolve()
        if not path.is_relative_to(self.root) or path == self.root:
            raise ValueError(f"Invalid storage key: {key}")
        return path

    def create_upload(self, video_id: str, key: str, content_type: str) -> UploadTarget:
        return UploadTarget("POST", f"/api/videos/{video_id}/upload")

    def size(self, key: str) -> int | None:
        path = self.path(key)
        return path.stat().st_size if path.is_file() else None

    def materialize(self, key: str, workdir: Path) -> Path:
        return self.path(key)

    def put_file(self, key: str, source: Path, content_type: str) -> None:
        destination = self.path(key)
        destination.parent.mkdir(parents=True, exist_ok=True)
        shutil.move(source, destination)

    def delete(self, key: str) -> None:
        path = self.path(key)
        path.unlink(missing_ok=True)
        try:
            path.parent.rmdir()  # tidy up, but only once the video's folder is empty
        except OSError:
            pass

    def _sign(self, key: str, expires: int, download_name: str) -> str:
        message = f"{key}\n{expires}\n{download_name}".encode()
        return hmac.new(self._signing_key, message, hashlib.sha256).hexdigest()

    def media_url(self, key: str, download_name: str | None = None) -> str:
        # Rounding the expiry to the hour keeps the URL identical between status polls, so the
        # browser can cache thumbnails instead of fetching them again each time.
        expires = (int(time.time()) // 3600 + 1) * 3600 + self._url_ttl
        params = {"exp": str(expires), "sig": self._sign(key, expires, download_name or "")}
        if download_name:
            params["download"] = download_name
        return f"/api/media/{quote(key)}?{urlencode(params)}"

    def verify(self, key: str, expires: int, signature: str, download_name: str) -> bool:
        expected = self._sign(key, expires, download_name)
        return hmac.compare_digest(expected.encode(), signature.encode()) and expires > time.time()


router = APIRouter()


@router.get("/api/media/{key:path}")
def serve_media(
    key: str, request: Request, exp: int = 0, sig: str = "", download: str = ""
) -> FileResponse:
    storage: LocalStorage = request.app.state.storage
    if not storage.verify(key, exp, sig, download):
        raise HTTPException(403, "This media link is invalid or has expired")
    path = storage.path(key)
    if not path.is_file():
        raise HTTPException(404, "File not found")
    headers = {"Cache-Control": "private, max-age=3600"}
    if download:
        headers["Content-Disposition"] = attachment(download)
    # FileResponse answers Range requests with 206, which is what makes scrubbing work.
    return FileResponse(path, media_type=CONTENT_TYPES.get(path.suffix), headers=headers)
