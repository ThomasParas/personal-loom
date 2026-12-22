import threading
import time

import httpx
import pytest
from fastapi.testclient import TestClient

from app.config import Settings
from app.main import create_app
from app.models import ProcessingJob
from app.worker import media
from app.worker.transcribe import Segment

from .conftest import PASSWORD, TOKEN, make_webm, needs_ffmpeg


def new_slot(client, title="Demo", content_type="video/webm"):
    response = client.post("/api/videos", json={"title": title, "content_type": content_type})
    assert response.status_code == 201, response.text
    return response.json()


def upload(client, slot, data: bytes):
    return client.post(slot["upload"]["url"], files={"file": ("r.webm", data, "video/webm")})


def record(client, tmp_path, run_jobs, title="Demo", finalize=None, **clip) -> dict:
    slot = new_slot(client, title)
    data = make_webm(tmp_path / "clip.webm", **clip).read_bytes()
    assert upload(client, slot, data).status_code == 204
    video_id = slot["video"]["id"]
    done = client.post(f"/api/videos/{video_id}/finalize", json=finalize or {})
    assert done.status_code == 202, done.text
    assert done.json()["status"] == "processing"
    run_jobs()
    return client.get(f"/api/videos/{video_id}").json()


# --- auth ---------------------------------------------------------------------------------


@pytest.mark.parametrize(
    ("method", "path"),
    [
        ("GET", "/api/videos"),
        ("GET", "/api/videos/search?q=x"),
        ("GET", "/api/videos/abc"),
        ("POST", "/api/videos"),
        ("POST", "/api/videos/abc/upload"),
        ("POST", "/api/videos/abc/finalize"),
        ("POST", "/api/videos/abc/retry"),
        ("POST", "/api/videos/abc/regenerate-slug"),
        ("PATCH", "/api/videos/abc"),
        ("DELETE", "/api/videos/abc"),
    ],
)
def test_owner_routes_reject_anonymous_requests(anon, method, path):
    assert anon.request(method, path).status_code == 401


def test_login_sets_a_safe_cookie_and_logout_clears_it(anon):
    assert anon.get("/api/auth/status").json() == {"authenticated": False}
    response = anon.post("/api/auth/login", json={"password": PASSWORD})
    cookie = response.headers["set-cookie"].lower()
    assert "httponly" in cookie and "samesite=lax" in cookie
    assert anon.get("/api/auth/status").json() == {"authenticated": True}
    assert anon.get("/api/videos").status_code == 200
    anon.post("/api/auth/logout")
    assert anon.get("/api/videos").status_code == 401


def test_cookie_is_secure_over_https(app):
    with TestClient(app, base_url="https://loom.test") as client:
        response = client.post("/api/auth/login", json={"password": PASSWORD})
        assert "secure" in response.headers["set-cookie"].lower()


def test_forged_cookie_is_rejected(anon):
    anon.cookies.set("loom_session", "99999999999.deadbeef")
    assert anon.get("/api/videos").status_code == 401


def test_bearer_token(anon):
    assert anon.get("/api/videos", headers={"Authorization": f"Bearer {TOKEN}"}).status_code == 200
    assert anon.get("/api/videos", headers={"Authorization": "Bearer nope"}).status_code == 401
    assert anon.get("/api/videos", headers={"Authorization": "Bearer "}).status_code == 401


def test_repeated_wrong_passwords_are_throttled(anon):
    codes = [
        anon.post("/api/auth/login", json={"password": "wrong"}).status_code for _ in range(6)
    ]
    assert codes == [401] * 5 + [429]
    assert anon.post("/api/auth/login", json={"password": PASSWORD}).status_code == 429


def test_sessions_survive_a_restart_but_not_a_password_change(owner, settings):
    cookie = owner.cookies["loom_session"]

    def status_with(new_settings):
        with TestClient(create_app(new_settings, start_worker=False)) as client:
            client.cookies.set("loom_session", cookie)
            return client.get("/api/videos").status_code

    assert status_with(settings) == 200
    assert status_with(settings.model_copy(update={"owner_password": "a new password"})) == 401


@pytest.mark.parametrize("password", ["", "change-me"])
def test_refuses_to_start_without_a_real_password(password, tmp_path):
    with pytest.raises(ValueError, match="OWNER_PASSWORD"):
        Settings(_env_file=None, owner_password=password, data_dir=tmp_path)


# --- upload lifecycle ---------------------------------------------------------------------


