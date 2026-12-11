"""Clipwell API: resolve a post link and stream its files to the browser.

Run:  uvicorn server.main:app --reload
"""
from __future__ import annotations

import os
import re
import secrets
import shutil
import tempfile
import time
from collections import defaultdict, deque
from contextlib import asynccontextmanager
from pathlib import Path

import httpx
from fastapi import FastAPI, HTTPException, Request
from fastapi.responses import FileResponse, JSONResponse, StreamingResponse
from pydantic import BaseModel
from starlette.background import BackgroundTask

from .resolvers import (GraphResolver, Link, Media, ResolveError, YtdlpResolver,
                        is_cdn_url, parse_link)

ROOT = Path(__file__).resolve().parent.parent
CACHE_TTL = int(os.getenv("CACHE_TTL", "600"))
RATE = int(os.getenv("RATE_LIMIT_PER_MIN", "20"))
UA = ("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
      "(KHTML, like Gecko) Chrome/131.0 Safari/537.36")

results: dict[str, tuple[float, dict]] = {}  # normalised url -> (expires, response)
files: dict[str, tuple[float, Media, str]] = {}  # token -> (expires, media, filename)
hits: dict[str, deque] = defaultdict(deque)


@asynccontextmanager
async def lifespan(app: FastAPI):
    app.state.http = httpx.AsyncClient(timeout=30, follow_redirects=True, headers={"User-Agent": UA})
    app.state.resolvers = []
    if os.getenv("IG_ACCESS_TOKEN"):
        app.state.resolvers.append(GraphResolver(os.environ["IG_ACCESS_TOKEN"], app.state.http))
    app.state.ytdlp = None
    if os.getenv("ENABLE_YTDLP") == "1":
        app.state.ytdlp = YtdlpResolver(os.getenv("YTDLP_COOKIES") or None)
        app.state.resolvers.append(app.state.ytdlp)
    yield
    await app.state.http.aclose()


app = FastAPI(title="Clipwell API", lifespan=lifespan, docs_url="/api/docs", openapi_url="/api/openapi.json")


class ResolveIn(BaseModel):
    url: str


def client_ip(req: Request) -> str:
    return req.client.host if req.client else "?"


def rate_limit(req: Request) -> None:
    q, now = hits[client_ip(req)], time.monotonic()
    while q and now - q[0] > 60:
        q.popleft()
    if len(q) >= RATE:
        raise HTTPException(429, "Too many requests. Try again in a minute.")
    q.append(now)


def sweep() -> None:
    now = time.time()
    for store in (results, files):
        for k in [k for k, v in store.items() if v[0] < now]:
            store.pop(k, None)


def safe_name(s: str | None) -> str:
    return re.sub(r"[^\w.-]+", "_", s or "clipwell")[:60].strip("_") or "clipwell"


def register(m: Media, stem: str) -> str:
    tok = secrets.token_urlsafe(16)
    files[tok] = (time.time() + CACHE_TTL, m, f"{stem}.{m.ext}")
    return f"/api/file/{tok}"


@app.get("/api/health")
async def health(req: Request):
    return {"ok": True, "resolvers": [r.name for r in req.app.state.resolvers]}


@app.post("/api/resolve")
async def resolve(body: ResolveIn, req: Request):
    rate_limit(req)
    sweep()
    try:
        link: Link = parse_link(body.url)
    except ResolveError as e:
        raise HTTPException(e.status, str(e))
    if (hit := results.get(link.url)) and hit[0] > time.time():
        return hit[1]
    if not req.app.state.resolvers:
        raise HTTPException(503, "No resolver is configured on the server. Set IG_ACCESS_TOKEN "
                                 "or ENABLE_YTDLP=1 (see README).")
    res = None
    try:
        for r in req.app.state.resolvers:
            res = await r.resolve(link)
            if res:
                break
    except ResolveError as e:
        raise HTTPException(e.status, str(e))
    if not res or not res.media:
        raise HTTPException(404, "Couldn't find downloadable media in that post. "
                                 "It may be private, deleted, or not from your account.")
    stem = safe_name(f"{res.author or 'clipwell'}_{link.code}")
    out = {
        "type": res.type,
        "author": res.author,
        "caption": res.caption,
        "duration": res.duration,
        "thumbnail": register(Media("thumb", "", "jpg", url=res.thumbnail), stem + "_cover")
        if res.thumbnail and is_cdn_url(res.thumbnail) else None,
        "media": [
            {"label": m.label, "detail": m.detail, "ext": m.ext,
             "file": register(m, f"{stem}_{i}" if len(res.media) > 1 else stem)}
            for i, m in enumerate(res.media, 1)
            if m.ytdlp or (m.url and is_cdn_url(m.url))
        ],
    }
    results[link.url] = (time.time() + CACHE_TTL, out)
    return out


@app.get("/api/file/{token}")
async def file(token: str, req: Request, inline: int = 0):
    entry = files.get(token)
    if not entry or entry[0] < time.time():
        raise HTTPException(410, "This download link expired. Paste the post link again.")
    _, m, name = entry
    disp = "inline" if inline else "attachment"
    headers = {"Content-Disposition": f'{disp}; filename="{name}"', "Cache-Control": "private, max-age=300"}

    if m.ytdlp:
        yt = req.app.state.ytdlp
        if not yt:
            raise HTTPException(503, "yt-dlp is not enabled.")
        tmp = tempfile.mkdtemp(prefix="clipwell_")
        try:
            path = await yt.download(*m.ytdlp, tmp)
        except Exception:
            shutil.rmtree(tmp, ignore_errors=True)
            raise HTTPException(502, "Couldn't prepare that file. Try another quality.")
        return FileResponse(path, filename=name, content_disposition_type=disp,
                            background=BackgroundTask(shutil.rmtree, tmp, ignore_errors=True))

    if not m.url or not is_cdn_url(m.url):
        raise HTTPException(400, "Blocked file host.")
    http: httpx.AsyncClient = req.app.state.http
    upstream = await http.send(http.build_request("GET", m.url, headers={"Referer": "https://www.instagram.com/"}),
                               stream=True)
    if upstream.status_code != 200 or not is_cdn_url(str(upstream.url)):
        await upstream.aclose()
        raise HTTPException(502, "The file host refused the download. Paste the link again.")
    for h in ("content-type", "content-length"):
        if h in upstream.headers:
            headers[h] = upstream.headers[h]
    return StreamingResponse(upstream.aiter_bytes(64 * 1024), headers=headers,
                             media_type=upstream.headers.get("content-type"),
                             background=BackgroundTask(upstream.aclose))


@app.exception_handler(HTTPException)
async def http_error(_: Request, exc: HTTPException):
    return JSONResponse({"error": exc.detail}, status_code=exc.status_code)


@app.get("/")
async def index():
    return FileResponse(ROOT / "index.html")
