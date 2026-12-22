-- The database schema exactly as commit 32a031e created it, before migrations existed.
-- Do not edit: it stands for databases that are already out there.
CREATE TABLE videos (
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
);

CREATE INDEX ix_videos_created_at ON videos (created_at);

CREATE TABLE transcript_segments (
    id INTEGER NOT NULL, 
    video_id VARCHAR(32) NOT NULL, 
    start_sec DOUBLE NOT NULL, 
    end_sec DOUBLE NOT NULL, 
    text VARCHAR NOT NULL, 
    PRIMARY KEY (id), 
    FOREIGN KEY(video_id) REFERENCES videos (id) ON DELETE CASCADE
);

CREATE INDEX ix_transcript_segments_video_id ON transcript_segments (video_id);

CREATE TABLE chapters (
    id INTEGER NOT NULL, 
    video_id VARCHAR(32) NOT NULL, 
    start_sec DOUBLE NOT NULL, 
    title VARCHAR NOT NULL, 
    PRIMARY KEY (id), 
    FOREIGN KEY(video_id) REFERENCES videos (id) ON DELETE CASCADE
);

CREATE INDEX ix_chapters_video_id ON chapters (video_id);

CREATE TABLE processing_jobs (
    id INTEGER NOT NULL, 
    video_id VARCHAR(32) NOT NULL, 
    status VARCHAR NOT NULL, 
    attempts INTEGER NOT NULL, 
    error VARCHAR, 
    created_at DATETIME NOT NULL, 
    finished_at DATETIME, 
    PRIMARY KEY (id), 
    FOREIGN KEY(video_id) REFERENCES videos (id) ON DELETE CASCADE
);

CREATE INDEX ix_processing_jobs_status ON processing_jobs (status);

CREATE INDEX ix_processing_jobs_video_id ON processing_jobs (video_id);

CREATE VIRTUAL TABLE transcript_fts USING fts5(
        text, content='transcript_segments', content_rowid='id',
        tokenize='unicode61 remove_diacritics 2');

CREATE TRIGGER segments_ai AFTER INSERT ON transcript_segments BEGIN
        INSERT INTO transcript_fts(rowid, text) VALUES (new.id, new.text);
    END;

CREATE TRIGGER segments_ad AFTER DELETE ON transcript_segments BEGIN
        INSERT INTO transcript_fts(transcript_fts, rowid, text)
        VALUES ('delete', old.id, old.text);
    END;

CREATE TRIGGER segments_au AFTER UPDATE OF text ON transcript_segments BEGIN
        INSERT INTO transcript_fts(transcript_fts, rowid, text)
        VALUES ('delete', old.id, old.text);
        INSERT INTO transcript_fts(rowid, text) VALUES (new.id, new.text);
    END;

CREATE VIRTUAL TABLE title_fts USING fts5(
        title, video_id UNINDEXED, tokenize='unicode61 remove_diacritics 2');

CREATE TRIGGER videos_ai AFTER INSERT ON videos BEGIN
        INSERT INTO title_fts(title, video_id) VALUES (new.title, new.id);
    END;

CREATE TRIGGER videos_ad AFTER DELETE ON videos BEGIN
        DELETE FROM title_fts WHERE video_id = old.id;
    END;

CREATE TRIGGER videos_au AFTER UPDATE OF title ON videos BEGIN
        UPDATE title_fts SET title = new.title WHERE video_id = old.id;
    END;