@needs_ffmpeg
def test_record_to_share_flow(owner, app, tmp_path, run_jobs):
    video = record(owner, tmp_path, run_jobs, title="  Launch demo ")
    assert video["title"] == "Launch demo"
    assert video["status"] == "ready"
    assert video["transcript_status"] == "ready"
    assert video["duration_sec"] == pytest.approx(2, abs=0.15)
    assert (video["width"], video["height"]) == (320, 240)

    with TestClient(app) as anyone:
        shared = anyone.get(f"/api/share/{video['slug']}")
        assert shared.status_code == 200
        body = shared.json()
        assert body["title"] == "Launch demo"
        assert body["segments"][0]["text"]
        assert "error" not in body
        part = anyone.get(body["video_url"], headers={"Range": "bytes=0-99"})
        assert part.status_code == 206
        assert part.headers["content-type"] == "video/mp4"
        assert anyone.get(body["thumbnail_url"]).headers["content-type"] == "image/jpeg"
        download = anyone.get(body["download_url"])
        assert 'filename="Launch demo.mp4"' in download.headers["content-disposition"]


@needs_ffmpeg
def test_trim_is_applied(owner, tmp_path, run_jobs):
    video = record(
        owner, tmp_path, run_jobs, seconds=3, finalize={"trim_start_sec": 1, "trim_end_sec": 2}
    )
    assert video["duration_sec"] == pytest.approx(1, abs=0.15)


@pytest.mark.parametrize(
    "trim",
    [{"trim_start_sec": -1}, {"trim_start_sec": 5, "trim_end_sec": 5}, {"trim_end_sec": 0}],
)
def test_invalid_trim_is_rejected(owner, trim):
    slot = new_slot(owner)
    upload(owner, slot, b"x")
    assert owner.post(f"/api/videos/{slot['video']['id']}/finalize", json=trim).status_code == 422


def test_finalize_before_upload_is_rejected(owner):
    slot = new_slot(owner)
    response = owner.post(f"/api/videos/{slot['video']['id']}/finalize", json={})
    assert response.status_code == 409


def test_finalize_twice_queues_one_job(owner, app):
    slot = new_slot(owner)
    upload(owner, slot, b"x")
    for _ in range(2):
        response = owner.post(f"/api/videos/{slot['video']['id']}/finalize", json={})
        assert response.status_code == 202
    with app.state.sessions() as db:
        assert db.query(ProcessingJob).count() == 1


def test_upload_after_finalize_is_rejected(owner):
    slot = new_slot(owner)
    upload(owner, slot, b"x")
    owner.post(f"/api/videos/{slot['video']['id']}/finalize", json={})
    assert upload(owner, slot, b"y").status_code == 409


def test_only_video_content_types_are_accepted(owner):
    response = owner.post("/api/videos", json={"title": "x", "content_type": "text/html"})
    assert response.status_code == 422


def test_oversized_upload_is_rejected(settings):
    small = settings.model_copy(update={"max_upload_mb": 0})
    with TestClient(create_app(small, start_worker=False)) as client:
        client.headers["Authorization"] = f"Bearer {TOKEN}"
        slot = new_slot(client)
        assert upload(client, slot, b"x" * 2048).status_code == 413


@needs_ffmpeg
def test_corrupt_upload_fails_with_a_reason_and_can_be_retried(owner, run_jobs):
    slot = new_slot(owner)
    upload(owner, slot, b"this is not a video")
    path = f"/api/videos/{slot['video']['id']}"
    owner.post(f"{path}/finalize", json={})
    run_jobs()
    video = owner.get(path).json()
    assert video["status"] == "failed"
    assert video["error"]

    shared = owner.get(f"/api/share/{video['slug']}").json()
    assert shared["status"] == "failed"
    assert shared["video_url"] is None
    assert "error" not in shared

    assert owner.post(f"{path}/retry").status_code == 202
    assert owner.get(path).json()["status"] == "processing"


# --- transcription ------------------------------------------------------------------------


class BrokenTranscriber:
    def transcribe(self, wav):
        raise RuntimeError("whisper exploded")


@needs_ffmpeg
def test_transcription_failure_still_leaves_a_watchable_video(settings, tmp_path):
    app = create_app(settings, transcriber=BrokenTranscriber(), start_worker=False)
    with TestClient(app) as client:
        client.headers["Authorization"] = f"Bearer {TOKEN}"
        video = record(client, tmp_path, app.state.worker.run_pending)
        assert video["status"] == "ready"
        assert video["transcript_status"] == "failed"
        assert "whisper exploded" in video["transcript_error"]


