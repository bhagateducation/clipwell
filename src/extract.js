// Run yt-dlp to read a post's formats, then turn them into download options:
// every available resolution (merged with the best audio), audio only, and the cover image.
import { spawn } from 'node:child_process';
import { toolEnv, ytdlp } from './bins.js';
import { LinkError, isCdnUrl } from './links.js';
import { cookiePath } from './cookies.js';

function run(args, timeout = 90_000) {
  const tool = ytdlp();
  if (!tool) return Promise.reject(new LinkError('yt-dlp is not available on the server. See README.', 500));
  return new Promise((resolve, reject) => {
    const p = spawn(tool.cmd, [...tool.pre, ...args], { windowsHide: true, env: toolEnv });
    let out = '', err = '';
    const t = setTimeout(() => { p.kill('SIGKILL'); reject(new LinkError('The lookup took too long. Try again.', 504)); }, timeout);
    p.stdout.on('data', d => { out += d; });
    p.stderr.on('data', d => { err += d; });
    p.on('error', e => { clearTimeout(t); reject(new LinkError(`yt-dlp could not start (${e.code}). See README.`, 500)); });
    p.on('close', code => { clearTimeout(t); code === 0 ? resolve(out) : reject(explain(err)); });
  });
}

// Lines from yt-dlp's verbose log that say why a client gave no formats.
const WHY = /skipp|sabr|po token|\[jsc\]|\[pot\]|player api|player_client|challenge|missing a url|only images|error|warning/i;

function explain(stderr) {
  const lines = stderr.trim().split('\n');
  const why = lines.filter(l => WHY.test(l) && !/command-line config|--cookies/i.test(l)).slice(-12);
  console.error('yt-dlp failed:', (why.length ? why : lines.slice(-4)).join(' | ').slice(0, 2500));
  const s = stderr.toLowerCase();
  if (/private|login|log in|sign in|cookies|rate-limit|not a bot/.test(s))
    return new LinkError('Instagram didn’t share this post. It may be private or deleted, or Instagram is busy. Check the link and try again in a few minutes.', 502);
  if (/no video|there is no video/.test(s)) return new LinkError('This post has no video to save.', 404);
  if (/unavailable|removed|does not exist|not found|404/.test(s)) return new LinkError('That video is unavailable. It may be private or deleted.', 404);
  return new LinkError('Couldn’t read that link. Try again in a moment.', 502);
}

export async function extract(link) {
  const cookies = cookiePath(link.platform);
  try {
    return await lookup(link, cookies);
  } catch (e) {
    // With cookies YouTube can hide every download link (SABR). Try once more without them.
    if (!cookies || link.platform !== 'youtube' || !/couldn’t read/i.test(e.message)) throw e;
    console.error('retrying without cookies');
    return await lookup(link, null);
  }
}

async function lookup(link, cookies) {
  // YouTube runs verbose so a failure logs which clients were skipped and why.
  const args = ['-J', '--no-progress', link.platform === 'youtube' ? '-v' : '--no-warnings'];
  if (cookies) args.push('--cookies', cookies);
  // YouTube's player challenges need a JavaScript runtime: use the Node running this server.
  if (link.platform === 'youtube') args.push('--no-playlist', '--js-runtimes', `node:${process.execPath}`,
    // With cookies YouTube forces SABR on the web clients, so they return no links. The embedded and
    // mobile web clients still do (HLS up to 1080p), and yt-dlp merges every client's formats.
    '--extractor-args', 'youtube:player_client=default,web_embedded,mweb');
  args.push(link.url);
  const info = JSON.parse(await run(args));
  const result = buildResult(info, link);
  await fillSizes(result.options);
  return result;
}

/** Total bytes of a CDN file, from a one-byte range request; 0 if it can't be told quickly. */
export async function remoteSize(s, timeout = 4000) {
  if (!s?.url || !isCdnUrl(s.url)) return 0;
  try {
    const r = await fetch(s.url, { headers: { ...(s.headers || {}), Range: 'bytes=0-0' }, signal: AbortSignal.timeout(timeout) });
    r.body?.cancel().catch(() => {});
    if (!isCdnUrl(r.url)) return 0;
    const m = /\/(\d+)\s*$/.exec(r.headers.get('content-range') || '');
    return m ? Number(m[1]) : r.status === 200 ? Number(r.headers.get('content-length')) || 0 : 0;
  } catch { return 0; }
}

