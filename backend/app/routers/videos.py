import tempfile
from pathlib import Path
from typing import Annotated

from fastapi import APIRouter, Depends, HTTPException, Request, UploadFile
from fastapi.concurrency import run_in_threadpool
from sqlalchemy import select, update
from sqlalchemy.orm import Session

from ..auth import require_owner
from ..db import get_db
from ..models import ProcessingJob, Video, new_slug
from ..schemas import (
    Finalize,
    MatchOut,
    NewVideo,
    NewVideoOut,
    PartOut,
    Rename,
    SearchResultOut,
    UploadOut,
    VideoOut,
)
from ..search import search_videos
from ..storage.base import StorageBackend

router = APIRouter(prefix="/api/videos", dependencies=[Depends(require_owner)])

Db = Annotated[Session, Depends(get_db)]


def get_storage(request: Request) -> StorageBackend:
    return request.app.state.storage


Storage = Annotated[StorageBackend, Depends(get_storage)]


def get_video(video_id: str, db: Db) -> Video:
    video = db.get(Video, video_id)
    if video is None or video.status == "expired":
        raise HTTPException(404, "Video not found")
    return video


CurrentVideo = Annotated[Video, Depends(get_video)]


def video_out(video: Video, storage: StorageBackend) -> VideoOut:
    out = VideoOut.model_validate(video)
    if video.status == "ready":
        out.thumbnail_url = storage.media_url(video.thumb_key)
    return out


@router.get("")
def list_videos(db: Db, storage: Storage) -> list[VideoOut]:
    newest_first = select(Video).order_by(Video.created_at.desc())
    videos = db.scalars(newest_first.where(Video.status != "expired"))
    return [video_out(video, storage) for video in videos]


@router.get("/search")
def search(q: str, db: Db, storage: Storage) -> list[SearchResultOut]:
    return [
        SearchResultOut(
            video=video_out(result.video, storage),
            title_parts=[PartOut.model_validate(p) for p in result.title_parts],
            matches=[MatchOut.model_validate(m) for m in result.matches],
        )
        for result in search_videos(db, q)
    ]


@router.get("/{video_id}")
def read_video(video: CurrentVideo, storage: Storage) -> VideoOut:
    return video_out(video, storage)


@router.post("", status_code=201)
def create_video(body: NewVideo, db: Db, storage: Storage) -> NewVideoOut:
    video = Video(title=body.title, mime_type=body.content_type)
    db.add(video)
    db.commit()
    target = storage.create_upload(video.id, video.raw_key, body.content_type)
    return NewVideoOut(video=video_out(video, storage), upload=UploadOut.model_validate(target))


@router.post("/{video_id}/upload", status_code=204)
async def upload_recording(
    video: CurrentVideo, request: Request, db: Db, storage: Storage
) -> None:
    """Local storage mode only; in S3 mode the browser uploads straight to the bucket."""
    settings = request.app.state.settings
    if settings.storage_mode != "local":
        raise HTTPException(404, "Uploads go directly to object storage")
    if video.status != "uploading":
        raise HTTPException(409, "This video was already uploaded")
    limit = settings.max_upload_mb * 1024 * 1024
    too_large = HTTPException(413, f"Recordings can be at most {settings.max_upload_mb} MB")
    if int(request.headers.get("content-length", 0)) > limit + 10_000:  # allow for form overhead
        raise too_large

    # Parsed here rather than declared as a parameter: FastAPI reads declared form fields before
    # it runs dependencies, which would let anonymous callers fill the disk.
    async with request.form(max_files=1) as form:
        file = form.get("file")
        if not hasattr(file, "read"):
            raise HTTPException(422, "Send the recording as form field `file`")
        if (file.size or 0) > limit:
            raise too_large
        await run_in_threadpool(_store_upload, file, storage, video, settings.data_dir / "uploads")
    if db.scalar(select(Video.status).where(Video.id == video.id)) in (None, "expired"):
        # Removed while the file was still arriving, so nothing else would ever delete it.
        storage.delete(video.raw_key)
        raise HTTPException(404, "This video was removed during the upload")


def _store_upload(file: UploadFile, storage: StorageBackend, video: Video, folder: Path) -> None:
    folder.mkdir(parents=True, exist_ok=True)
    with tempfile.NamedTemporaryFile(dir=folder, delete=False) as temp:
        path = Path(temp.name)
        try:
            while block := file.file.read(1024 * 1024):
                temp.write(block)
            temp.flush()
            storage.put_file(video.raw_key, path, video.mime_type)
        finally:
            path.unlink(missing_ok=True)


def _queue(request: Request, db: Session, video: Video, kind: str, *expected, **values) -> bool:
    """Add a job if the video is still in the expected state: once, even if two requests race."""
    moved = db.execute(
        update(Video)
        .where(Video.id == video.id, *expected)
        .values(transcript_status="pending", transcript_error=None, **values)
    ).rowcount
    if moved:
        db.add(ProcessingJob(video_id=video.id, kind=kind))
    db.commit()
    db.refresh(video)
    if moved:
        request.app.state.worker.notify()
    return bool(moved)


@router.post("/{video_id}/finalize", status_code=202)
def finalize(
    body: Finalize, video: CurrentVideo, request: Request, db: Db, storage: Storage
) -> VideoOut:
    if video.status == "uploading":
        size = storage.size(video.raw_key)
        if not size:
            raise HTTPException(409, "The recording has not been uploaded yet")
        if size > request.app.state.settings.max_upload_mb * 1024 * 1024:
            storage.delete(video.raw_key)
            raise HTTPException(413, "The recording is larger than MAX_UPLOAD_MB")
        changes = body.model_dump() | {"status": "processing"}
        _queue(request, db, video, "process", Video.status == "uploading", **changes)
    return video_out(video, storage)


@router.post("/{video_id}/retry", status_code=202)
def retry(video: CurrentVideo, request: Request, db: Db, storage: Storage) -> VideoOut:
    """Transcribe a finished video again, or process a failed one from its original recording."""
    if video.status == "ready":
        # The MP4 is fine, so it stays online while only the transcript is redone.
        idle = (Video.status == "ready", Video.transcript_status != "pending")
        queued = _queue(request, db, video, "transcribe", *idle)
    else:
        changes = {"status": "processing", "error": None}
        queued = _queue(request, db, video, "process", Video.status == "failed", **changes)
    if not queued:
        raise HTTPException(409, "This video is still being worked on")
    return video_out(video, storage)


@router.patch("/{video_id}")
def rename(body: Rename, video: CurrentVideo, db: Db, storage: Storage) -> VideoOut:
    video.title = body.title
    db.commit()
    return video_out(video, storage)


@router.post("/{video_id}/regenerate-slug")
def regenerate_slug(video: CurrentVideo, db: Db, storage: Storage) -> VideoOut:
    video.slug = new_slug()
    db.commit()
    return video_out(video, storage)


@router.delete("/{video_id}", status_code=204)
def delete_video(video: CurrentVideo, db: Db, storage: Storage) -> None:
    keys = video.storage_keys
    for key in keys:
        storage.delete(key)
    was_processing = video.status == "processing"
    db.delete(video)
    db.commit()
    if was_processing:
        # The worker may have stored its output between the two steps above.
        for key in keys:
            storage.delete(key)
