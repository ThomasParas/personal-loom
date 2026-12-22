from datetime import timedelta

import pytest
from fastapi.testclient import TestClient

from app.main import create_app
from app.models import Video, utcnow

from .conftest import TOKEN
from .test_api import eventually, new_slot, upload


@pytest.fixture(params=["local", "s3"])
def any_settings(request):
    return request.getfixturevalue("settings" if request.param == "local" else "s3_settings")


@pytest.fixture
def add(any_settings, tmp_path):
    """Adds a video of a given age and status straight to the database and the storage."""
    app = create_app(any_settings, start_worker=False)

    def add(status: str, hours_old: float, *, files: bool = True) -> Video:
        video = Video(
            title=f"{status} {hours_old}h",
            mime_type="video/webm",
            status=status,
            transcript_status="ready",
            created_at=utcnow() - timedelta(hours=hours_old),
        )
        with app.state.sessions() as db:
            db.add(video)
            db.commit()
        for key in video.storage_keys if files else ():
            source = tmp_path / "file"
            source.write_bytes(b"data")
            app.state.storage.put_file(key, source, "video/webm")
        return video

    return add


def start(settings):
    return TestClient(create_app(settings), headers={"Authorization": f"Bearer {TOKEN}"})


def test_abandoned_uploads_are_removed_and_nothing_else(any_settings, add):
    abandoned = [add("uploading", 25), add("uploading", 24 * 30), add("uploading", 25, files=False)]
    kept = [
        add("uploading", 0),
        add("uploading", 23),
        add("ready", 24 * 365),
        add("failed", 24 * 30),  # its original can still be processed again
    ]
    with start(any_settings) as client:
        ids = {v.id for v in kept}
        eventually(lambda: {v["id"] for v in client.get("/api/videos").json()} == ids, seconds=5)
        storage = client.app.state.storage
        assert [k for v in abandoned for k in v.storage_keys if storage.size(k)] == []
        assert [k for v in kept for k in v.storage_keys if not storage.size(k)] == []


def test_files_that_cannot_be_removed_yet_are_tried_again(any_settings, add, monkeypatch):
    video = add("uploading", 25)
    app = create_app(any_settings, start_worker=False)
    worker, storage = app.state.worker, app.state.storage

    def storage_down(key):
        raise OSError("storage is unreachable")

    with monkeypatch.context() as patch:
        patch.setattr(storage, "delete", storage_down)
        with pytest.raises(OSError):
            worker.remove_abandoned()
    with app.state.sessions() as db:
        assert db.get(Video, video.id), "forgetting the row would leave the files behind forever"
    with TestClient(app, headers={"Authorization": f"Bearer {TOKEN}"}) as client:
        assert client.get("/api/videos").json() == [], "but it is no longer offered"
        assert client.post(f"/api/videos/{video.id}/finalize", json={}).status_code == 404

    worker.remove_abandoned()
    assert storage.size(video.raw_key) is None
    with app.state.sessions() as db:
        assert db.get(Video, video.id) is None


def test_upload_that_outlives_its_video_leaves_no_file(owner, app, settings, monkeypatch):
    slot = new_slot(owner)
    store = app.state.storage.put_file

    def remove_midway(*args):
        assert owner.delete(f"/api/videos/{slot['video']['id']}").status_code == 204
        store(*args)

    monkeypatch.setattr(app.state.storage, "put_file", remove_midway)
    assert upload(owner, slot, b"x").status_code == 404
    assert [p for p in settings.storage_dir.rglob("*") if p.is_file()] == []


def test_partly_received_uploads_are_cleared_at_startup(settings):
    partial = settings.data_dir / "uploads" / "tmpabc"
    partial.parent.mkdir(parents=True)
    partial.write_bytes(b"half a recording")
    create_app(settings, start_worker=False)
    assert not partial.exists()