/** Fill in sizes the site didn't give (Instagram rarely does), all at once. */
export async function fillSizes(options) {
  await Promise.all(options.filter(o => !o.size && o.plan).map(async o => {
    const p = o.plan;
    if (p.type === 'direct') o.size = await remoteSize(p);
    else if (p.type === 'merge') {
      const [v, a] = await Promise.all([remoteSize(p.video), remoteSize(p.audio)]);
      if (v) o.size = v + a;
    }
  }));
}

// ---------------------------------------------------------------- format selection
const hasV = f => f.vcodec && f.vcodec !== 'none';
const hasA = f => (f.acodec && f.acodec !== 'none') || (f.acodec == null && hasV(f) && !/dash/i.test(f.format_id || ''));
const direct = f => /^https?$/.test(f.protocol || 'https') && f.url && isCdnUrl(f.url) && f.ext !== 'mhtml';
// HLS playlists with video and audio together; ffmpeg turns them into an MP4 while streaming.
const hls = f => /^m3u8/.test(f.protocol || '') && f.url && isCdnUrl(f.url) && hasV(f) && f.acodec && f.acodec !== 'none';
const shortSide = f => (f.width && f.height ? Math.min(f.width, f.height) : f.height || 0);

export function sizeOf(f, duration) {
  if (!f) return 0;
  if (f.filesize) return f.filesize;
  if (f.filesize_approx) return f.filesize_approx;
  if (f.tbr && duration) return Math.round(f.tbr * 1000 / 8 * duration);
  return 0;
}

export function fmtSize(n) {
  if (!n) return '';
  return n >= 1024 ** 3 ? `${(n / 1024 ** 3).toFixed(2)} GB` : n >= 1024 ** 2 ? `${(n / 1024 ** 2).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`;
}

function qualityName(h) {
  return h >= 4320 ? '8K' : h >= 2160 ? '4K' : h >= 1440 ? '2K' : h >= 1080 ? 'Full HD' : h >= 720 ? 'HD' : '';
}

const src = (f) => ({ url: f.url, headers: f.http_headers || {} });

function pickAudio(fmts) {
  const audio = fmts.filter(f => !hasV(f) && f.acodec && f.acodec !== 'none' && direct(f));
  if (!audio.length) return null;
  const abr = f => f.abr || f.tbr || 0;
  audio.sort((a, b) => abr(b) - abr(a));
  const best = audio[0];
  // Prefer AAC (m4a) when it is close to the best, as it plays everywhere.
  const m4a = audio.find(f => f.ext === 'm4a');
  return m4a && abr(m4a) >= abr(best) * 0.7 ? m4a : best;
}

