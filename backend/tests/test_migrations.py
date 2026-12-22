import sqlite3
from contextlib import closing
from pathlib import Path

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import create_engine, inspect

from app import migrations
from app.main import create_app
from app.models import Base

from .conftest import TOKEN

OLD_SCHEMA = (Path(__file__).parent / "fixtures" / "schema_32a031e.sql").read_text()


def fill(db: sqlite3.Connection, video_id: str, slug: str, title: str, words: str) -> None:
    db.execute(
        """INSERT INTO videos (id, slug, title, status, transcript_status, created_at, mime_type,
                               duration_sec, width, height, size_bytes, view_count)
           VALUES (?, ?, ?, 'ready', 'ready', '2026-12-01 09:00:00.000000', 'video/webm',
                   12.5, 1280, 720, 4096, 3)""",
        (video_id, slug, title),
    )
    db.execute(
        "INSERT INTO transcript_segments (video_id, start_sec, end_sec, text) VALUES (?, 4, 9, ?)",
        (video_id, words),
    )
    db.execute(
        """INSERT INTO processing_jobs (video_id, status, attempts, created_at)
           VALUES (?, 'done', 1, '2026-12-01 09:00:00.000000')""",
        (video_id,),
    )


@pytest.fixture
def old_database(settings):
    """A database as commit 32a031e left it, holding one finished video with a transcript."""
    settings.data_dir.mkdir()
    path = settings.data_dir / "loom.db"
    with closing(sqlite3.connect(path)) as db:
        db.executescript(OLD_SCHEMA)
        fill(db, "old-video", "old-slug", "Roadmap review", "the kubernetes rollout is done")
        db.commit()
    return path


def test_library_from_before_migrations_still_works(old_database, settings):
    app = create_app(settings, start_worker=False)
    with TestClient(app, headers={"Authorization": f"Bearer {TOKEN}"}) as client:
        [video] = client.get("/api/videos").json()
        assert (video["title"], video["view_count"]) == ("Roadmap review", 3)

        [spoken] = client.get("/api/videos/search", params={"q": "kubernetes"}).json()
        assert spoken["matches"][0]["start_sec"] == 4
        [titled] = client.get("/api/videos/search", params={"q": "roadmap"}).json()
        assert titled["video"]["id"] == "old-video"

        shared = client.get("/api/share/old-slug").json()
        assert shared["segments"][0]["text"] == "the kubernetes rollout is done"
        assert shared["video_url"]

        # The search index must keep following changes, not only answer from what was there.
        client.patch("/api/videos/old-video", json={"title": "Renamed"})
        assert client.get("/api/videos/search", params={"q": "renamed"}).json()
        assert client.delete("/api/videos/old-video").status_code == 204
        assert client.get("/api/videos/search", params={"q": "kubernetes"}).json() == []


def test_transcription_interrupted_by_the_update_is_all_that_is_repeated(old_database, settings):
    with closing(sqlite3.connect(old_database)) as db:
        fill(db, "waiting", "waiting", "Waiting", "x")
        db.execute("UPDATE processing_jobs SET status = 'running' WHERE video_id = 'waiting'")
        db.commit()
    migrations.migrate(old_database)
    with closing(sqlite3.connect(old_database)) as db:
        kinds = dict(db.execute("SELECT video_id, kind FROM processing_jobs"))
    assert kinds == {"old-video": "process", "waiting": "transcribe"}


def schema(path: Path) -> dict:
    inspector = inspect(create_engine(f"sqlite:///{path}"))
    return {
        table: (
            {c["name"]: (str(c["type"]), c["nullable"]) for c in inspector.get_columns(table)},
            sorted((i["name"], tuple(i["column_names"])) for i in inspector.get_indexes(table)),
            [(f["constrained_columns"], f["options"]) for f in inspector.get_foreign_keys(table)],
        )
        for table in Base.metadata.tables
    }


def test_upgraded_and_new_databases_both_match_the_models(old_database, settings, tmp_path):
    """Fails when a model changes and nobody writes the migration for it."""
    create_app(settings, start_worker=False)
    fresh = settings.model_copy(update={"data_dir": tmp_path / "fresh"})
    create_app(fresh, start_worker=False)
    models = tmp_path / "models.db"
    Base.metadata.create_all(create_engine(f"sqlite:///{models}"))

    assert schema(old_database) == schema(models)
    assert schema(fresh.data_dir / "loom.db") == schema(models)


def test_failed_migration_changes_nothing(old_database, monkeypatch):
    broken = [*migrations.MIGRATIONS, ["ALTER TABLE videos ADD COLUMN extra VARCHAR", "NOT SQL"]]
    monkeypatch.setattr(migrations, "MIGRATIONS", broken)
    with pytest.raises(sqlite3.OperationalError):
        migrations.migrate(old_database)
    with closing(sqlite3.connect(old_database)) as db:
        assert db.execute("PRAGMA user_version").fetchone() == (len(broken) - 1,)
        assert "extra" not in [row[1] for row in db.execute("PRAGMA table_info(videos)")]


def test_database_from_a_newer_version_is_refused(old_database):
    with closing(sqlite3.connect(old_database)) as db:
        db.execute("PRAGMA user_version = 999")
    with pytest.raises(RuntimeError, match="newer version"):
        migrations.migrate(old_database)