class ScriptedTranscriber:
    """Runs one step per call. A step returns segments, or raises to fail."""

    def __init__(self, *steps):
        self.steps = list(steps)

    def transcribe(self, wav):
        return self.steps.pop(0)()


def fail():
    raise RuntimeError("whisper exploded")


def plays(client, slug: str) -> bool:
    shared = client.get(f"/api/share/{slug}").json()
    if shared["status"] != "ready" or not shared["video_url"]:
        return False
    return client.get(shared["video_url"], headers={"Range": "bytes=0-99"}).status_code == 206


@needs_ffmpeg
def test_retrying_a_transcript_never_takes_the_video_offline(settings, tmp_path, monkeypatch):
    played_during_retry = []

    def check_then(result):
        def step():
            played_during_retry.append(plays(client, video["slug"]))
            return result()

        return step

    transcriber = ScriptedTranscriber(
        fail, check_then(fail), check_then(lambda: [Segment(0, 1, "finally")])
    )
    app = create_app(settings, transcriber=transcriber, start_worker=False)
    with TestClient(app, headers={"Authorization": f"Bearer {TOKEN}"}) as client:
        video = record(client, tmp_path, app.state.worker.run_pending)
        path = f"/api/videos/{video['id']}"
        assert video["transcript_status"] == "failed"

        def no_encoding(*args, **kwargs):
            raise AssertionError("retrying a transcript must not encode the video again")

        monkeypatch.setattr(media, "transcode", no_encoding)

        for expected in ("failed", "ready"):
            retried = client.post(f"{path}/retry")
            assert retried.status_code == 202
            assert (retried.json()["status"], retried.json()["transcript_status"]) == ("ready", "pending")
            assert plays(client, video["slug"]), "while the retry waits its turn"
            assert client.post(f"{path}/retry").status_code == 409, "one retry at a time"
            app.state.worker.run_pending()
            assert plays(client, video["slug"]), f"after the retry ended as {expected}"
            assert client.get(path).json()["transcript_status"] == expected

        assert played_during_retry == [True, True]
        assert client.get("/api/videos/search", params={"q": "finally"}).json()


@needs_ffmpeg
def test_retry_that_cannot_read_the_video_only_fails_the_transcript(owner, app, tmp_path, run_jobs, monkeypatch):
    video = record(owner, tmp_path, run_jobs)

    def storage_down(*args):
        raise OSError("storage is unreachable")

    monkeypatch.setattr(app.state.storage, "materialize", storage_down)
    owner.post(f"/api/videos/{video['id']}/retry")
    run_jobs()
    after = owner.get(f"/api/videos/{video['id']}").json()
    assert (after["status"], after["transcript_status"]) == ("ready", "failed")
    assert "unreachable" in after["transcript_error"]


@needs_ffmpeg
def test_transcriber_none_skips_transcription(settings, tmp_path):
    app = create_app(settings.model_copy(update={"transcriber": "none"}), start_worker=False)
    with TestClient(app) as client:
        client.headers["Authorization"] = f"Bearer {TOKEN}"
        video = record(client, tmp_path, app.state.worker.run_pending)
        assert (video["status"], video["transcript_status"]) == ("ready", "skipped")


@needs_ffmpeg
def test_video_without_audio_skips_transcription(owner, tmp_path, run_jobs):
    video = record(owner, tmp_path, run_jobs, audio=False)
    assert (video["status"], video["transcript_status"]) == ("ready", "skipped")


@needs_ffmpeg
def test_reprocessing_does_not_duplicate_the_transcript(owner, tmp_path, run_jobs):
    video = record(owner, tmp_path, run_jobs)
    before = owner.get(f"/api/share/{video['slug']}").json()["segments"]
    owner.post(f"/api/videos/{video['id']}/retry")
    run_jobs()
    assert owner.get(f"/api/share/{video['slug']}").json()["segments"] == before


@needs_ffmpeg
def test_search_endpoint_finds_spoken_words(owner, tmp_path, run_jobs):
    video = record(owner, tmp_path, run_jobs)
    segment = owner.get(f"/api/share/{video['slug']}").json()["segments"][0]
    word = segment["text"].split()[0]
    [result] = owner.get("/api/videos/search", params={"q": word}).json()
    assert result["video"]["id"] == video["id"]
    assert result["matches"][0]["start_sec"] == segment["start_sec"]
    assert any(part["hit"] for part in result["matches"][0]["parts"])


