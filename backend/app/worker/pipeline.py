import logging
import shutil
import tempfile
import threading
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


class VideoDeleted(Exception):
    """The owner deleted the video while it was being processed."""


class Worker:
    """One background thread that works through the processing_jobs table.

    Keeping the queue in SQLite means a restart loses nothing: unfinished jobs run again.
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
        self._wake = threading.Event()
        self._stopping = False
        self._thread: threading.Thread | None = None
        shutil.rmtree(temp_dir, ignore_errors=True)  # left behind if the server was killed
        temp_dir.mkdir(parents=True)
        self._recover()

    # --- queue ---

    def start(self) -> None:
        self._thread = threading.Thread(target=self._loop, name="loom-worker", daemon=True)
        self._thread.start()

    def stop(self) -> None:
        self._stopping = True
        self._wake.set()

    def notify(self) -> None:
        """Call after committing a new job so it starts right away."""
        self._wake.set()

    def _loop(self) -> None:
        while not self._stopping:
            self._wake.clear()
            try:
                self.run_pending()
            except Exception:
                log.exception("Worker loop error; retrying shortly")
            self._wake.wait(IDLE_POLL_SEC)

    def run_pending(self) -> None:
        while not self._stopping and (job := self._claim()):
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

    def _claim(self) -> tuple[int, str, str] | None:
        with self._sessions.begin() as db:
            job = db.scalar(
                select(ProcessingJob)
                .where(ProcessingJob.status == "queued")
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
                self._transcribe_again(video_id)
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

    def _process(self, video_id: str) -> None:
        with self._sessions() as db:
            video = db.get(Video, video_id)
        if video is None:
            raise VideoDeleted

        with tempfile.TemporaryDirectory(dir=self._temp_dir) as folder:
            workdir = Path(folder)
            mp4, thumb, wav = workdir / "out.mp4", workdir / "thumb.jpg", workdir / "audio.wav"

            source = self._storage.materialize(video.raw_key, workdir)
            media.transcode(
                source, mp4, media.probe(source), video.trim_start_sec, video.trim_end_sec
            )
            result = media.probe(mp4)
            media.thumbnail(mp4, thumb, result.duration)
            size = mp4.stat().st_size
            wants_transcript = self._transcriber is not None and result.has_audio
            if wants_transcript:
                media.extract_audio(mp4, wav)

            self._storage.put_file(video.mp4_key, mp4, "video/mp4")
            self._storage.put_file(video.thumb_key, thumb, "image/jpeg")
            # Publish now. Transcribing can take minutes and nobody should wait for it to watch.
            self._update(
                video,
                status="ready",
                error=None,
                duration_sec=result.duration,
                width=result.width,
                height=result.height,
                size_bytes=size,
                transcript_status="pending" if wants_transcript else "skipped",
            )
            if wants_transcript:
                self._transcribe(video, wav)

    def _transcribe_again(self, video_id: str) -> None:
        """Works from the finished MP4, which already has the trim applied."""
        with self._sessions() as db:
            video = db.get(Video, video_id)
        if video is None:
            raise VideoDeleted
        with tempfile.TemporaryDirectory(dir=self._temp_dir) as folder:
            workdir = Path(folder)
            mp4 = self._storage.materialize(video.mp4_key, workdir)
            if self._transcriber is None or not media.probe(mp4).has_audio:
                self._update(video, transcript_status="skipped")
                return
            wav = workdir / "audio.wav"
            media.extract_audio(mp4, wav)
            self._transcribe(video, wav)

    def _update(self, video: Video, **values) -> None:
        with self._sessions.begin() as db:
            found = db.execute(update(Video).where(Video.id == video.id).values(**values)).rowcount
        if not found:
            # Deleted while we were working, so what we just stored is orphaned.
            for key in video.storage_keys:
                self._storage.delete(key)
            raise VideoDeleted

    def _transcribe(self, video: Video, wav: Path) -> None:
        try:
            segments = self._transcriber.transcribe(wav)
        except Exception as exc:
            log.exception("Transcribing video %s failed", video.id)
            self._update(
                video,
                transcript_status="failed",
                transcript_error=str(exc) or type(exc).__name__,
            )
            return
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
