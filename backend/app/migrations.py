"""Numbered changes to the database schema, applied in order when the server starts.

SQLite's user_version holds how many have been applied. To change a model, also append a migration
here. Never edit one that has been released: databases that already ran it will not run it again.
"""

import sqlite3
from contextlib import closing
from pathlib import Path

# Everything uses IF NOT EXISTS because the first release created these tables without recording a
# version, so its databases count as version 0 even though they already have them.
#
# Triggers keep the search index in step with the tables, whichever code path writes to them.
# transcript_fts is an "external content" table: it stores only the index, not a second copy of
# the text, so removing a row means handing FTS5 the old text to un-index.
INITIAL = [
    """CREATE TABLE IF NOT EXISTS videos (
        id VARCHAR(32) NOT NULL,
        slug VARCHAR(32) NOT NULL,
        title VARCHAR NOT NULL,
        status VARCHAR NOT NULL,
        error VARCHAR,
        transcript_status VARCHAR NOT NULL,
        transcript_error VARCHAR,
        created_at DATETIME NOT NULL,
        mime_type VARCHAR NOT NULL,
        trim_start_sec DOUBLE,
        trim_end_sec DOUBLE,
        duration_sec DOUBLE,
        width INTEGER,
        height INTEGER,
        size_bytes INTEGER,
        view_count INTEGER NOT NULL,
        PRIMARY KEY (id),
        UNIQUE (slug)
    )""",
    "CREATE INDEX IF NOT EXISTS ix_videos_created_at ON videos (created_at)",
    """CREATE TABLE IF NOT EXISTS transcript_segments (
        id INTEGER NOT NULL,
        video_id VARCHAR(32) NOT NULL,
        start_sec DOUBLE NOT NULL,
        end_sec DOUBLE NOT NULL,
        text VARCHAR NOT NULL,
        PRIMARY KEY (id),
        FOREIGN KEY(video_id) REFERENCES videos (id) ON DELETE CASCADE
    )""",
    "CREATE INDEX IF NOT EXISTS ix_transcript_segments_video_id ON transcript_segments (video_id)",
    """CREATE TABLE IF NOT EXISTS chapters (
        id INTEGER NOT NULL,
        video_id VARCHAR(32) NOT NULL,
        start_sec DOUBLE NOT NULL,
        title VARCHAR NOT NULL,
        PRIMARY KEY (id),
        FOREIGN KEY(video_id) REFERENCES videos (id) ON DELETE CASCADE
    )""",
    "CREATE INDEX IF NOT EXISTS ix_chapters_video_id ON chapters (video_id)",
    """CREATE TABLE IF NOT EXISTS processing_jobs (
        id INTEGER NOT NULL,
        video_id VARCHAR(32) NOT NULL,
        status VARCHAR NOT NULL,
        attempts INTEGER NOT NULL,
        error VARCHAR,
        created_at DATETIME NOT NULL,
        finished_at DATETIME,
        PRIMARY KEY (id),
        FOREIGN KEY(video_id) REFERENCES videos (id) ON DELETE CASCADE
    )""",
    "CREATE INDEX IF NOT EXISTS ix_processing_jobs_status ON processing_jobs (status)",
    "CREATE INDEX IF NOT EXISTS ix_processing_jobs_video_id ON processing_jobs (video_id)",
    """CREATE VIRTUAL TABLE IF NOT EXISTS transcript_fts USING fts5(
        text, content='transcript_segments', content_rowid='id',
        tokenize='unicode61 remove_diacritics 2')""",
    """CREATE TRIGGER IF NOT EXISTS segments_ai AFTER INSERT ON transcript_segments BEGIN
        INSERT INTO transcript_fts(rowid, text) VALUES (new.id, new.text);
    END""",
    """CREATE TRIGGER IF NOT EXISTS segments_ad AFTER DELETE ON transcript_segments BEGIN
        INSERT INTO transcript_fts(transcript_fts, rowid, text)
        VALUES ('delete', old.id, old.text);
    END""",
    """CREATE TRIGGER IF NOT EXISTS segments_au AFTER UPDATE OF text ON transcript_segments BEGIN
        INSERT INTO transcript_fts(transcript_fts, rowid, text)
        VALUES ('delete', old.id, old.text);
        INSERT INTO transcript_fts(rowid, text) VALUES (new.id, new.text);
    END""",
    """CREATE VIRTUAL TABLE IF NOT EXISTS title_fts USING fts5(
        title, video_id UNINDEXED, tokenize='unicode61 remove_diacritics 2')""",
    """CREATE TRIGGER IF NOT EXISTS videos_ai AFTER INSERT ON videos BEGIN
        INSERT INTO title_fts(title, video_id) VALUES (new.title, new.id);
    END""",
    """CREATE TRIGGER IF NOT EXISTS videos_ad AFTER DELETE ON videos BEGIN
        DELETE FROM title_fts WHERE video_id = old.id;
    END""",
    """CREATE TRIGGER IF NOT EXISTS videos_au AFTER UPDATE OF title ON videos BEGIN
        UPDATE title_fts SET title = new.title WHERE video_id = old.id;
    END""",
]

JOB_KINDS = [
    "ALTER TABLE processing_jobs ADD COLUMN kind VARCHAR NOT NULL DEFAULT 'process'",
    # One job used to do both. If the video is already up, only its transcript is left to do.
    """UPDATE processing_jobs SET kind = 'transcribe' WHERE status IN ('queued', 'running')
       AND video_id IN (SELECT id FROM videos WHERE status = 'ready')""",
]

MIGRATIONS: list[list[str]] = [INITIAL, JOB_KINDS]


def migrate(path: Path) -> None:
    # isolation_level=None leaves transactions to us. Python would otherwise not open one for
    # schema changes, and a migration that failed halfway would leave the first half behind.
    with closing(sqlite3.connect(path, isolation_level=None, timeout=10)) as db:
        [version] = db.execute("PRAGMA user_version").fetchone()
        if version > len(MIGRATIONS):
            raise RuntimeError(
                f"{path} was written by a newer version of Personal Loom. "
                "Update the app, or restore a backup made with this version."
            )
        for number, statements in enumerate(MIGRATIONS[version:], version + 1):
            db.execute("BEGIN IMMEDIATE")
            try:
                for statement in statements:
                    db.execute(statement)
                db.execute(f"PRAGMA user_version = {number}")
            except BaseException:
                db.execute("ROLLBACK")
                raise
            db.execute("COMMIT")