# --- worker recovery ----------------------------------------------------------------------


@needs_ffmpeg
def test_job_interrupted_by_a_restart_is_finished_afterwards(owner, app, settings, tmp_path):
    slot = new_slot(owner)
    upload(owner, slot, make_webm(tmp_path / "c.webm").read_bytes())
    path = f"/api/videos/{slot['video']['id']}"
    owner.post(f"{path}/finalize", json={})
    with app.state.sessions() as db:
        db.query(ProcessingJob).update({"status": "running", "attempts": 1})
        db.commit()

    restarted = create_app(settings, start_worker=False)
    restarted.state.worker.run_pending()
    assert owner.get(path).json()["status"] == "ready"


def test_job_that_keeps_crashing_the_server_is_given_up(owner, app, settings):
    slot = new_slot(owner)
    upload(owner, slot, b"x")
    path = f"/api/videos/{slot['video']['id']}"
    owner.post(f"{path}/finalize", json={})
    with app.state.sessions() as db:
        db.query(ProcessingJob).update({"status": "running", "attempts": 3})
        db.commit()

    create_app(settings, start_worker=False)
    assert owner.get(path).json()["status"] == "failed"


def eventually(check, seconds: float = 20):
    deadline = time.monotonic() + seconds
    while time.monotonic() < deadline:
        if result := check():
            return result
        time.sleep(0.05)
    pytest.fail(f"still not true after {seconds} seconds")


@needs_ffmpeg
def test_slow_transcription_does_not_hold_up_the_next_video(settings, tmp_path):
    started, release = threading.Event(), threading.Event()

    def hold():
        started.set()
        assert release.wait(30)
        return [Segment(0, 1, "first")]

    transcriber = ScriptedTranscriber(hold, lambda: [Segment(0, 1, "second")])
    app = create_app(settings, transcriber=transcriber)  # with its real worker threads
    data = make_webm(tmp_path / "c.webm").read_bytes()

    def send(client, title):
        slot = new_slot(client, title)
        upload(client, slot, data)
        path = f"/api/videos/{slot['video']['id']}"
        client.post(f"{path}/finalize", json={})
        return lambda: client.get(path).json()

    with TestClient(app, headers={"Authorization": f"Bearer {TOKEN}"}) as client:
        try:
            first = send(client, "First")
            assert started.wait(20)
            second = send(client, "Second")
            eventually(lambda: second()["status"] == "ready", seconds=10)
            assert plays(client, second()["slug"])
            assert first()["transcript_status"] == "pending", "the first is still being transcribed"
            assert second()["transcript_status"] == "pending"
        finally:
            release.set()
        eventually(lambda: first()["transcript_status"] == second()["transcript_status"] == "ready")


@needs_ffmpeg
def test_restart_during_transcription_only_repeats_the_transcription(settings, tmp_path, monkeypatch):
    class ServerKilled(BaseException):
        pass

    def killed():
        raise ServerKilled

    app = create_app(settings, transcriber=ScriptedTranscriber(killed), start_worker=False)
    with TestClient(app, headers={"Authorization": f"Bearer {TOKEN}"}) as client:
        slot = new_slot(client)
        upload(client, slot, make_webm(tmp_path / "c.webm").read_bytes())
        path = f"/api/videos/{slot['video']['id']}"
        client.post(f"{path}/finalize", json={})
        with pytest.raises(ServerKilled):
            app.state.worker.run_pending()
        assert client.get(path).json()["transcript_status"] == "pending"

        def no_encoding(*args, **kwargs):
            raise AssertionError("the video was already finished")

        monkeypatch.setattr(media, "transcode", no_encoding)
        after = ScriptedTranscriber(lambda: [Segment(0, 1, "recovered")])
        create_app(settings, transcriber=after, start_worker=False).state.worker.run_pending()
        video = client.get(path).json()
        assert (video["status"], video["transcript_status"]) == ("ready", "ready")


@needs_ffmpeg
def test_restart_just_after_publishing_does_not_encode_again(owner, app, settings, tmp_path, run_jobs, monkeypatch):
    video = record(owner, tmp_path, run_jobs)
    with app.state.sessions() as db:
        db.query(ProcessingJob).filter_by(kind="process").update({"status": "running"})
        db.commit()

    encoded = []
    monkeypatch.setattr(media, "transcode", lambda *args: encoded.append(args))
    create_app(settings, start_worker=False).state.worker.run_pending()
    assert encoded == []
    assert owner.get(f"/api/videos/{video['id']}").json()["status"] == "ready"


