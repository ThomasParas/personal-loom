import logging
import shutil
import tempfile
import threading
import time
from datetime import timedelta
from pathlib import Path

from sqlalchemy import select, update
from sqlalchemy.orm import Session, sessionmaker

from ..models import ProcessingJob, TranscriptSegment, Video, utcnow
from ..storage.base import StorageBackend
from . import media
from .transcribe import Transcriber

log = logging.getLogger("loom.worker")

MAX_ATTEMPTS = 3
IDLE_POLL_SEC = 5
ABANDONED_AFTER = timedelta(hours=24)  # must be longer than an upload link stays valid
CLEANUP_INTERVAL_SEC = 3600
KINDS = ("process", "transcribe")


class VideoDeleted(Exception):
    """The owner deleted the video while it was being processed."""


class Worker:
    """Works through the processing_jobs table with one background thread per kind of job.

    Transcribing has its own thread so that a long one does not keep the next video from becoming
    watchable. Keeping the queue in SQLite means a restart loses nothing: unfinished jobs run again.
    """

    def __init__(
        self,
        sessions: sessionmaker[Session],
        storage: StorageBackend,
        transcriber: Transcriber | None,
        temp_dir: Path,
    ) -> None:
        self._sessions = sessions
        self._storage = storage
        self._transcriber = transcriber
        self._temp_dir = temp_dir
        # One each: a shared event could be cleared by one thread before the other has seen it.
        self._wake = {kind: threading.Event() for kind in KINDS}
        self._stopping = False
        shutil.rmtree(temp_dir, ignore_errors=True)  # left behind if the server was killed
        temp_dir.mkdir(parents=True)
        self._recover()

    # --- queue ---

    def start(self) -> None:
        for kind in KINDS:
            threading.Thread(
                target=self._loop, args=(kind,), name=f"loom-{kind}", daemon=True
            ).start()

    def stop(self) -> None:
        self._stopping = True
        self.notify()

    def notify(self) -> None:
        """Call after committing a new job so it starts right away."""
        for event in self._wake.values():
            event.set()

    def _loop(self, kind: str) -> None:
        next_cleanup = 0.0
        while not self._stopping:
            self._wake[kind].clear()
            try:
                self.run_pending(kind)
                if kind == "process" and time.monotonic() >= next_cleanup:
                    next_cleanup = time.monotonic() + CLEANUP_INTERVAL_SEC
                    self.remove_abandoned()
            except Exception:
                log.exception("Worker loop error; retrying shortly")
            self._wake[kind].wait(IDLE_POLL_SEC)

    def run_pending(self, *kinds: str) -> None:
        while not self._stopping and (job := self._claim(kinds or KINDS)):
            self._run(*job)

    def _recover(self) -> None:
        """Jobs still marked running were interrupted by a shutdown or crash."""
        with self._sessions.begin() as db:
            for job in db.scalars(select(ProcessingJob).where(ProcessingJob.status == "running")):
                if job.attempts < MAX_ATTEMPTS:
                    job.status = "queued"
                    continue
                job.status = "failed"
                job.error = "Processing was interrupted too many times"
                video = db.get(Video, job.video_id)
                if video and video.status == "processing":
                    video.status, video.error = "failed", job.error
                elif video and video.transcript_status == "pending":
                    video.transcript_status, video.transcript_error = "failed", job.error

    def remove_abandoned(self) -> None:
        """Remove uploads that were started but never finished."""
        with self._sessions.begin() as db:
            # Marked first, so that nobody can finish an upload while its files are being deleted.
            db.execute(
                update(Video)
                .where(Video.status == "uploading", Video.created_at < utcnow() - ABANDONED_AFTER)
                .values(status="expired")
            )
        with self._sessions() as db:
            for video in db.scalars(select(Video).where(Video.status == "expired")).all():
                # If this fails the row stays, and with it the only record of what to delete.
                for key in video.storage_keys:
                    self._storage.delete(key)
                db.delete(video)
                db.commit()
                log.info("Removed the abandoned upload %s", video.id)

    def _claim(self, kinds: tuple[str, ...]) -> tuple[int, str, str] | None:
        with self._sessions.begin() as db:
            job = db.scalar(
                select(ProcessingJob)
                .where(ProcessingJob.status == "queued", ProcessingJob.kind.in_(kinds))
                .order_by(ProcessingJob.id)
                .limit(1)
            )
            if job is None:
                return None
            job.status = "running"
            job.attempts += 1
            return job.id, job.video_id, job.kind

    def _run(self, job_id: int, video_id: str, kind: str) -> None:
        error: str | None = None
        try:
            if kind == "transcribe":
                self._transcribe(video_id)
            else:
                self._process(video_id)
        except VideoDeleted:
            log.info("Video %s was deleted during processing", video_id)
            return  # its job row went with it
        except Exception as exc:
            log.exception("Job %s for video %s failed", kind, video_id)
            error = str(exc) or type(exc).__name__
        with self._sessions.begin() as db:
            if error:
                failed = (
                    {"transcript_status": "failed", "transcript_error": error}
                    if kind == "transcribe"  # the video itself is still fine to watch
                    else {"status": "failed", "error": error}
                )
                db.execute(update(Video).where(Video.id == video_id).values(**failed))
            db.execute(
                update(ProcessingJob)
                .where(ProcessingJob.id == job_id)
                .values(status="failed" if error else "done", error=error, finished_at=utcnow())
            )

    # --- pipeline ---

    def _load(self, video_id: str) -> Video:
        with self._sessions() as db:
            video = db.get(Video, video_id)
        if video is None:
            raise VideoDeleted
        return video

    def _process(self, video_id: str) -> None:
        video = self._load(video_id)
        if video.status == "ready":
            return  # the server stopped between publishing it and closing the job
        with tempfile.TemporaryDirectory(dir=self._temp_dir) as folder:
            workdir = Path(folder)
            mp4, thumb = workdir / "out.mp4", workdir / "thumb.jpg"

            source = self._storage.materialize(video.raw_key, workdir)
            media.transcode(
                source, mp4, media.probe(source), video.trim_start_sec, video.trim_end_sec
            )
            result = media.probe(mp4)
            media.thumbnail(mp4, thumb, result.duration)
            size = mp4.stat().st_size

            self._storage.put_file(video.mp4_key, mp4, "video/mp4")
            self._storage.put_file(video.thumb_key, thumb, "image/jpeg")
            # Publish now. Transcribing can take minutes and nobody should wait for it to watch.
            wants_transcript = self._transcriber is not None and result.has_audio
            self._update(
                video,
                status="ready",
                error=None,
                duration_sec=result.duration,
                width=result.width,
                height=result.height,
                size_bytes=size,
                transcript_status="pending" if wants_transcript else "skipped",
                then_queue="transcribe" if wants_transcript else None,
            )
            if wants_transcript:
                self.notify()

    def _update(self, video: Video, then_queue: str | None = None, **values) -> None:
        with self._sessions.begin() as db:
            found = db.execute(update(Video).where(Video.id == video.id).values(**values)).rowcount
            if found and then_queue:
                # In the same transaction, so a crash cannot leave a video waiting for no job.
                db.add(ProcessingJob(video_id=video.id, kind=then_queue))
        if not found:
            # Deleted while we were working, so what we just stored is orphaned.
            for key in video.storage_keys:
                self._storage.delete(key)
            raise VideoDeleted

    def _transcribe(self, video_id: str) -> None:
        """Works from the finished MP4, which already has the trim applied."""
        video = self._load(video_id)
        with tempfile.TemporaryDirectory(dir=self._temp_dir) as folder:
            workdir = Path(folder)
            mp4 = self._storage.materialize(video.mp4_key, workdir)
            if self._transcriber is None or not media.probe(mp4).has_audio:
                self._update(video, transcript_status="skipped")
                return
            wav = workdir / "audio.wav"
            media.extract_audio(mp4, wav)
            segments = self._transcriber.transcribe(wav)
        with self._sessions.begin() as db:
            current = db.get(Video, video.id)
            if current is None:
                raise VideoDeleted
            # Assigning the list replaces any transcript from an earlier run.
            current.segments = [
                TranscriptSegment(start_sec=s.start, end_sec=s.end, text=s.text) for s in segments
            ]
            current.transcript_status = "ready"
            current.transcript_error = None
