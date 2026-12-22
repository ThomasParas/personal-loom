import pytest

from app.models import TranscriptSegment, Video
from app.search import search_videos


@pytest.fixture
def db(app):
    with app.state.sessions() as session:
        yield session


def add(db, title: str, *lines: str) -> Video:
    video = Video(title=title, status="ready", mime_type="video/webm")
    video.segments = [
        TranscriptSegment(start_sec=i * 5.0, end_sec=i * 5.0 + 5, text=line)
        for i, line in enumerate(lines)
    ]
    db.add(video)
    db.commit()
    return video


def hit_words(parts) -> list[str]:
    return [p.text for p in parts if p.hit]


def test_spoken_word_returns_the_video_and_timestamp(db):
    demo = add(db, "Monday", "hello everyone", "the kubernetes rollout is done", "bye")
    add(db, "Tuesday", "nothing relevant here")
    [result] = search_videos(db, "kubernetes")
    assert result.video.id == demo.id
    [match] = result.matches
    assert match.start_sec == 5.0
    assert hit_words(match.parts) == ["kubernetes"]
    assert "".join(p.text for p in match.parts) == "the kubernetes rollout is done"


def test_title_match_is_highlighted(db):
    add(db, "Quarterly Budget", "unrelated words")
    [result] = search_videos(db, "budget")
    assert hit_words(result.title_parts) == ["Budget"]
    assert result.matches == []


def test_words_split_across_segments_still_match(db):
    video = add(db, "Sync", "so about the budget", "review that we did")
    add(db, "Other", "only budget here")
    results = search_videos(db, "budget review")
    assert [r.video.id for r in results] == [video.id]
    assert [m.start_sec for m in results[0].matches] == [0.0, 5.0]


def test_words_split_between_title_and_transcript_match(db):
    video = add(db, "Acme onboarding", "here is the invoice page")
    assert [r.video.id for r in search_videos(db, "acme invoice")] == [video.id]


def test_partial_word_matches_while_typing(db):
    add(db, "Sync", "the deployment failed")
    assert len(search_videos(db, "deplo")) == 1


@pytest.mark.parametrize("query", ['"', "a AND", "foo*", "NEAR(", "x:y", "-", "'; DROP TABLE videos"])
def test_fts_syntax_in_the_query_is_harmless(db, query):
    add(db, "Sync", "plain words")
    search_videos(db, query)


@pytest.mark.parametrize("query", ["", "   ", "!!!"])
def test_query_without_words_returns_nothing(db, query):
    add(db, "Sync", "plain words")
    assert search_videos(db, query) == []


def test_index_follows_rename_and_delete(db):
    video = add(db, "Oldname", "secret phrase")
    video.title = "Newname"
    db.commit()
    assert search_videos(db, "oldname") == []
    assert len(search_videos(db, "newname")) == 1
    db.delete(video)
    db.commit()
    assert search_videos(db, "newname") == []
    assert search_videos(db, "secret") == []
