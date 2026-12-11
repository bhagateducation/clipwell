# Clipwell

A web tool that saves videos, reels and photos from an Instagram post link.
One HTML page (`index.html`) and a small FastAPI server (`server/`).

## Run it

```powershell
python -m venv .venv
.\.venv\Scripts\pip install -r requirements.txt
copy .env.example .env   # then fill it in
.\.venv\Scripts\python -m uvicorn server.main:app --env-file .env --port 8000
```

Open http://localhost:8000. API docs: http://localhost:8000/api/docs.

If you open `index.html` on its own, without the server, it runs in demo mode with sample results.

## How links are resolved

| Resolver | Turn on with | Covers | Terms |
|---|---|---|---|
| Official Instagram API | `IG_ACCESS_TOKEN` | Posts, reels, carousels and stories of the account that owns the token | Within Instagram's terms |
| yt-dlp | `ENABLE_YTDLP=1` | Public posts and reels from any account | Automated access may break Instagram's Terms of Use; Instagram also blocks it often |

The server tries them in that order. To get a token, create a Meta app with the
"Instagram API with Instagram login" product and generate a long-lived token.
For ffmpeg, which merges the HD video and audio streams, install it and put it on your PATH.

If yt-dlp starts failing with "login required", you can set `YTDLP_COOKIES` to a
Netscape-format cookies file. This uses a real account's session, which Instagram
may restrict or ban: use a throwaway account and never commit the file.

## API

- `POST /api/resolve` with `{ "url": "<post link>" }` returns the author, caption,
  a thumbnail, and a `media` list, each with a `/api/file/{token}` link.
- `GET /api/file/{token}` streams the file as a download. Tokens expire after `CACHE_TTL` seconds (default 600).
- `GET /api/health` lists the active resolvers.

Built-in safeguards:
- Only instagram.com links are accepted.
- Files are only fetched from Instagram's own CDNs, so the server can't be used to fetch arbitrary URLs.
- Each IP is limited to `RATE_LIMIT_PER_MIN` requests per minute.
- Results are cached in memory.

## Tests

```powershell
.\.venv\Scripts\pip install -r requirements-dev.txt
.\.venv\Scripts\python -m pytest -q
```

## Deploying

The rate limit and cache live in memory, so run one worker per instance. Use Redis
if you need more workers. Put the server behind a reverse proxy (Caddy or nginx) for HTTPS.

## Respect creators

Only save content you own or have the creator's permission to use. Clipwell is not
affiliated with Instagram or Meta.
