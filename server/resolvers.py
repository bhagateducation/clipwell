"""Turn a post link into a list of downloadable files.

Two resolvers:
- GraphResolver: the official Instagram API (Instagram Login). Only sees media
  of the account whose access token you configure. Fully within the platform's terms.
- YtdlpResolver: uses the open-source yt-dlp extractor for public posts.
  Off unless ENABLE_YTDLP=1. Automated access to other people's content may
  break the platform's terms; turn it on only where you are allowed to.
"""
from __future__ import annotations

import asyncio
import os
import re
from dataclasses import dataclass, field
from urllib.parse import urlparse

import httpx

SHORTCODE_RE = re.compile(
    r"^/(?:[\w.]+/)?(p|reel|reels|tv)/([\w-]+)/?$|^/stories/([\w.]+)/(\d+)/?$"
)
ALLOWED_HOSTS = {"instagram.com", "www.instagram.com", "m.instagram.com", "instagr.am"}
# Files may only be fetched from the platform's own CDNs (blocks SSRF).
CDN_SUFFIXES = (".cdninstagram.com", ".fbcdn.net")


class ResolveError(Exception):
    def __init__(self, message: str, status: int = 422):
        super().__init__(message)
        self.status = status


@dataclass
class Link:
    url: str  # normalised
    kind: str  # post | reel | tv | story
    code: str  # shortcode or story id
    user: str | None = None


@dataclass
class Media:
    label: str
    detail: str
    ext: str
    url: str | None = None  # direct CDN url
    ytdlp: tuple[str, str] | None = None  # (post url, format spec) to fetch via yt-dlp
    size: int | None = None


@dataclass
class Result:
    type: str
    author: str | None
    caption: str | None
    duration: float | None
    thumbnail: str | None
    media: list[Media] = field(default_factory=list)


def parse_link(raw: str) -> Link:
    raw = (raw or "").strip()
    if len(raw) > 500:
        raise ResolveError("That link is too long.")
    if not raw.startswith(("http://", "https://")):
        raw = "https://" + raw
    u = urlparse(raw)
    if (u.hostname or "").lower() not in ALLOWED_HOSTS:
        raise ResolveError("Paste a link to an Instagram post, reel or story.")
    m = SHORTCODE_RE.match(u.path)
    if not m:
        raise ResolveError("That doesn't look like a post, reel or story link.")
    if m.group(1):
        kind = {"reels": "reel"}.get(m.group(1), m.group(1))
        kind = "post" if kind == "p" else kind
        code = m.group(2)
        path = "reel" if kind == "reel" else ("tv" if kind == "tv" else "p")
        return Link(f"https://www.instagram.com/{path}/{code}/", kind, code)
    user, sid = m.group(3), m.group(4)
    return Link(f"https://www.instagram.com/stories/{user}/{sid}/", "story", sid, user)


def is_cdn_url(url: str) -> bool:
    u = urlparse(url)
    host = (u.hostname or "").lower()
    return u.scheme == "https" and host.endswith(CDN_SUFFIXES)


def _mb(n: int | None) -> str:
    return f" · {n / 1_048_576:.1f} MB" if n else ""


# ---------------------------------------------------------------- Graph API
class GraphResolver:
    name = "graph"
    BASE = "https://graph.instagram.com/v21.0"
    FIELDS = (
        "id,caption,media_type,media_url,thumbnail_url,permalink,username,"
        "children{media_type,media_url,thumbnail_url}"
    )

    def __init__(self, token: str, client: httpx.AsyncClient):
        self.token = token
        self.client = client

    async def resolve(self, link: Link) -> Result | None:
        if link.kind == "story":
            item = await self._find("me/stories", lambda it: it.get("id") == link.code)
        else:
            item = await self._find(
                "me/media", lambda it: f"/{link.code}/" in (it.get("permalink") or "")
            )
        if not item:
            return None  # not this account's media; let the next resolver try
        kids = (item.get("children") or {}).get("data") or [item]
        media = []
        for i, c in enumerate(kids, 1):
            video = c.get("media_type") == "VIDEO"
            name = f"Item {i}" if len(kids) > 1 else ("Video" if video else "Photo")
            media.append(Media(name, "Original · MP4" if video else "Original · JPG",
                               "mp4" if video else "jpg", url=c.get("media_url")))
        kind = {"CAROUSEL_ALBUM": "carousel", "VIDEO": "reel" if link.kind == "reel" else "video",
                "IMAGE": "photo"}.get(item.get("media_type"), link.kind)
        return Result(kind, item.get("username"), item.get("caption"), None,
                      item.get("thumbnail_url") or item.get("media_url"), media)

    async def _find(self, edge: str, match) -> dict | None:
        url = f"{self.BASE}/{edge}"
        params = {"fields": self.FIELDS, "limit": 50, "access_token": self.token}
        for _ in range(10):  # up to 500 recent items
            r = await self.client.get(url, params=params)
            if r.status_code != 200:
                raise ResolveError("The Instagram API rejected the access token.", 502)
            body = r.json()
            for it in body.get("data", []):
                if match(it):
                    return it
            url = (body.get("paging") or {}).get("next")
            params = None
            if not url:
                return None
        return None


