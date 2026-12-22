import shutil
import subprocess
from pathlib import Path

import boto3
import pytest
from fastapi.testclient import TestClient
from moto.server import ThreadedMotoServer

from app.config import Settings
from app.main import create_app

PASSWORD = "correct horse battery"
TOKEN = "test-api-token-123"

needs_ffmpeg = pytest.mark.skipif(
    not (shutil.which("ffmpeg") and shutil.which("ffprobe")), reason="ffmpeg is not installed"
)


def run_ffmpeg(*args: str, stdout=None) -> None:
    subprocess.run(
        ["ffmpeg", "-nostdin", "-v", "error", "-y", *args],
        check=True,
        stdout=stdout or subprocess.DEVNULL,
    )


def make_webm(path: Path, seconds: float = 2, size: str = "320x240", audio: bool = True) -> Path:
    """A clip shaped like MediaRecorder output: written to a pipe, so it has no duration header."""
    args = ["-f", "lavfi", "-i", f"testsrc=duration={seconds}:size={size}:rate=30"]
    if audio:
        args += ["-f", "lavfi", "-i", f"sine=frequency=440:duration={seconds}", "-c:a", "libopus"]
    args += ["-c:v", "libvpx-vp9", "-deadline", "realtime", "-cpu-used", "8", "-f", "webm", "-"]
    with path.open("wb") as out:
        run_ffmpeg(*args, stdout=out)
    return path


@pytest.fixture
def settings(tmp_path: Path) -> Settings:
    return Settings(
        _env_file=None,
        owner_password=PASSWORD,
        api_token=TOKEN,
        data_dir=tmp_path / "data",
        storage_dir=tmp_path / "storage",
        storage_mode="local",
        transcriber="mock",
    )


@pytest.fixture
def app(settings):
    # The worker thread stays off so tests can run jobs at a known moment.
    return create_app(settings, start_worker=False)


@pytest.fixture
def anon(app):
    with TestClient(app) as client:
        yield client


@pytest.fixture
def owner(app):
    with TestClient(app) as client:
        assert client.post("/api/auth/login", json={"password": PASSWORD}).status_code == 200
        yield client


@pytest.fixture
def run_jobs(app):
    return app.state.worker.run_pending


@pytest.fixture
def s3_settings(tmp_path):
    server = ThreadedMotoServer(port=0, verbose=False)
    server.start()
    host, port = server.get_host_and_port()
    endpoint = f"http://{host}:{port}"
    boto3.client(
        "s3",
        endpoint_url=endpoint,
        region_name="us-east-1",
        aws_access_key_id="test",
        aws_secret_access_key="test",
    ).create_bucket(Bucket="loom")
    yield Settings(
        _env_file=None,
        owner_password="pw-for-tests",
        data_dir=tmp_path / "data",
        storage_mode="s3",
        s3_endpoint_url=endpoint,
        s3_bucket="loom",
        s3_access_key_id="test",
        s3_secret_access_key="test",
        api_token=TOKEN,
        transcriber="mock",
    )
    server.stop()
