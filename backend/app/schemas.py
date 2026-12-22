from datetime import UTC, datetime
from typing import Annotated

from pydantic import AfterValidator, BaseModel, ConfigDict, Field, StringConstraints, model_validator

Title = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=200)]
# Stored as naive UTC; marking it as UTC makes the browser convert it to local time.
UtcDatetime = Annotated[datetime, AfterValidator(lambda value: value.replace(tzinfo=UTC))]


class Login(BaseModel):
    password: str


class NewVideo(BaseModel):
    title: Title
    content_type: str = Field(pattern=r"^video/(webm|mp4)(;.*)?$", max_length=100)


class Finalize(BaseModel):
    trim_start_sec: float | None = Field(None, ge=0)
    trim_end_sec: float | None = Field(None, gt=0)

    @model_validator(mode="after")
    def end_after_start(self) -> "Finalize":
        if self.trim_end_sec is not None and self.trim_end_sec <= (self.trim_start_sec or 0):
            raise ValueError("trim_end_sec must be after trim_start_sec")
        return self


class Rename(BaseModel):
    title: Title


class _FromObject(BaseModel):
    model_config = ConfigDict(from_attributes=True)


class VideoOut(_FromObject):
    id: str
    slug: str
    title: str
    status: str
    error: str | None
    transcript_status: str
    transcript_error: str | None
    created_at: UtcDatetime
    duration_sec: float | None
    width: int | None
    height: int | None
    size_bytes: int | None
    view_count: int
    thumbnail_url: str | None = None


class UploadOut(_FromObject):
    method: str
    url: str
    headers: dict[str, str]


class NewVideoOut(BaseModel):
    video: VideoOut
    upload: UploadOut


class PartOut(_FromObject):
    text: str
    hit: bool


class MatchOut(_FromObject):
    start_sec: float
    parts: list[PartOut]


class SearchResultOut(BaseModel):
    video: VideoOut
    title_parts: list[PartOut]
    matches: list[MatchOut]


class SegmentOut(_FromObject):
    start_sec: float
    end_sec: float
    text: str


class ShareOut(BaseModel):
    """What anyone with the link can see. Leaves out error details on purpose."""

    title: str
    status: str
    transcript_status: str
    created_at: UtcDatetime
    duration_sec: float | None
    width: int | None
    height: int | None
    view_count: int
    video_url: str | None = None
    download_url: str | None = None
    thumbnail_url: str | None = None
    segments: list[SegmentOut] = []