# ---------------------------------------------------------------- yt-dlp
class YtdlpResolver:
    name = "ytdlp"

    def __init__(self, cookies: str | None = None):
        self.cookies = cookies

    def opts(self, **extra) -> dict:
        o = {"quiet": True, "no_warnings": True, "skip_download": True, "noplaylist": False}
        if self.cookies:
            o["cookiefile"] = self.cookies
        o.update(extra)
        return o

    async def resolve(self, link: Link) -> Result | None:
        import yt_dlp

        def run():
            with yt_dlp.YoutubeDL(self.opts()) as ydl:
                return ydl.extract_info(link.url, download=False)

        try:
            info = await asyncio.to_thread(run)
        except yt_dlp.utils.DownloadError as e:
            msg = str(e)
            if "login" in msg.lower() or "rate" in msg.lower():
                raise ResolveError("Instagram asked for a login. The post may be private, "
                                   "or the server needs cookies (see README).", 502)
            if "no video" in msg.lower():
                raise ResolveError("This post has no video to save.", 404)
            raise ResolveError("Couldn't find that post. It may be private or deleted.", 404)

        entries = info.get("entries") or [info]
        entries = [e for e in entries if e]
        media: list[Media] = []
        for i, e in enumerate(entries, 1):
            prefix = f"Item {i} · " if len(entries) > 1 else ""
            media += self._options(e, prefix)
        first = entries[0]
        kind = "carousel" if len(entries) > 1 else link.kind
        return Result(kind, first.get("uploader_id") or first.get("channel") or info.get("uploader"),
                      (first.get("description") or info.get("description") or "")[:300] or None,
                      first.get("duration"), first.get("thumbnail"), media)

    def _options(self, e: dict, prefix: str) -> list[Media]:
        fmts = e.get("formats") or []
        url = e.get("webpage_url") or e.get("original_url")
        both = [f for f in fmts if f.get("vcodec") not in (None, "none")
                and f.get("acodec") not in (None, "none") and f.get("url")]
        vonly = [f for f in fmts if f.get("vcodec") not in (None, "none")]
        aonly = [f for f in fmts if f.get("vcodec") == "none" and f.get("acodec") not in (None, "none")]
        h = lambda f: f.get("height") or 0
        out: list[Media] = []
        best_v = max(vonly, key=h, default=None)
        best_both = max(both, key=h, default=None)
        if best_v and (not best_both or h(best_v) > h(best_both)):
            # Highest quality is split into video + audio: merge on the server with ffmpeg.
            out.append(Media(prefix + "HD video", f"{h(best_v)}p · MP4", "mp4",
                             ytdlp=(url, "bv*+ba/b")))
        for f in sorted(both, key=h, reverse=True)[:2]:
            size = f.get("filesize") or f.get("filesize_approx")
            label = "HD video" if not out and h(f) >= 1000 else "Standard"
            out.append(Media(prefix + label, f"{h(f)}p · MP4{_mb(size)}", "mp4", url=f["url"], size=size))
        if aonly and not prefix:
            out.append(Media("Audio only", "M4A", "m4a", ytdlp=(url, "ba[ext=m4a]/ba")))
        if not fmts and e.get("url"):
            out.append(Media(prefix + "Original", e.get("ext", "file").upper(), e.get("ext", "bin"), url=e["url"]))
        if e.get("thumbnail") and not prefix:
            out.append(Media("Cover image", "JPG", "jpg", url=e["thumbnail"]))
        return out

    async def download(self, url: str, fmt: str, folder: str) -> str:
        import yt_dlp

        def run():
            o = self.opts(skip_download=False, format=fmt, noplaylist=True,
                          outtmpl=os.path.join(folder, "%(id)s.%(ext)s"),
                          merge_output_format="mp4")
            with yt_dlp.YoutubeDL(o) as ydl:
                info = ydl.extract_info(url, download=True)
                return ydl.prepare_filename(info)

        path = await asyncio.to_thread(run)
        if not os.path.exists(path):  # merged output changes the extension
            base = os.path.splitext(path)[0]
            for ext in ("mp4", "m4a", "webm", "mkv"):
                if os.path.exists(f"{base}.{ext}"):
                    return f"{base}.{ext}"
        return path
