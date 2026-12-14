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

  // ---- Security headers on every response; HTML pages add a CSP with a per-request nonce. ----
  app.use((req, res, next) => {
    res.set({
      'X-Content-Type-Options': 'nosniff',
      'X-Frame-Options': 'DENY',
      'Referrer-Policy': 'no-referrer',
      'Cross-Origin-Opener-Policy': 'same-origin',
      'Cross-Origin-Resource-Policy': 'same-origin',
      'Permissions-Policy': 'camera=(), microphone=(), geolocation=(), payment=(), usb=(), interest-cohort=()',
      'X-DNS-Prefetch-Control': 'off',
    });
    if (req.secure) res.set('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
    next();
  });
  const csp = (nonce) => [
    "default-src 'self'", `script-src 'nonce-${nonce}' 'strict-dynamic'`, "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
    "font-src https://fonts.gstatic.com", "img-src 'self' data: blob:", "media-src 'self' blob:", "connect-src 'self'",
    "object-src 'none'", "base-uri 'none'", "form-action 'self'", "frame-ancestors 'none'", "manifest-src 'self'",
  ].join('; ');
  const withNonce = (html, nonce) => html.replace(/<script(?=[\s>])/g, `<script nonce="${nonce}"`);

  app.use(express.json({ limit: '4kb', strict: true, type: 'application/json' }));

  const results = new Map();  // link url -> {exp, body}
  const files = new Map();    // token -> {exp, option, filename}
  const hits = new Map();
  // YouTube is off unless ENABLE_YOUTUBE=1: it blocks shared-hosting IPs (see README).
  const enabled = platforms || {
    instagram: process.env.ENABLE_INSTAGRAM !== '0',
    youtube: process.env.ENABLE_YOUTUBE === '1',
  };

  const MAX_FILES = 20_000, MAX_RESULTS = 2_000;
  const cap = (m, max) => { while (m.size > max) m.delete(m.keys().next().value); };  // oldest first
  const sweep = () => {
    const now = Date.now();
    for (const m of [results, files]) for (const [k, v] of m) if (v.exp < now) m.delete(k);
    for (const m of [hits, dlHits]) for (const [ip, q] of m) if (!q.length || now - q[q.length - 1] > 60_000) m.delete(ip);
    for (const [ip, q] of fails) if (!q.length || now - q[q.length - 1] > 15 * 60_000) fails.delete(ip);
  };
  setInterval(sweep, 60_000).unref();

  const limitIn = (map, max) => (req) => {
    const ip = req.ip || '?', now = Date.now();
    const q = (map.get(ip) || []).filter(t => now - t < 60_000);
    q.push(now); map.set(ip, q);
    return q.length > max;
  };
  const limited = limitIn(hits, rate);
  // Downloads: at most DL_PER_MIN starts a minute and DL_PARALLEL at once per IP, and
  // MERGE_MAX ffmpeg processes on the whole server, so nobody can tie up its CPU or bandwidth.
  const dlHits = new Map(), active = new Map();
  const dlLimited = limitIn(dlHits, Number(process.env.DL_PER_MIN || 30));
  const DL_PARALLEL = Number(process.env.DL_PARALLEL || 4), MERGE_MAX = Number(process.env.MERGE_MAX || 6);
  let merging = 0;
  const fails = new Map();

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
    cap(files, MAX_FILES);
    return `/api/file/${t}`;
  };

  // ---- Private API: only this site's own pages may call /api/resolve. ----
  // Each served page carries a signed token (valid PAGE_TOKEN_HOURS); browsers on
  // other sites are also refused by their Sec-Fetch-Site header.
  let secret = pageSecret || process.env.PAGE_SECRET;
  if (!secret) { try { secret = sharedSecret(); } catch { secret = crypto.randomBytes(32).toString('hex'); } }
  const tokenHours = Number(process.env.PAGE_TOKEN_HOURS || 12);
  // The token is tied to the visitor's IP, so one copied from a page can't be reused elsewhere.
  const sign = (ts, ip) => crypto.createHmac('sha256', secret).update(`cw2.${ts}.${ip || '?'}`).digest('base64url').slice(0, 32);
  const pageToken = (ip) => { const ts = Date.now().toString(36); return `${ts}.${sign(ts, ip)}`; };
  const tokenOk = (t, ip) => {
    const [ts, mac, extra] = String(t || '').slice(0, 80).split('.');
    if (!ts || !mac || extra !== undefined || mac.length !== 32 || !/^[0-9a-z]{1,12}$/.test(ts)) return false;
    const age = Date.now() - parseInt(ts, 36);
    if (!(age >= -60_000 && age < tokenHours * 3600_000)) return false;
    const want = Buffer.from(sign(ts, ip)), got = Buffer.from(mac);
    return got.length === want.length && crypto.timingSafeEqual(got, want);
  };
  const ownPage = (req, res, next) => {
    const site = req.get('sec-fetch-site');
    if (site && site !== 'same-origin') return res.status(403).json({ error: 'This service has no public API.', code: 'origin' });
    if (!tokenOk(req.get('x-clipwell-token'), req.ip)) return res.status(403).json({ error: 'This page is out of date. Reload it and try again.', code: 'token' });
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
    res.set('Cache-Control', 'no-store');
    if (limited(req)) return res.status(429).json({ error: 'Too many requests. Try again in a minute.' });
    const url = req.body?.url;
    if (typeof url !== 'string' || !url.trim()) return res.status(422).json({ error: 'Paste a link first.' });
    let link;
    try { link = parseLink(url); } catch (e) { return res.status(e.status || 422).json({ error: e.message }); }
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
    cap(results, MAX_RESULTS);
    res.json(body);
  });

  const TYPES = { video: { mp4: 'video/mp4', webm: 'video/webm' }, audio: { m4a: 'audio/mp4', mp4: 'audio/mp4', webm: 'audio/webm' }, image: { jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp' } };
  app.get('/api/file/:token', async (req, res) => {
    res.set('Cache-Control', 'private, no-store');
    const tok = req.params.token;
    const f = /^[\w-]{22}$/.test(tok) ? files.get(tok) : null;
    if (!f || f.exp < Date.now()) return res.status(410).json({ error: 'This download link expired. Paste the link again.' });
    const { option, filename } = f;
    const ip = req.ip || '?', heavy = option.plan.type === 'merge' || option.plan.type === 'hls';
    if (dlLimited(req)) return res.status(429).json({ error: 'Too many downloads. Wait a minute and try again.' });
    if ((active.get(ip) || 0) >= DL_PARALLEL) return res.status(429).json({ error: 'Too many downloads at once. Let one finish first.' });
    if (heavy && merging >= MERGE_MAX) return res.status(503).json({ error: 'The server is busy. Try again in a minute.' });
    active.set(ip, (active.get(ip) || 0) + 1);
    if (heavy) merging++;
    res.once('close', () => { const n = (active.get(ip) || 1) - 1; n ? active.set(ip, n) : active.delete(ip); if (heavy) merging--; });
    // Images may be shown on the page; everything else always downloads.
    const disp = disposition(req.query.inline === '1' && option.kind === 'image' ? 'inline' : 'attachment');
    const type = TYPES[option.kind]?.[option.ext] || 'application/octet-stream';
    try {
      if (option.plan.type === 'hls') sendHls(req, res, option.plan, { filename, disposition: disp, estimate: option.size });
      else if (option.plan.type === 'merge') await sendMerged(req, res, option.plan, { filename, disposition: disp, estimate: option.size });
      else await sendDirect(req, res, option.plan, { filename, disposition: disp, type });
    } catch (e) {
      console.error('download failed:', e.message);
      if (!res.headersSent) res.status(502).json({ error: 'The file host refused the download. Paste the link again.' });
      else res.destroy();
    }
  });

  // ---- Admin: cookies upload. Off unless ADMIN_TOKEN (16+ characters) is set. ----
  const admin = (req, res, next) => {
    res.set('Cache-Control', 'no-store');
    const want = adminToken ?? process.env.ADMIN_TOKEN ?? '';
    if (want.length < 16) return res.status(503).json({ error: 'Admin is off. Set the ADMIN_TOKEN environment variable (16+ characters) and redeploy.' });
    const ip = req.ip || '?', now = Date.now();
    const recent = (fails.get(ip) || []).filter(t => now - t < 15 * 60_000);
    if (recent.length >= 10) return res.status(429).json({ error: 'Too many wrong tokens. Wait 15 minutes.' });
    const got = String(req.get('authorization') || '').replace(/^Bearer\s+/i, '').slice(0, 512);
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
  let adminPage, page;
  const nonce = () => crypto.randomBytes(16).toString('base64');
  app.get('/admin', (req, res) => {
    adminPage ??= fs.readFileSync(path.join(ROOT, 'admin.html'), 'utf8');
    const n = nonce();
    res.set({ 'Content-Type': 'text/html; charset=utf-8', 'X-Robots-Tag': 'noindex, nofollow', 'Cache-Control': 'no-store', 'Content-Security-Policy': csp(n) });
    res.send(withNonce(adminPage, n));
  });

  // The site's own address, for canonical links and the sitemap (SITE_URL overrides it).
  const origin = (req) => (process.env.SITE_URL || `${req.protocol}://${req.get('host')}`).replace(/\/+$/, '');
  app.get('/', (req, res) => {
    page ??= fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
    const n = nonce(), o = origin(req);
    res.set({ 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'Content-Security-Policy': csp(n) });
    res.send(withNonce(page.replaceAll('{{ORIGIN}}', o), n)
      .replace('</head>', `<meta name="cw-token" content="${pageToken(req.ip)}">\n</head>`));
  });
  app.get('/robots.txt', (req, res) => {
    res.type('text/plain').set('Cache-Control', 'public, max-age=86400')
      .send(`User-agent: *\nAllow: /\nDisallow: /api/\nDisallow: /admin\n\nSitemap: ${origin(req)}/sitemap.xml\n`);
  });
  const pageDate = () => { try { return fs.statSync(path.join(ROOT, 'index.html')).mtime.toISOString().slice(0, 10); } catch { return new Date().toISOString().slice(0, 10); } };
  app.get('/sitemap.xml', (req, res) => {
    res.type('application/xml').set('Cache-Control', 'public, max-age=86400')
      .send(`<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"><url><loc>${origin(req)}/</loc><lastmod>${pageDate()}</lastmod><changefreq>weekly</changefreq><priority>1.0</priority></url></urlset>\n`);
  });
  app.get(['/favicon.ico', '/favicon.svg'], (req, res) => {
    res.type('image/svg+xml').set('Cache-Control', 'public, max-age=604800')
      .send('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#7c3aed"/><stop offset=".55" stop-color="#db2777"/><stop offset="1" stop-color="#f97316"/></linearGradient></defs><rect width="32" height="32" rx="10" fill="url(#g)"/><path d="M16 8.5v11m-5-5 5 5 5-5M10 23.5h12" stroke="#fff" stroke-width="2.6" fill="none" stroke-linecap="round" stroke-linejoin="round"/></svg>');
  });
  // Share image and home-screen icon, read once from assets/.
  const assets = {};
  for (const name of ['og.png', 'apple-touch-icon.png']) {
    app.get('/' + name, (req, res) => {
      try { assets[name] ??= fs.readFileSync(path.join(ROOT, 'assets', name)); } catch { return res.status(404).json({ error: 'Not found' }); }
      res.type('image/png').set({ 'Cache-Control': 'public, max-age=604800', 'Cross-Origin-Resource-Policy': 'cross-origin' }).send(assets[name]);
    });
  }
  app.get('/site.webmanifest', (req, res) => {
    res.type('application/manifest+json').set('Cache-Control', 'public, max-age=86400').send(JSON.stringify({
      name: 'Clipwell – Instagram Video Downloader', short_name: 'Clipwell', start_url: '/', display: 'standalone',
      background_color: '#fbfaff', theme_color: '#7c3aed', description: 'Download Instagram reels, videos, stories and photos in HD.',
      icons: [{ src: '/apple-touch-icon.png', sizes: '180x180', type: 'image/png' }, { src: '/favicon.svg', sizes: 'any', type: 'image/svg+xml' }],
    }));
  });
  app.use((req, res) => res.status(404).json({ error: 'Not found' }));
  // Bad JSON, oversized bodies and anything unexpected: a short JSON error, never a stack trace.
  // eslint-disable-next-line no-unused-vars
  app.use((err, req, res, next) => {
    const status = err.status || err.statusCode || 500;
    if (status >= 500) console.error(err);
    res.status(status >= 400 && status < 600 ? status : 500)
      .json({ error: status === 413 ? 'That request is too large.' : status < 500 ? 'That request isn’t valid.' : 'Something went wrong. Try again.' });
  });
  return app;
}
