// Chunked downloading from the CDN, and on-the-fly merging of video + audio with ffmpeg.
import { spawn } from 'node:child_process';
import { Readable } from 'node:stream';
import { ffmpeg } from './bins.js';
import { isCdnUrl } from './links.js';

export const CHUNK = Number(process.env.CHUNK_MB || 8) * 1024 * 1024;
const RETRIES = 4;

async function fetchRange(url, headers, start, end, signal) {
  if (!isCdnUrl(url)) throw new Error('blocked host');
  const range = end == null ? `bytes=${start}-` : `bytes=${start}-${end}`;
  const res = await fetch(url, { headers: { ...headers, Range: range }, signal, redirect: 'follow' });
  if (!isCdnUrl(res.url)) throw new Error('redirected off CDN');
  if (res.status !== 200 && res.status !== 206) throw Object.assign(new Error(`upstream ${res.status}`), { status: res.status });
  return res;
}

/**
 * Open a file on the CDN and read it in CHUNK-sized range requests.
 * Small ranged requests are faster on YouTube (which throttles long single reads)
 * and let a cut-off download resume from where it stopped.
 */
export async function openChunked(url, headers = {}, { start = 0, end = null, signal } = {}) {
  let pos = start;
  const first = await fetchRange(url, headers, pos, end != null ? Math.min(end, pos + CHUNK - 1) : pos + CHUNK - 1, signal);
  const ranged = first.status === 206;
  let total = null;
  if (ranged) {
    const m = /\/(\d+)\s*$/.exec(first.headers.get('content-range') || '');
    total = m ? Number(m[1]) : null;
  } else {
    total = Number(first.headers.get('content-length')) || null;
    pos = 0;
  }
  const last = ranged ? (end != null ? end : total != null ? total - 1 : null) : null;
  const wait = (ms) => new Promise(r => setTimeout(r, ms));
  // Fetch the next chunk from `pos`, retrying network errors and empty or failed replies.
  async function next(tries) {
    for (let i = 0; ; i++) {
      try {
        const r = await fetchRange(url, headers, pos, last != null ? Math.min(last, pos + CHUNK - 1) : pos + CHUNK - 1, signal);
        if (r.status !== 206) throw new Error('upstream stopped honouring ranges');
        return r;
      } catch (e) {
        if (signal?.aborted || i + tries >= RETRIES) throw e;
        await wait(400 * (i + 1));
      }
    }
  }
  async function* body() {
    let res = first, tries = 0;
    for (;;) {
      let got = 0;
      try {
        for await (const c of res.body) { got += c.length; pos += c.length; yield c; }
      } catch (e) {
        // A chunk broke off midway: carry on from the last byte received.
        if (signal?.aborted || !ranged || tries >= RETRIES) throw e;
      }
      if (!ranged) {
        if (total != null && pos < total) throw new Error(`upstream ended early (${pos} of ${total} bytes)`);
        return;
      }
      if (last != null && pos > last) return;   // finished
      if (last == null && got === 0) return;     // unknown size: an empty chunk means the end
      tries = got > 0 ? 0 : tries + 1;
      if (tries > RETRIES) throw new Error(`upstream stopped sending at byte ${pos}`);
      res = await next(tries);
    }
  }
  return { ranged, total, start: ranged ? start : 0, type: first.headers.get('content-type'), body: body() };
}

export function parseRange(h, total) {
  const m = /^bytes=(\d*)-(\d*)$/.exec(h || '');
  if (!m || (!m[1] && !m[2])) return null;
  let start, end;
  if (!m[1]) { if (total == null) return null; start = Math.max(0, total - Number(m[2])); end = total - 1; }
  else { start = Number(m[1]); end = m[2] ? Number(m[2]) : null; }
  if (total != null && (start >= total || (end != null && end < start))) return 'invalid';
  if (total != null && end != null) end = Math.min(end, total - 1);
  return { start, end };
}

/** Stream a direct CDN file to the client, honouring Range for resumable downloads. */
export async function sendDirect(req, res, src, { filename, disposition, type }) {
  const ac = new AbortController();
  res.on('close', () => ac.abort());
  const want = parseRange(req.headers.range, null);
  const f = await openChunked(src.url, src.headers, { start: want?.start || 0, end: want?.end ?? null, signal: ac.signal });
  res.setHeader('Content-Type', type || f.type || 'application/octet-stream');
  res.setHeader('Content-Disposition', disposition(filename));
  res.setHeader('Accept-Ranges', f.ranged ? 'bytes' : 'none');
  if (want && f.ranged && f.total != null) {
    const end = want.end != null ? Math.min(want.end, f.total - 1) : f.total - 1;
    res.status(206).setHeader('Content-Range', `bytes ${f.start}-${end}/${f.total}`);
    res.setHeader('Content-Length', end - f.start + 1);
  } else if (f.total != null) {
    res.setHeader('Content-Length', f.total);
  }
  Readable.from(f.body).on('error', () => res.destroy()).pipe(res);
}

