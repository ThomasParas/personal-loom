import tempfile
import wave
from dataclasses import dataclass
from pathlib import Path
from typing import Protocol

import httpx

from ..config import Settings
from . import media


@dataclass(frozen=True)
class Segment:
    start: float
    end: float
    text: str


class Transcriber(Protocol):
    def transcribe(self, wav: Path) -> list[Segment]: ...


class FasterWhisperTranscriber:
    """Runs Whisper on this machine. The model is downloaded on first use, then kept in memory."""

    def __init__(self, model: str, language: str, download_root: Path) -> None:
        self._name = model
        self._language = language or None
        self._download_root = download_root
        self._model = None

    def transcribe(self, wav: Path) -> list[Segment]:
        if self._model is None:
            try:
                from faster_whisper import WhisperModel
            except ImportError:
                raise RuntimeError(
                    "faster-whisper is not installed. Run `uv sync --extra whisper`, "
                    "or set TRANSCRIBER=none."
                ) from None
            self._model = WhisperModel(
                self._name, compute_type="auto", download_root=str(self._download_root)
            )
        # Given samples rather than a path, faster-whisper skips its own decoder, which breaks with
        # newer PyAV releases. The WAV already has the format it needs: 16 kHz, mono, 16 bit.
        # vad_filter drops silence, where Whisper otherwise tends to invent text.
        segments, _info = self._model.transcribe(
            _read_samples(wav), language=self._language, vad_filter=True
        )
        return [Segment(s.start, s.end, s.text.strip()) for s in segments if s.text.strip()]


def _read_samples(wav: Path):
    import numpy as np  # installed along with faster-whisper

    with wave.open(str(wav), "rb") as audio:
        data = audio.readframes(audio.getnframes())
    return np.frombuffer(data, dtype=np.int16).astype(np.float32) / 32768


class OpenAITranscriber:
    """Any API compatible with OpenAI's /audio/transcriptions, including Groq."""

    def __init__(
        self,
        api_key: str,
        base_url: str,
        model: str,
        language: str = "",
        chunk_seconds: int = 3000,  # about 12 MB per request; the API accepts at most 25 MB
        transport: httpx.BaseTransport | None = None,
    ) -> None:
        self._model = model
        self._language = language
        self._chunk_seconds = chunk_seconds
        self._url = f"{base_url.rstrip('/')}/audio/transcriptions"
        self._client = httpx.Client(
            headers={"Authorization": f"Bearer {api_key}"}, timeout=600, transport=transport
        )

    def transcribe(self, wav: Path) -> list[Segment]:
        segments: list[Segment] = []
        with tempfile.TemporaryDirectory(dir=wav.parent) as folder:
            chunks = media.split_audio(wav, Path(folder), self._chunk_seconds)
            for index, chunk in enumerate(chunks):
                offset = index * self._chunk_seconds
                for item in self._request(chunk):
                    if text := item["text"].strip():
                        segments.append(Segment(item["start"] + offset, item["end"] + offset, text))
        return segments

    def _request(self, chunk: Path) -> list[dict]:
        data = {
            "model": self._model,
            "response_format": "verbose_json",
            "timestamp_granularities[]": "segment",
        }
        if self._language:
            data["language"] = self._language
        with chunk.open("rb") as audio:
            response = self._client.post(
                self._url, data=data, files={"file": (chunk.name, audio, "audio/mpeg")}
            )
        if response.is_error:
            raise RuntimeError(
                f"Transcription API returned {response.status_code}: {response.text[:300]}"
            )
        return response.json().get("segments") or []


class MockTranscriber:
    """Fixed output, for tests and for working on the UI without a Whisper model."""

    def transcribe(self, wav: Path) -> list[Segment]:
        return [
            Segment(0.0, 0.8, "Welcome to this mock transcript."),
            Segment(0.8, 1.6, "Every recording gets the same three lines."),
            Segment(1.6, 2.4, "Set the transcriber option to use real speech recognition."),
        ]


def build_transcriber(settings: Settings) -> Transcriber | None:
    match settings.transcriber:
        case "faster_whisper":
            return FasterWhisperTranscriber(
                settings.whisper_model, settings.whisper_language, settings.data_dir / "models"
            )
        case "openai":
            return OpenAITranscriber(
                settings.openai_api_key,
                settings.openai_base_url,
                settings.openai_whisper_model,
                settings.whisper_language,
            )
        case "mock":
            return MockTranscriber()
        case "none":
            return None
