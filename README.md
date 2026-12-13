# Clipwell

A web tool that saves Instagram reels, videos and photos from a link. It lists every
quality the post has, with an estimated file size for each.

YouTube support is in the code but **off by default** (`ENABLE_YOUTUBE=1` turns it on).
It only works from a server whose IP YouTube accepts; see "Known limits".
One HTML page (`index.html`) and a small Node.js server (`server.js`, `src/`).

## Run it

```powershell
npm install
npm start
```

Open http://localhost:3000.

`npm install` downloads the official standalone [yt-dlp](https://github.com/yt-dlp/yt-dlp)
build into `bin/` and an ffmpeg binary through `ffmpeg-static`. To use copies you
installed yourself, set `YTDLP_PATH` and `FFMPEG_PATH`.

If you open `index.html` on its own, without the server, it runs in demo mode with sample results.

## Deploy on Hostinger (Web Apps / Node.js)

1. In hPanel, go to **Websites → Add website → Web app (Node.js)** and import this GitHub repo.
2. Build command: `npm install`. Start command: `npm start`. Node.js 20 or newer.
3. Optional environment variables are listed in `.env.example`.

The server listens on `PORT`, which Hostinger sets for you.

## How it works

- `POST /api/resolve` with `{ "url": "<link>" }` runs `yt-dlp -J` and returns the title,
  author, thumbnail and a list of options. Each option has its height, fps, codec,
  estimated size and a `/api/file/{token}` link. Raw CDN URLs never reach the browser.
- `GET /api/file/{token}` streams the file in chunks (`CHUNK_MB`, default 8 MB) of
  ranged requests:
  - **Single-file options** (audio, cover image, and qualities that already include
    sound) support `Range`, so cut-off downloads can resume.
  - **Merged options** (most HD and 4K): the video and audio tracks are fetched in
    parallel, in chunks, and remuxed by ffmpeg into a fragmented MP4 while they
    download. Nothing is re-encoded and nothing is written to disk. The final size
    isn't known in advance, so it's sent as `X-Estimated-Size`.
- `GET /api/health` lists the platforms that are turned on.
- **The API is private.** `/api/resolve` only answers this site's own pages: each
  served page carries a signed token (valid `PAGE_TOKEN_HOURS`, default 12) and
  requests from other sites' pages are refused. The signing key is created once
  next to the cookies folder, or set it with `PAGE_SECRET`.

Built-in safeguards:
- Only instagram.com and youtube.com/youtu.be links are accepted.
- Files are only fetched from the platforms' CDNs: googlevideo.com, ytimg.com,
  cdninstagram.com and fbcdn.net.
- Each IP is limited to 20 lookups a minute.
- Results are cached in memory for 30 minutes.

## Cookies (admin page)

1. Set the `ADMIN_TOKEN` environment variable to a long random password
   (16+ characters; in Hostinger: Environment variables, then redeploy).
   Without it the admin page stays off.
2. Open `/admin`, enter the token, and upload a cookies.txt file for YouTube
   and/or Instagram. The page explains how to export one.
3. Files are stored outside the app folder (`~/.clipwell/cookies`, or
   `COOKIES_DIR`), mode 600, so redeploys keep them and the site never serves them.

## Known limits

- **YouTube on Hostinger shared hosting (tested 2026-12-12):** yt-dlp and ffmpeg run
  fine there (check `/api/health?debug=1` with the admin token as `Authorization: Bearer …`), but YouTube answers the server's IP with
  "Failed to extract any player response". The same video works from a home
  connection. Retested 2026-12-13 with a cookies file: the block turns into 403s on
  the mweb and embedded clients, and SABR-only streaming (no download URLs) on the
  web clients. A bgutil PO token provider was tried too: it generates tokens, but
  YouTube still forces SABR, so it does not help. That is why YouTube is off by
  default. What would work: a home connection or residential proxy; a VPS may.

- YouTube and Instagram often block requests from hosting providers' IP addresses
  ("Sign in to confirm you're not a bot", "login required"). If that happens, export
  cookies from a **throwaway** account in Netscape format and upload them at
  `/admin` (see "Cookies" above), or point `YTDLP_COOKIES_YOUTUBE` /
  `YTDLP_COOKIES_INSTAGRAM` at the file. Never commit cookie files.
- Instagram photo-only posts aren't supported by yt-dlp.
- Keep yt-dlp current: reinstall, or rerun `node scripts/get-ytdlp.mjs`, when sites change.
- Saving videos may break YouTube's and Instagram's Terms of Service. Only save
  content you own or have permission to use.

## Tests

```powershell
npm test
```

Clipwell is not affiliated with Instagram, Meta, YouTube or Google.
