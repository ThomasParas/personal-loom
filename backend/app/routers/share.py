from typing import Annotated

from fastapi import APIRouter, Depends, HTTPException
from sqlalchemy import select, update

from ..models import Video
from ..schemas import SegmentOut, ShareOut
from .videos import Db, Storage

router = APIRouter(prefix="/api/share/{slug}")


def get_shared(slug: str, db: Db) -> Video:
    video = db.scalar(select(Video).where(Video.slug == slug, Video.status != "expired"))
    if video is None:
        raise HTTPException(404, "This link does not work. It may have been replaced or deleted.")
    return video


SharedVideo = Annotated[Video, Depends(get_shared)]


@router.get("")
def read_shared(video: SharedVideo, storage: Storage) -> ShareOut:
    out = ShareOut(
        title=video.title,
        status=video.status,
        transcript_status=video.transcript_status,
        created_at=video.created_at,
        duration_sec=video.duration_sec,
        width=video.width,
        height=video.height,
        view_count=video.view_count,
    )
    if video.status == "ready":
        filename = "".join(c for c in video.title if c.isprintable() and c not in '/\\:*?"<>|')
        out.video_url = storage.media_url(video.mp4_key)
        out.download_url = storage.media_url(video.mp4_key, f"{filename.strip() or 'video'}.mp4")
        out.thumbnail_url = storage.media_url(video.thumb_key)
        out.segments = [SegmentOut.model_validate(s) for s in video.segments]
    return out


@router.post("/view")
def count_view(video: SharedVideo, db: Db) -> dict[str, int]:
    count = db.scalar(
        update(Video)
        .where(Video.id == video.id)
        .values(view_count=Video.view_count + 1)
        .returning(Video.view_count)
    )
    db.commit()
    return {"view_count": count}
