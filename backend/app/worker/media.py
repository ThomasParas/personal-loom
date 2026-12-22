"""Thin wrappers around the ffmpeg and ffprobe command line tools."""

import json
import subprocess
from dataclasses import dataclass
from pathlib import Path

MAX_SIDE = 2560  # larger H.264 frames do not play on many phones
FPS = 30


class MediaError(Exception):
    pass


@dataclass(frozen=True)
class MediaInfo:
    duration: float
    width: int
    height: int
    has_audio: bool


def _run(tool: str, *args: str) -> str:
    try:
        done = subprocess.run(
            [tool, "-v", "error", *args], capture_output=True, text=True, stdin=subprocess.DEVNULL
        )
    except FileNotFoundError:
        raise MediaError(f"{tool} is not installed") from None
    if done.returncode != 0:
        reason = done.stderr.strip().splitlines()[-1:] or ["unknown error"]
        raise MediaError(f"{tool} failed: {reason[0]}")
    return done.stdout


def _ffmpeg(*args: str) -> None:
    _run("ffmpeg", "-y", *args)


def probe(path: Path) -> MediaInfo:
    data = json.loads(_run("ffprobe", "-show_format", "-show_streams", "-of", "json", str(path)))
    streams = data.get("streams", [])
    video = next((s for s in streams if s["codec_type"] == "video"), None)
    if not video or not video.get("width"):
        raise MediaError("The recording contains no video")
    duration = data.get("format", {}).get("duration")
    return MediaInfo(
        duration=float(duration) if duration else _measure_duration(path),
        width=video["width"],
        height=video["height"],
        has_audio=any(s["codec_type"] == "audio" for s in streams),
    )


def _measure_duration(path: Path) -> float:
    """Browsers stream WebM without knowing its length, so the header has no duration.

    The end of the last packet gives the real one. This reads the file without decoding it.
    """
    out = _run(
        "ffprobe", "-show_entries", "packet=pts_time,duration_time", "-of", "csv=p=0", str(path)
    )
    end = 0.0
    for line in out.splitlines():
        numbers = [float(n) for n in line.split(",") if n and n != "N/A"]
        end = max(end, sum(numbers[:2]))
    return end


def _output_size(width: int, height: int) -> tuple[int, int]:
    scale = min(1, MAX_SIDE / max(width, height))
    # H.264 with 4:2:0 color needs even dimensions.
    return max(2, round(width * scale / 2) * 2), max(2, round(height * scale / 2) * 2)


def transcode(
    source: Path,
    output: Path,
    info: MediaInfo,
    trim_start: float | None = None,
    trim_end: float | None = None,
) -> None:
    """Write a web-ready MP4: H.264 + AAC with the index at the front so playback starts at once."""
    start = trim_start or 0
    end = min(trim_end or info.duration, info.duration)
    if end - start < 0.05:
        raise MediaError("The trim settings leave no video to keep")

    trim: list[str] = []
    if trim_start or trim_end:
        # Placed after -i on purpose: browser WebM has no seek index, so decode from the start
        # and discard, which is also frame accurate.
        trim = ["-ss", f"{start:.3f}", "-t", f"{end - start:.3f}"]

    width, height = _output_size(info.width, info.height)
    # Recording a window that gets resized changes the frame size mid-file. Fitting every frame
    # into the first size, with bars where needed, keeps the encoder's frame size constant.
    fit = (
        f"scale={width}:{height}:force_original_aspect_ratio=decrease:force_divisible_by=2,"
        f"pad={width}:{height}:(ow-iw)/2:(oh-ih)/2,setsar=1,format=yuv420p"
    )
    _ffmpeg(
        *("-i", str(source), *trim),
        *("-map", "0:v:0", "-map", "0:a:0?"),
        *("-vf", fit, "-r", str(FPS), "-fps_mode", "cfr"),
        *("-c:v", "libx264", "-preset", "veryfast", "-crf", "23"),
        # async=1000 fills gaps (pauses, late microphone start) so audio stays in sync.
        *("-c:a", "aac", "-b:a", "128k", "-af", "aresample=async=1000"),
        *("-movflags", "+faststart", str(output)),
    )


def thumbnail_time(duration: float) -> float:
    return min(2.0, duration / 2)


def thumbnail(video: Path, output: Path, duration: float) -> None:
    _ffmpeg(
        *("-ss", f"{thumbnail_time(duration):.3f}", "-i", str(video)),
        *("-frames:v", "1", "-vf", "scale='min(1280,iw)':-2", "-q:v", "3", str(output)),
    )


def extract_audio(video: Path, output: Path) -> None:
    """16 kHz mono WAV, the format Whisper works with internally."""
    _ffmpeg("-i", str(video), "-vn", "-ac", "1", "-ar", "16000", str(output))


def split_audio(wav: Path, folder: Path, chunk_seconds: int) -> list[Path]:
    """Compress to MP3 chunks. 16 kHz mono at 32 kbit/s is about 14 MB per hour."""
    _ffmpeg(
        *("-i", str(wav), "-c:a", "libmp3lame", "-b:a", "32k"),
        *("-f", "segment", "-segment_time", str(chunk_seconds), str(folder / "chunk%04d.mp3")),
    )
    return sorted(folder.glob("chunk*.mp3"))