# --- owner actions ------------------------------------------------------------------------


def test_rename(owner):
    path = f"/api/videos/{new_slot(owner)['video']['id']}"
    assert owner.patch(path, json={"title": " New name "}).json()["title"] == "New name"
    assert owner.patch(path, json={"title": "   "}).status_code == 422


def test_regenerating_the_slug_revokes_the_old_link(owner):
    video = new_slot(owner)["video"]
    assert owner.get(f"/api/share/{video['slug']}").status_code == 200
    fresh = owner.post(f"/api/videos/{video['id']}/regenerate-slug").json()
    assert fresh["slug"] != video["slug"]
    assert owner.get(f"/api/share/{video['slug']}").status_code == 404
    assert owner.get(f"/api/share/{fresh['slug']}").status_code == 200


@needs_ffmpeg
def test_delete_removes_rows_and_files(owner, settings, tmp_path, run_jobs):
    video = record(owner, tmp_path, run_jobs)
    assert [p for p in settings.storage_dir.rglob("*") if p.is_file()]
    assert owner.delete(f"/api/videos/{video['id']}").status_code == 204
    assert [p for p in settings.storage_dir.rglob("*") if p.is_file()] == []
    assert owner.get(f"/api/videos/{video['id']}").status_code == 404
    assert owner.get(f"/api/share/{video['slug']}").status_code == 404
    assert owner.get("/api/videos").json() == []


@needs_ffmpeg
def test_video_deleted_while_processing_leaves_no_files(owner, app, settings, tmp_path, monkeypatch):
    slot = new_slot(owner)
    upload(owner, slot, make_webm(tmp_path / "c.webm").read_bytes())
    path = f"/api/videos/{slot['video']['id']}"
    owner.post(f"{path}/finalize", json={})

    from app.worker import media

    real = media.thumbnail

    def delete_midway(*args, **kwargs):
        real(*args, **kwargs)
        assert owner.delete(path).status_code == 204

    monkeypatch.setattr(media, "thumbnail", delete_midway)
    app.state.worker.run_pending()
    assert [p for p in settings.storage_dir.rglob("*") if p.is_file()] == []


@needs_ffmpeg
def test_s3_mode_from_upload_to_delete(s3_settings, tmp_path):
    app = create_app(s3_settings, start_worker=False)
    storage = app.state.storage
    with TestClient(app) as client:
        client.headers["Authorization"] = f"Bearer {TOKEN}"
        slot = new_slot(client)
        target, path = slot["upload"], f"/api/videos/{slot['video']['id']}"
        assert client.post(f"{path}/finalize", json={}).status_code == 409

        data = make_webm(tmp_path / "c.webm").read_bytes()
        assert httpx.put(target["url"], content=data, headers=target["headers"]).is_success
        assert client.post(f"{path}/finalize", json={}).status_code == 202
        app.state.worker.run_pending()

        shared = client.get(f"/api/share/{slot['video']['slug']}").json()
        assert (shared["status"], shared["transcript_status"]) == ("ready", "ready")
        played = httpx.get(shared["video_url"], headers={"Range": "bytes=0-9"})
        assert played.status_code == 206
        assert played.headers["content-type"] == "video/mp4"
        assert httpx.get(shared["thumbnail_url"]).content[:2] == b"\xff\xd8"
        assert "Demo.mp4" in httpx.get(shared["download_url"]).headers["content-disposition"]
        assert list((s3_settings.data_dir / "tmp").iterdir()) == [], "temporary files are removed"

        keys = [f"videos/{slot['video']['id']}/{name}" for name in ("source.webm", "video.mp4", "thumb.jpg")]
        assert all(storage.size(key) for key in keys)
        assert client.delete(path).status_code == 204
        assert not any(storage.size(key) for key in keys)


# --- share page ---------------------------------------------------------------------------


def test_view_counter(owner, anon):
    video = new_slot(owner)["video"]
    assert anon.post(f"/api/share/{video['slug']}/view").json() == {"view_count": 1}
    assert anon.post(f"/api/share/{video['slug']}/view").json() == {"view_count": 2}
    assert anon.post("/api/share/missing/view").status_code == 404


def test_slugs_are_unguessable(owner):
    slugs = {new_slot(owner)["video"]["slug"] for _ in range(20)}
    assert len(slugs) == 20
    assert all(len(slug) >= 10 for slug in slugs)
