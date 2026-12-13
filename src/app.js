import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { LinkError, parseLink } from './links.js';
import { extract as realExtract, fmtSize } from './extract.js';
import { sendDirect, sendHls, sendMerged } from './stream.js';
import { ffmpeg, toolStatus } from './bins.js';
import { PLATFORMS, cookieInfo, deleteCookies, saveCookies, sharedSecret } from './cookies.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export function createApp({ extract = realExtract, platforms, adminToken, pageSecret, ttl = Number(process.env.CACHE_TTL || 1800), rate = Number(process.env.RATE_LIMIT_PER_MIN || 20) } = {}) {
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', 1);
  app.use(express.json({ limit: '4kb' }));

  const results = new Map();  // link url -> {exp, body}
  const files = new Map();    // token -> {exp, option, filename}
  const hits = new Map();
  // YouTube is off unless ENABLE_YOUTUBE=1: it blocks shared-hosting IPs (see README).
  const enabled = platforms || {
    instagram: process.env.ENABLE_INSTAGRAM !== '0',
    youtube: process.env.ENABLE_YOUTUBE === '1',
  };

  const sweep = () => {
    const now = Date.now();
    for (const m of [results, files]) for (const [k, v] of m) if (v.exp < now) m.delete(k);
    for (const [ip, q] of hits) if (!q.length || now - q[q.length - 1] > 60_000) hits.delete(ip);
  };
  setInterval(sweep, 60_000).unref();

  const limited = (req) => {
    const ip = req.ip || '?', now = Date.now();
    const q = (hits.get(ip) || []).filter(t => now - t < 60_000);
    q.push(now); hits.set(ip, q);
    return q.length > rate;
  };

  const safe = s => String(s || 'clipwell').normalize('NFKD').replace(/[^\w.-]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 60) || 'clipwell';
  const asciiName = (name) => {
    const dot = name.lastIndexOf('.');
    if (dot <= 0) return safe(name);
    // Keep a quality suffix such as _1080p or _audio when the title is cut short.
    const stem = name.slice(0, dot), m = /_(\d+p|audio|cover)$/.exec(stem);
    const base = m ? `${safe(stem.slice(0, m.index)).slice(0, 60)}_${m[1]}` : safe(stem);
    return `${base}.${safe(name.slice(dot + 1))}`;
  };
  const disposition = (kind) => (name) => `${kind}; filename="${asciiName(name)}"; filename*=UTF-8''${encodeURIComponent(name)}`;
  const register = (option, filename) => {
    const t = crypto.randomBytes(16).toString('base64url');
    files.set(t, { exp: Date.now() + ttl * 1000, option, filename });
    return `/api/file/${t}`;
  };

  // ---- Private API: only this site's own pages may call /api/resolve. ----
  // Each served page carries a signed token (valid PAGE_TOKEN_HOURS); browsers on
  // other sites are also refused by their Sec-Fetch-Site header.
  let secret = pageSecret || process.env.PAGE_SECRET;
  if (!secret) { try { secret = sharedSecret(); } catch { secret = crypto.randomBytes(32).toString('hex'); } }
  const tokenHours = Number(process.env.PAGE_TOKEN_HOURS || 12);
  const sign = (ts) => crypto.createHmac('sha256', secret).update('cw1.' + ts).digest('base64url').slice(0, 32);
  const pageToken = () => { const ts = Date.now().toString(36); return `${ts}.${sign(ts)}`; };
  const tokenOk = (t) => {
    const [ts, mac] = String(t || '').split('.');
    if (!ts || !mac || mac.length !== 32) return false;
    const age = Date.now() - parseInt(ts, 36);
    if (!(age >= -60_000 && age < tokenHours * 3600_000)) return false;
    return crypto.timingSafeEqual(Buffer.from(mac), Buffer.from(sign(ts)));
  };
  const ownPage = (req, res, next) => {
    const site = req.get('sec-fetch-site');
    if (site && site !== 'same-origin') return res.status(403).json({ error: 'This service has no public API.', code: 'origin' });
    if (!tokenOk(req.get('x-clipwell-token'))) return res.status(403).json({ error: 'This page is out of date. Reload it and try again.', code: 'token' });
    next();
  };
  const isAdmin = (req) => {
    const want = adminToken ?? process.env.ADMIN_TOKEN ?? '';
    const got = String(req.get('authorization') || '').replace(/^Bearer\s+/i, '');
    if (want.length < 16 || !got) return false;
    return crypto.timingSafeEqual(crypto.createHash('sha256').update(got).digest(), crypto.createHash('sha256').update(want).digest());
  };

  app.get('/api/health', (req, res) => {
    const tools = toolStatus(req.query.debug === '1' && isAdmin(req));
    res.json({ ok: true, platforms: Object.keys(enabled).filter(k => enabled[k]), tools: { ytdlp: tools.ytdlp !== 'missing', ffmpeg: tools.ffmpeg === 'ok', ...(tools.attempts ? tools : {}) } });
  });

  app.post('/api/resolve', ownPage, async (req, res) => {
    if (limited(req)) return res.status(429).json({ error: 'Too many requests. Try again in a minute.' });
    let link;
    try { link = parseLink(req.body?.url); } catch (e) { return res.status(e.status || 422).json({ error: e.message }); }
    if (!enabled[link.platform]) return res.status(403).json({ error: link.platform === 'youtube' ? 'This site saves Instagram posts only. Paste an Instagram link.' : 'Instagram downloads are turned off on this server.' });
    const hit = results.get(link.url);
    if (hit && hit.exp > Date.now()) return res.json(hit.body);
    let r;
    try { r = await extract(link); }
    catch (e) {
      if (e instanceof LinkError) return res.status(e.status).json({ error: e.message });
      console.error(e);
      return res.status(500).json({ error: 'Something went wrong. Try again.' });
    }
    // Without ffmpeg, video+audio tracks can't be merged: offer only single-file options.
    if (!ffmpeg()) r.options = r.options.filter(o => o.plan.type !== 'merge' && o.plan.type !== 'hls');
    if (!r.options.length) return res.status(404).json({ error: 'Couldn’t find downloadable media in that link.' });
    const stem = safe(r.title || `${r.author || r.platform}_${r.id}`);
    const body = {
      platform: r.platform, type: r.type, title: r.title, author: r.author, caption: r.caption,
      duration: r.duration, width: r.width, height: r.height,
      thumbnail: r.thumbnail ? register({ plan: { type: 'direct', url: r.thumbnail, headers: {} }, ext: 'jpg', kind: 'image' }, `${stem}_cover.jpg`) : null,
      options: r.options.map(o => {
        const res = o.height ? `${o.height}p` : '';
        return {
          label: o.label, kind: o.kind, ext: o.ext, size: o.size || null, sizeText: fmtSize(o.size),
          fps: o.fps || null, height: o.height || null, codec: o.codec || null, abr: o.abr || null,
          merged: o.plan.type === 'merge' || o.plan.type === 'hls',
          file: register(o, `${stem}${res ? '_' + res : o.kind === 'audio' ? '_audio' : o.kind === 'image' ? '_cover' : ''}.${o.ext}`),
        };
      }),
    };
    results.set(link.url, { exp: Date.now() + Math.min(ttl, 1800) * 1000, body });
    res.json(body);
  });

  app.get('/api/file/:token', async (req, res) => {
    const f = files.get(req.params.token);
    if (!f || f.exp < Date.now()) return res.status(410).json({ error: 'This download link expired. Paste the link again.' });
    const disp = disposition(req.query.inline ? 'inline' : 'attachment');
    const { option, filename } = f;
    try {
      if (option.plan.type === 'hls') sendHls(req, res, option.plan, { filename, disposition: disp, estimate: option.size });
      else if (option.plan.type === 'merge') await sendMerged(req, res, option.plan, { filename, disposition: disp, estimate: option.size });
      else await sendDirect(req, res, option.plan, { filename, disposition: disp, type: option.kind === 'image' ? 'image/jpeg' : option.kind === 'audio' && option.ext === 'm4a' ? 'audio/mp4' : null });
    } catch (e) {
      console.error('download failed:', e.message);
      if (!res.headersSent) res.status(502).json({ error: 'The file host refused the download. Paste the link again.' });
      else res.destroy();
    }
  });

  // ---- Admin: cookies upload. Off unless ADMIN_TOKEN (16+ characters) is set. ----
  const fails = new Map();
  const admin = (req, res, next) => {
    res.set('Cache-Control', 'no-store');
    const want = adminToken ?? process.env.ADMIN_TOKEN ?? '';
    if (want.length < 16) return res.status(503).json({ error: 'Admin is off. Set the ADMIN_TOKEN environment variable (16+ characters) and redeploy.' });
    const ip = req.ip || '?', now = Date.now();
    const recent = (fails.get(ip) || []).filter(t => now - t < 15 * 60_000);
    if (recent.length >= 10) return res.status(429).json({ error: 'Too many wrong tokens. Wait 15 minutes.' });
    const got = String(req.get('authorization') || '').replace(/^Bearer\s+/i, '');
    const a = crypto.createHash('sha256').update(got).digest(), b = crypto.createHash('sha256').update(want).digest();
    if (!got || !crypto.timingSafeEqual(a, b)) {
      recent.push(now); fails.set(ip, recent);
      return res.status(401).json({ error: 'Wrong admin token.' });
    }
    next();
  };
  const platformOf = (req, res) => {
    const p = req.params.platform;
    if (!PLATFORMS[p]) { res.status(404).json({ error: 'Unknown platform.' }); return null; }
    return p;
  };
  const clearCache = (p) => { for (const [k, v] of results) if (v.body.platform === p) results.delete(k); };

  app.get('/api/admin/cookies', admin, (req, res) => res.json({ cookies: Object.keys(PLATFORMS).map(cookieInfo) }));
  app.put('/api/admin/cookies/:platform', admin, express.text({ type: () => true, limit: '1mb' }), (req, res) => {
    const p = platformOf(req, res); if (!p) return;
    try { const info = saveCookies(p, req.body); clearCache(p); res.json(info); }
    catch (e) { res.status(e.status || 500).json({ error: e.message }); }
  });
  app.delete('/api/admin/cookies/:platform', admin, (req, res) => {
    const p = platformOf(req, res); if (!p) return;
    clearCache(p);
    res.json(deleteCookies(p));
  });
  app.get('/admin', (req, res) => {
    res.set({ 'X-Robots-Tag': 'noindex', 'Cache-Control': 'no-store', 'X-Frame-Options': 'DENY', 'Referrer-Policy': 'no-referrer' });
    res.sendFile(path.join(ROOT, 'admin.html'));
  });

  let page;
  app.get('/', (req, res) => {
    page ??= fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
    res.set({ 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
    res.send(page.replace('</head>', `<meta name="cw-token" content="${pageToken()}">\n</head>`));
  });
  app.use((req, res) => res.status(404).json({ error: 'Not found' }));
  return app;
}
