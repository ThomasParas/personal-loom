import secrets
import uuid
from datetime import UTC, datetime

from sqlalchemy import ForeignKey, String
from sqlalchemy.orm import DeclarativeBase, Mapped, mapped_column, relationship


def new_id() -> str:
    return uuid.uuid4().hex


def new_slug() -> str:
    return secrets.token_urlsafe(9)  # 12 characters, 72 bits


def utcnow() -> datetime:
    # SQLite stores no timezone, so every datetime in the database is naive UTC.
    return datetime.now(UTC).replace(tzinfo=None)


class Base(DeclarativeBase):
    pass


class Video(Base):
    __tablename__ = "videos"

    id: Mapped[str] = mapped_column(String(32), primary_key=True, default=new_id)
    slug: Mapped[str] = mapped_column(String(32), unique=True, default=new_slug)
    title: Mapped[str]
    status: Mapped[str] = mapped_column(default="uploading")  # uploading|processing|ready|failed
    # and "expired": an abandoned upload whose files are being removed. The API hides these.
    error: Mapped[str | None]
    # Separate from status: a video is watchable before, and even without, its transcript.
    transcript_status: Mapped[str] = mapped_column(default="pending")  # pending|ready|skipped|failed
    transcript_error: Mapped[str | None]
    created_at: Mapped[datetime] = mapped_column(default=utcnow, index=True)

    mime_type: Mapped[str]
    trim_start_sec: Mapped[float | None]
    trim_end_sec: Mapped[float | None]
    duration_sec: Mapped[float | None]
    width: Mapped[int | None]
    height: Mapped[int | None]
    size_bytes: Mapped[int | None]
    view_count: Mapped[int] = mapped_column(default=0)

    segments: Mapped[list["TranscriptSegment"]] = relationship(
        order_by="TranscriptSegment.start_sec", cascade="all, delete-orphan", passive_deletes=True
    )
    chapters: Mapped[list["Chapter"]] = relationship(
        order_by="Chapter.start_sec", cascade="all, delete-orphan", passive_deletes=True
    )

    # Storage keys follow from the id, so cleanup never depends on what was recorded in the row.
    @property
    def raw_key(self) -> str:
        return f"videos/{self.id}/source.{'mp4' if 'mp4' in self.mime_type else 'webm'}"

    @property
    def mp4_key(self) -> str:
        return f"videos/{self.id}/video.mp4"

    @property
    def thumb_key(self) -> str:
        return f"videos/{self.id}/thumb.jpg"

    @property
    def storage_keys(self) -> list[str]:
        return [self.raw_key, self.mp4_key, self.thumb_key]


class TranscriptSegment(Base):
    __tablename__ = "transcript_segments"

    id: Mapped[int] = mapped_column(primary_key=True)
    video_id: Mapped[str] = mapped_column(ForeignKey("videos.id", ondelete="CASCADE"), index=True)
    start_sec: Mapped[float]
    end_sec: Mapped[float]
    text: Mapped[str]


class Chapter(Base):
    __tablename__ = "chapters"

    id: Mapped[int] = mapped_column(primary_key=True)
    video_id: Mapped[str] = mapped_column(ForeignKey("videos.id", ondelete="CASCADE"), index=True)
    start_sec: Mapped[float]
    title: Mapped[str]


class ProcessingJob(Base):
    __tablename__ = "processing_jobs"

    id: Mapped[int] = mapped_column(primary_key=True)
    video_id: Mapped[str] = mapped_column(ForeignKey("videos.id", ondelete="CASCADE"), index=True)
    kind: Mapped[str] = mapped_column(default="process")  # process|transcribe
    status: Mapped[str] = mapped_column(default="queued", index=True)  # queued|running|done|failed
    attempts: Mapped[int] = mapped_column(default=0)
    error: Mapped[str | None]
    created_at: Mapped[datetime] = mapped_column(default=utcnow)
    finished_at: Mapped[datetime | None]
