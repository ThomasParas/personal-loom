import re
from pathlib import Path
from urllib.parse import parse_qs, urlsplit

import httpx
import pytest

from app.config import Settings
from app.storage.local import LocalStorage
from app.storage.s3 import S3Storage


@pytest.fixture
def local(tmp_path: Path) -> LocalStorage:
    return LocalStorage(tmp_path / "store", signing_key=b"k" * 32, url_ttl=3600)


def put(storage, tmp_path: Path, key: str, data: bytes, content_type="video/mp4") -> None:
    src = tmp_path / "src.bin"
    src.write_bytes(data)
    storage.put_file(key, src, content_type)


def test_local_round_trip(local, tmp_path):
    put(local, tmp_path, "videos/a/video.mp4", b"hello")
    assert local.size("videos/a/video.mp4") == 5
    assert local.materialize("videos/a/video.mp4", tmp_path).read_bytes() == b"hello"
    local.delete("videos/a/video.mp4")
    assert local.size("videos/a/video.mp4") is None


def test_local_delete_of_missing_key_is_a_no_op(local):
    local.delete("videos/nope/video.mp4")


@pytest.mark.parametrize("key", ["../secret", "videos/../../secret", "/etc/passwd"])
def test_local_rejects_keys_outside_the_root(local, key):
    with pytest.raises(ValueError):
        local.size(key)


def test_local_media_url_supports_range_requests(anon, app, tmp_path):
    put(app.state.storage, tmp_path, "videos/a/video.mp4", bytes(range(100)))
    url = app.state.storage.media_url("videos/a/video.mp4")

    full = anon.get(url)
    assert full.status_code == 200
    assert full.headers["accept-ranges"] == "bytes"
    assert full.headers["content-type"] == "video/mp4"

    part = anon.get(url, headers={"Range": "bytes=10-19"})
    assert part.status_code == 206
    assert part.headers["content-range"] == "bytes 10-19/100"
    assert part.content == bytes(range(10, 20))


def test_local_media_url_rejects_tampering(anon, app, tmp_path):
    put(app.state.storage, tmp_path, "videos/a/video.mp4", b"a")
    put(app.state.storage, tmp_path, "videos/b/video.mp4", b"b")
    url = app.state.storage.media_url("videos/a/video.mp4")
    assert anon.get(url.replace("/a/", "/b/")).status_code == 403
    assert anon.get(url.split("?")[0]).status_code == 403
    assert anon.get(re.sub(r"exp=\d+", "exp=99999999999", url)).status_code == 403


def test_local_media_url_expires(anon, app, tmp_path, monkeypatch):
    put(app.state.storage, tmp_path, "videos/a/video.mp4", b"a")
    url = app.state.storage.media_url("videos/a/video.mp4")
    monkeypatch.setattr("app.storage.local.time.time", lambda: 99_999_999_999)
    assert anon.get(url).status_code == 403


def test_local_download_url_sets_attachment_filename(anon, app, tmp_path):
    put(app.state.storage, tmp_path, "videos/a/video.mp4", b"a")
    url = app.state.storage.media_url("videos/a/video.mp4", download_name="Démo call.mp4")
    disposition = anon.get(url).headers["content-disposition"]
    assert disposition.startswith("attachment")
    assert "D%C3%A9mo%20call.mp4" in disposition


def test_s3_presigned_upload_then_read_then_delete(s3_settings, tmp_path):
    storage = S3Storage(s3_settings)
    key = "videos/a/source.webm"
    target = storage.create_upload("a", key, "video/webm")
    assert target.method == "PUT"
    assert target.headers == {"Content-Type": "video/webm"}

    sent = httpx.put(target.url, content=b"recording", headers=target.headers)
    assert sent.status_code == 200
    assert storage.size(key) == 9
    assert storage.materialize(key, tmp_path).read_bytes() == b"recording"
    assert httpx.get(storage.media_url(key)).content == b"recording"
    assert httpx.get(storage.media_url(key), headers={"Range": "bytes=0-2"}).status_code == 206

    storage.delete(key)
    assert storage.size(key) is None


def test_s3_upload_url_signs_the_content_type(s3_settings):
    url = S3Storage(s3_settings).create_upload("a", "videos/a/source.webm", "video/webm").url
    query = parse_qs(urlsplit(url).query)
    assert "content-type" in query["X-Amz-SignedHeaders"][0]


def test_s3_media_url_is_stable_between_polls(s3_settings):
    storage = S3Storage(s3_settings)
    assert storage.media_url("videos/a/t.jpg") == storage.media_url("videos/a/t.jpg")


def test_s3_public_base_url_is_used_for_playback_but_not_downloads(s3_settings):
    storage = S3Storage(s3_settings.model_copy(update={"s3_public_base_url": "https://cdn.test/"}))
    assert storage.media_url("videos/a/v.mp4") == "https://cdn.test/videos/a/v.mp4"
    download = storage.media_url("videos/a/v.mp4", download_name="clip.mp4")
    assert "response-content-disposition" in download


def test_s3_mode_requires_its_settings(tmp_path):
    with pytest.raises(ValueError, match="S3_BUCKET"):
        Settings(_env_file=None, owner_password="pw-for-tests", storage_mode="s3")
