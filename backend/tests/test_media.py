import json
import subprocess
import sys
from types import SimpleNamespace

import httpx
import numpy as np
import pytest

from app.worker import media
from app.worker.transcribe import FasterWhisperTranscriber, OpenAITranscriber, Segment

from .conftest import make_webm, needs_ffmpeg, run_ffmpeg

pytestmark = needs_ffmpeg


def streams(path) -> dict:
    out = subprocess.run(
        ["ffprobe", "-v", "error", "-show_streams", "-of", "json", str(path)],
        check=True,
        capture_output=True,
    ).stdout
    return {s["codec_type"]: s for s in json.loads(out)["streams"]}


def test_probe_measures_a_recording_that_has_no_duration_header(tmp_path):
    clip = make_webm(tmp_path / "in.webm", seconds=2)
    header = subprocess.run(
        ["ffprobe", "-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", str(clip)],
        capture_output=True,
        text=True,
    ).stdout.strip()
    assert header == "N/A", "fixture should look like MediaRecorder output"

    info = media.probe(clip)
    assert info.duration == pytest.approx(2, abs=0.1)
    assert (info.width, info.height) == (320, 240)
    assert info.has_audio


def test_probe_rejects_a_file_that_is_not_video(tmp_path):
    bad = tmp_path / "bad.webm"
    bad.write_bytes(b"not a video")
    with pytest.raises(media.MediaError):
        media.probe(bad)


def test_transcode_makes_a_faststart_h264_aac_mp4(tmp_path):
    clip = make_webm(tmp_path / "in.webm")
    out = tmp_path / "out.mp4"
    media.transcode(clip, out, media.probe(clip))
    found = streams(out)
    assert found["video"]["codec_name"] == "h264"
    assert found["video"]["pix_fmt"] == "yuv420p"
    assert found["audio"]["codec_name"] == "aac"
    data = out.read_bytes()
    assert data.index(b"moov") < data.index(b"mdat")
    assert media.probe(out).duration == pytest.approx(2, abs=0.15)


def test_transcode_applies_trim(tmp_path):
    clip = make_webm(tmp_path / "in.webm", seconds=3)
    out = tmp_path / "out.mp4"
    media.transcode(clip, out, media.probe(clip), trim_start=0.5, trim_end=1.5)
    assert media.probe(out).duration == pytest.approx(1.0, abs=0.15)


def test_transcode_rejects_a_trim_that_starts_after_the_end(tmp_path):
    clip = make_webm(tmp_path / "in.webm", seconds=1)
    with pytest.raises(media.MediaError, match="trim"):
        media.transcode(clip, tmp_path / "out.mp4", media.probe(clip), trim_start=30)


def test_transcode_handles_silent_video_with_odd_dimensions(tmp_path):
    clip = make_webm(tmp_path / "in.webm", size="321x241", audio=False)
    out = tmp_path / "out.mp4"
    media.transcode(clip, out, media.probe(clip))
    info = media.probe(out)
    assert not info.has_audio
    assert info.width % 2 == 0 and info.height % 2 == 0


def test_transcode_survives_a_window_resized_mid_recording(tmp_path):
    first = make_webm(tmp_path / "a.webm", seconds=1, size="320x240", audio=False)
    second = make_webm(tmp_path / "b.webm", seconds=1, size="480x200", audio=False)
    listing = tmp_path / "list.txt"
    listing.write_text(f"file '{first}'\nfile '{second}'\n")
    clip = tmp_path / "in.webm"
    run_ffmpeg("-f", "concat", "-safe", "0", "-i", str(listing), "-c", "copy", str(clip))

    out = tmp_path / "out.mp4"
    media.transcode(clip, out, media.probe(clip))
    info = media.probe(out)
    assert (info.width, info.height) == (320, 240)
    assert info.duration == pytest.approx(2, abs=0.2)


def test_transcode_caps_very_large_screens(tmp_path):
    clip = make_webm(tmp_path / "in.webm", seconds=0.2, size="3456x2234", audio=False)
    out = tmp_path / "out.mp4"
    media.transcode(clip, out, media.probe(clip))
    info = media.probe(out)
    assert info.width == 2560
    assert info.width / info.height == pytest.approx(3456 / 2234, rel=0.01)


def test_thumbnail_is_a_jpeg(tmp_path):
    clip = make_webm(tmp_path / "in.webm")
    out = tmp_path / "thumb.jpg"
    media.thumbnail(clip, out, duration=2)
    assert out.read_bytes()[:2] == b"\xff\xd8"


@pytest.mark.parametrize(("duration", "at"), [(60, 2.0), (3, 1.5), (0.5, 0.25)])
def test_thumbnail_time(duration, at):
    assert media.thumbnail_time(duration) == at


def test_extract_audio_is_16khz_mono(tmp_path):
    clip = make_webm(tmp_path / "in.webm")
    wav = tmp_path / "audio.wav"
    media.extract_audio(clip, wav)
    audio = streams(wav)["audio"]
    assert (audio["sample_rate"], audio["channels"]) == ("16000", 1)


def test_openai_transcriber_splits_long_audio_and_offsets_timestamps(tmp_path):
    wav = tmp_path / "audio.wav"
    run_ffmpeg("-f", "lavfi", "-i", "sine=duration=5", "-ar", "16000", "-ac", "1", str(wav))
    seen = []

    def respond(request: httpx.Request) -> httpx.Response:
        seen.append(request)
        segment = {"start": 0.5, "end": 1.0, "text": f" part {len(seen)} "}
        return httpx.Response(200, json={"segments": [segment, {"start": 1, "end": 1, "text": " "}]})

    transcriber = OpenAITranscriber(
        api_key="k",
        base_url="https://whisper.test/v1",
        model="whisper-1",
        chunk_seconds=2,
        transport=httpx.MockTransport(respond),
    )
    assert transcriber.transcribe(wav) == [
        Segment(0.5, 1.0, "part 1"),
        Segment(2.5, 3.0, "part 2"),
        Segment(4.5, 5.0, "part 3"),
    ]
    assert str(seen[0].url) == "https://whisper.test/v1/audio/transcriptions"
    assert seen[0].headers["authorization"] == "Bearer k"


def test_faster_whisper_receives_samples_rather_than_a_file(tmp_path, monkeypatch):
    """Given a path it decodes with PyAV, whose newer versions it is not compatible with."""
    wav = tmp_path / "audio.wav"
    run_ffmpeg("-f", "lavfi", "-i", "sine=duration=2", "-ar", "16000", "-ac", "1", str(wav))
    received = []

    class FakeModel:
        def __init__(self, *args, **kwargs):
            pass

        def transcribe(self, audio, **kwargs):
            received.append(audio)
            lines = [SimpleNamespace(start=0.5, end=1.5, text=" hello "), SimpleNamespace(start=2, end=2, text=" ")]
            return iter(lines), None

    monkeypatch.setitem(sys.modules, "faster_whisper", SimpleNamespace(WhisperModel=FakeModel))
    transcriber = FasterWhisperTranscriber("base.en", "", tmp_path)
    assert transcriber.transcribe(wav) == [Segment(0.5, 1.5, "hello")]
    [audio] = received
    assert isinstance(audio, np.ndarray) and audio.dtype == np.float32
    assert len(audio) == 32000
    assert 0.05 < np.abs(audio).max() <= 1