/** Merge a video-only and an audio-only stream into one MP4 while it downloads. */
export async function sendMerged(req, res, plan, { filename, disposition, estimate }) {
  if (!ffmpeg()) throw new Error('ffmpeg is not available');
  const ac = new AbortController();
  const [v, a] = await Promise.all([
    openChunked(plan.video.url, plan.video.headers, { signal: ac.signal }),
    openChunked(plan.audio.url, plan.audio.headers, { signal: ac.signal }),
  ]);
  const bin = ffmpeg();
  if (!bin) throw new Error('ffmpeg is not available');
  const ff = spawn(bin, [
    '-hide_banner', '-loglevel', 'error',
    '-i', 'pipe:3', '-i', 'pipe:4',
    '-map', '0:v:0', '-map', '1:a:0', '-c', 'copy',
    '-movflags', 'frag_keyframe+empty_moov+default_base_moof',
    '-f', 'mp4', 'pipe:1',
  ], { stdio: ['ignore', 'pipe', 'pipe', 'pipe', 'pipe'], windowsHide: true });
  let err = '', failed = null;
  ff.stderr.on('data', d => { err += d; });
  const stop = () => { ac.abort(); ff.kill('SIGKILL'); };
  res.on('close', () => { if (!res.writableEnded) stop(); });
  // If either input fails, the download must fail too: never end a cut-off file cleanly.
  const feed = (it, pipe, name) => Readable.from(it)
    .on('error', e => { failed ??= `${name}: ${e.message}`; stop(); })
    .pipe(pipe).on('error', () => {});
  feed(v.body, ff.stdio[3], 'video');
  feed(a.body, ff.stdio[4], 'audio');
  ff.on('error', () => { if (!res.headersSent) res.status(500).json({ error: 'ffmpeg is not available on the server.' }); });
  ff.on('close', code => {
    if (code === 0 && !failed) return res.end();
    if (!res.destroyed) console.error('merge failed:', failed || `ffmpeg exit ${code}: ${err.slice(-400)}`);
    res.destroy();
  });
  res.setHeader('Content-Type', 'video/mp4');
  res.setHeader('Content-Disposition', disposition(filename));
  res.setHeader('Accept-Ranges', 'none');
  if (estimate) res.setHeader('X-Estimated-Size', String(estimate));
  ff.stdout.pipe(res, { end: false });
}

// HLS (m3u8): ffmpeg reads the playlist and its segments itself and writes a fragmented MP4,
// or just the audio as M4A. There is no length up front, so the response cannot be ranged.
export function sendHls(req, res, plan, { filename, disposition, estimate }) {
  const bin = ffmpeg();
  if (!bin) throw new Error('ffmpeg is not available');
  const h = { ...(plan.headers || {}) };
  const ua = h['User-Agent'] || h['user-agent'];
  delete h['User-Agent']; delete h['user-agent'];
  const extra = Object.entries(h).map(([k, v]) => `${k}: ${v}\r\n`).join('');
  const ff = spawn(bin, [
    '-hide_banner', '-loglevel', 'error',
    '-protocol_whitelist', 'https,tls,tcp,crypto',
    ...(ua ? ['-user_agent', ua] : []), ...(extra ? ['-headers', extra] : []),
    '-i', plan.url,
    ...(plan.audioOnly ? ['-map', '0:a:0', '-vn'] : ['-map', '0:v:0', '-map', '0:a:0?']),
    '-c', 'copy', '-bsf:a', 'aac_adtstoasc',
    '-movflags', 'frag_keyframe+empty_moov+default_base_moof',
    '-f', plan.audioOnly ? 'ipod' : 'mp4', 'pipe:1',
  ], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  let err = '';
  ff.stderr.on('data', d => { err += d; });
  res.on('close', () => { if (!res.writableEnded) ff.kill('SIGKILL'); });
  ff.on('error', () => { if (!res.headersSent) res.status(500).json({ error: 'ffmpeg is not available on the server.' }); });
  ff.on('close', code => {
    if (code === 0) return res.end();
    if (!res.destroyed) console.error('hls failed:', `ffmpeg exit ${code}: ${err.slice(-400)}`);
    res.destroy();
  });
  res.setHeader('Content-Type', plan.audioOnly ? 'audio/mp4' : 'video/mp4');
  res.setHeader('Content-Disposition', disposition(filename));
  res.setHeader('Accept-Ranges', 'none');
  if (estimate) res.setHeader('X-Estimated-Size', String(estimate));
  ff.stdout.pipe(res, { end: false });
}
