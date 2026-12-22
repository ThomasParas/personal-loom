import re
from dataclasses import dataclass, field

from sqlalchemy import select, text
from sqlalchemy.orm import Session

from .models import Video

MATCHES_PER_VIDEO = 5
MAX_VIDEOS = 50
# Control characters mark hits inside FTS5's output. They cannot appear in the UI by accident,
# and the frontend receives structured parts, so no HTML ever travels in a search result.
OPEN, CLOSE = "\x02", "\x03"


@dataclass
class Part:
    text: str
    hit: bool


@dataclass
class Match:
    start_sec: float
    parts: list[Part]


@dataclass
class SearchResult:
    video: Video
    title_parts: list[Part]
    matches: list[Match] = field(default_factory=list)


def split_parts(marked: str) -> list[Part]:
    pieces = re.split(f"({OPEN}[^{CLOSE}]*{CLOSE})", marked)
    return [Part(p.strip(OPEN + CLOSE), p.startswith(OPEN)) for p in pieces if p]


def search_videos(db: Session, query: str) -> list[SearchResult]:
    """Videos where every query word appears in the title or anywhere in the transcript.

    Words are matched per video rather than per segment because Whisper splits speech at
    arbitrary points: "budget review" may well straddle two segments.
    """
    # Quoting each word makes it a literal, so FTS5 operators in user input have no effect.
    # The trailing * matches prefixes, which gives results while the user is still typing.
    words = [f'"{word}"*' for word in re.findall(r"\w+", query)][:12]
    if not words:
        return []

    matching: set[str] | None = None
    for word in words:
        ids = set(
            db.scalars(
                text(
                    """SELECT video_id FROM title_fts WHERE title_fts MATCH :word
                    UNION
                    SELECT s.video_id FROM transcript_fts
                    JOIN transcript_segments s ON s.id = transcript_fts.rowid
                    WHERE transcript_fts MATCH :word"""
                ),
                {"word": word},
            )
        )
        matching = ids if matching is None else matching & ids
        if not matching:
            return []

    videos = db.scalars(
        select(Video).where(Video.id.in_(matching)).order_by(Video.created_at.desc()).limit(MAX_VIDEOS)
    )
    results = {v.id: SearchResult(v, [Part(v.title, False)]) for v in videos}

    params = {"any": " OR ".join(words), "open": OPEN, "close": CLOSE}
    titles = db.execute(
        text(
            """SELECT video_id, highlight(title_fts, 0, :open, :close)
            FROM title_fts WHERE title_fts MATCH :any"""
        ),
        params,
    )
    for video_id, marked in titles:
        if video_id in results:
            results[video_id].title_parts = split_parts(marked)

    # bm25 puts the segments that match the most (and rarest) words first.
    lines = db.execute(
        text(
            """SELECT s.video_id, s.start_sec, highlight(transcript_fts, 0, :open, :close)
            FROM transcript_fts JOIN transcript_segments s ON s.id = transcript_fts.rowid
            WHERE transcript_fts MATCH :any ORDER BY bm25(transcript_fts)"""
        ),
        params,
    )
    for video_id, start_sec, marked in lines:
        result = results.get(video_id)
        if result and len(result.matches) < MATCHES_PER_VIDEO:
            result.matches.append(Match(start_sec, split_parts(marked)))
    for result in results.values():
        result.matches.sort(key=lambda match: match.start_sec)
    return list(results.values())