export function optionsFor(e, prefix = '') {
  const fmts = (e.formats || []).filter(direct);
  const dur = e.duration || 0;
  const audio = pickAudio(fmts);
  const out = [];

  const byHeight = new Map();
  for (const f of fmts.filter(hasV)) {
    const h = shortSide(f);
    if (!h) continue;
    (byHeight.get(h) || byHeight.set(h, []).get(h)).push(f);
  }
  const score = f => (/^avc|^h264/.test(f.vcodec || '') ? 1e6 : 0) + (f.tbr || 0) + (f.fps || 0) / 100;
  for (const h of [...byHeight.keys()].sort((a, b) => b - a)) {
    const list = byHeight.get(h);
    const muxed = list.filter(hasA).sort((a, b) => score(b) - score(a))[0];
    const vonly = list.filter(f => !hasA(f)).sort((a, b) => score(b) - score(a))[0];
    const fps = (vonly || muxed).fps;
    const q = qualityName(h);
    const label = `${prefix}${h}p${q ? ' ' + q : ''}`;
    const avc = f => /^avc|^h264/.test(f.vcodec || '');
    const better = !muxed || (avc(vonly || {}) && !avc(muxed)) || (avc(vonly || {}) === avc(muxed) && (vonly?.tbr || 0) > (muxed.tbr || 0) * 1.1);
    if (vonly && audio && better) {
      const size = sizeOf(vonly, dur) + sizeOf(audio, dur);
      out.push({ label, kind: 'video', ext: 'mp4', size, fps, height: h, codec: (vonly.vcodec || '').split('.')[0],
        plan: { type: 'merge', video: src(vonly), audio: src(audio) } });
    } else if (muxed) {
      out.push({ label, kind: 'video', ext: muxed.ext || 'mp4', size: sizeOf(muxed, dur), fps, height: h, codec: (muxed.vcodec || '').split('.')[0],
        plan: { type: 'direct', ...src(muxed) } });
    }
  }
  // Heights that have no direct link but do have an HLS stream (YouTube with cookies).
  const have = new Set(out.map(o => o.height));
  const streams = (e.formats || []).filter(hls);
  const hlsBy = new Map();
  for (const f of streams) {
    const h = shortSide(f);
    if (h && !have.has(h) && (f.tbr || 0) >= (hlsBy.get(h)?.tbr || 0)) hlsBy.set(h, f);
  }
  for (const [h, f] of hlsBy) {
    const q = qualityName(h);
    out.push({ label: `${prefix}${h}p${q ? ' ' + q : ''}`, kind: 'video', ext: 'mp4', size: sizeOf(f, dur), fps: f.fps, height: h,
      codec: (f.vcodec || '').split('.')[0], plan: { type: 'hls', ...src(f) } });
  }
  out.sort((a, b) => (b.height || 0) - (a.height || 0));
  if (!audio && !prefix && streams.length) {
    // No separate audio track: take the sound from the smallest stream with full AAC audio.
    const f = streams.filter(f => /mp4a\.40\.2/.test(f.acodec)).sort((a, b) => (a.tbr || 0) - (b.tbr || 0))[0] || streams[0];
    out.push({ label: 'Audio only', kind: 'audio', ext: 'm4a', size: dur ? Math.round(128000 / 8 * dur) : 0, abr: 128,
      plan: { type: 'hls', audioOnly: true, ...src(f) } });
  }
  if (audio && !prefix) {
    out.push({ label: 'Audio only', kind: 'audio', ext: audio.ext === 'webm' ? 'webm' : 'm4a', size: sizeOf(audio, dur),
      abr: Math.round(audio.abr || audio.tbr || 0), plan: { type: 'direct', ...src(audio) } });
  }
  if (!fmts.length && e.url && isCdnUrl(e.url)) {
    out.push({ label: prefix + 'Original', kind: e.vcodec === 'none' ? 'image' : 'video', ext: e.ext || 'jpg', size: 0, plan: { type: 'direct', url: e.url, headers: e.http_headers || {} } });
  }
  return out;
}

function bestThumb(e) {
  const t = (e.thumbnails || []).filter(t => t.url && isCdnUrl(t.url) && !/\.webp/i.test(t.url))
    .sort((a, b) => {
      const pref = (b.preference ?? 0) - (a.preference ?? 0), area = t => (t.width || 0) * (t.height || t.width || 0);
      return a.width && b.width ? area(b) - area(a) || pref : pref || (b.width || 0) - (a.width || 0);
    })[0];
  if (t) return t.url;
  return e.thumbnail && isCdnUrl(e.thumbnail) ? e.thumbnail : null;
}

const handle = v => (typeof v === 'string' && /^[\w.]+$/.test(v) && !/^\d+$/.test(v) ? v : null);
function igName(first, info, link) {
  return handle(first.channel) || handle(info.channel) || handle(first.uploader_id) || link.user || first.uploader || null;
}

export function buildResult(info, link) {
  const entries = (info._type === 'playlist' ? info.entries : [info]).filter(Boolean);
  if (!entries.length) throw new LinkError('Couldn’t find any media in that post.', 404);
  const first = entries[0];
  const many = entries.length > 1;
  let options = [];
  entries.forEach((e, i) => {
    const opts = optionsFor(e, many ? `Item ${i + 1} · ` : '');
    options = options.concat(many ? opts.slice(0, 1) : opts);  // carousels: best of each item
  });
  const thumb = bestThumb(first);
  if (thumb) options.push({ label: 'Cover image', kind: 'image', ext: 'jpg', size: 0, plan: { type: 'direct', url: thumb, headers: {} } });
  const isYt = link.platform === 'youtube';
  // Instagram often leaves out the size: take it from the largest video format.
  const big = (first.formats || []).filter(f => hasV(f) && f.width && f.height).sort((a, b) => b.width * b.height - a.width * a.height)[0] || {};
  return {
    platform: link.platform,
    type: many ? 'carousel' : link.kind,
    id: link.id,
    title: isYt ? first.title : null,
    author: isYt ? (first.channel || first.uploader) : igName(first, info, link),
    caption: isYt ? null : ((first.description || info.description || '').slice(0, 300) || null),
    duration: first.duration || null,
    width: first.width || big.width || null,
    height: first.height || big.height || null,
    thumbnail: thumb,
    options,
  };
}
