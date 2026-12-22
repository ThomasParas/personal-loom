from dataclasses import dataclass, field
from pathlib import Path
from typing import Literal, Protocol
from urllib.parse import quote


@dataclass
class UploadTarget:
    """Where the browser should send the recording.

    PUT means the raw bytes (presigned S3/R2 URL); POST means multipart form field `file`.
    """

    method: Literal["PUT", "POST"]
    url: str
    headers: dict[str, str] = field(default_factory=dict)


class StorageBackend(Protocol):
    def create_upload(self, video_id: str, key: str, content_type: str) -> UploadTarget: ...

    def size(self, key: str) -> int | None:
        """Size in bytes, or None when the object does not exist."""

    def materialize(self, key: str, workdir: Path) -> Path:
        """A local path to the object for FFmpeg to read. Callers must not modify the file."""

    def put_file(self, key: str, source: Path, content_type: str) -> None:
        """Store a local file. The source may be moved."""

    def media_url(self, key: str, download_name: str | None = None) -> str: ...

    def delete(self, key: str) -> None:
        """Delete the object. A missing object is not an error."""


def attachment(filename: str) -> str:
    """Content-Disposition value with an ASCII fallback for old clients (RFC 6266)."""
    ascii_name = filename.encode("ascii", "ignore").decode().replace('"', "").replace("\\", "")
    return f"attachment; filename=\"{ascii_name}\"; filename*=UTF-8''{quote(filename)}"
