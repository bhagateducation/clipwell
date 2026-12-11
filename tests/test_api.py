import pytest
from fastapi.testclient import TestClient

from server import main
from server.resolvers import Media, ResolveError, Result, is_cdn_url, parse_link


@pytest.mark.parametrize("raw,kind,code", [
    ("https://www.instagram.com/reel/C9xY2kLpQ4a/", "reel", "C9xY2kLpQ4a"),
    ("instagram.com/p/AbC_123/?igsh=xyz", "post", "AbC_123"),
    ("https://www.instagram.com/someone/reel/C9xY2kLpQ4a", "reel", "C9xY2kLpQ4a"),
    ("https://instagram.com/reels/Zz9/", "reel", "Zz9"),
    ("https://www.instagram.com/stories/some.user/3456789012/", "story", "3456789012"),
])
def test_parse_link_ok(raw, kind, code):
    link = parse_link(raw)
    assert (link.kind, link.code) == (kind, code)
    assert link.url.startswith("https://www.instagram.com/")


@pytest.mark.parametrize("raw", [
    "", "https://evil.com/reel/abc/", "https://www.instagram.com/someone/",
    "https://instagram.com.evil.com/p/abc/", "javascript:alert(1)",
])
def test_parse_link_rejects(raw):
    with pytest.raises(ResolveError):
        parse_link(raw)


def test_cdn_allowlist():
    assert is_cdn_url("https://scontent-lhr8-1.cdninstagram.com/v/t51/x.mp4")
    assert is_cdn_url("https://instagram.fxyz1-1.fna.fbcdn.net/v/x.jpg")
    assert not is_cdn_url("http://scontent.cdninstagram.com/x.mp4")
    assert not is_cdn_url("https://cdninstagram.com.evil.com/x.mp4")
    assert not is_cdn_url("https://169.254.169.254/latest/meta-data")


class FakeResolver:
    name = "fake"

    async def resolve(self, link):
        return Result("reel", "someone", "hi", 12.0, "https://a.cdninstagram.com/t.jpg", [
            Media("HD video", "1080p · MP4", "mp4", url="https://a.cdninstagram.com/v.mp4"),
            Media("Bad", "x", "mp4", url="https://evil.com/v.mp4"),
        ])


@pytest.fixture
def client():
    main.results.clear(); main.files.clear(); main.hits.clear()
    with TestClient(main.app) as c:
        main.app.state.resolvers = [FakeResolver()]
        yield c


def test_resolve_and_filters_non_cdn(client):
    r = client.post("/api/resolve", json={"url": "https://www.instagram.com/reel/ABC/"})
    assert r.status_code == 200, r.text
    j = r.json()
    assert j["author"] == "someone" and j["thumbnail"].startswith("/api/file/")
    assert [m["label"] for m in j["media"]] == ["HD video"]  # evil.com dropped


def test_resolve_bad_link(client):
    r = client.post("/api/resolve", json={"url": "https://example.com/x"})
    assert r.status_code == 422 and "error" in r.json()


def test_unknown_file_token(client):
    assert client.get("/api/file/nope").status_code == 410


def test_rate_limit(client):
    main.RATE = 3
    try:
        codes = [client.post("/api/resolve", json={"url": "bad"}).status_code for _ in range(4)]
        assert codes[-1] == 429
    finally:
        main.RATE = 20


def test_no_resolver_configured(client):
    main.app.state.resolvers = []
    r = client.post("/api/resolve", json={"url": "https://www.instagram.com/p/XYZ/"})
    assert r.status_code == 503
