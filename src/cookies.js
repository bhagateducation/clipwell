// Cookies files for yt-dlp, one per platform. Uploaded files live outside the app
// folder (so a redeploy keeps them, and the web server never serves them), mode 600.
// YTDLP_COOKIES_YOUTUBE / YTDLP_COOKIES_INSTAGRAM, when set, take precedence.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const PLATFORMS = { youtube: 'youtube.com', instagram: 'instagram.com' };
const ENV = { youtube: 'YTDLP_COOKIES_YOUTUBE', instagram: 'YTDLP_COOKIES_INSTAGRAM' };

let dir;
function cookieDir() {
  if (dir) return dir;
  const tries = [process.env.COOKIES_DIR, path.join(os.homedir(), '.clipwell', 'cookies'), path.join(ROOT, '.data', 'cookies')].filter(Boolean);
  for (const d of tries) {
    try { fs.mkdirSync(d, { recursive: true, mode: 0o700 }); fs.accessSync(d, fs.constants.W_OK); return (dir = d); } catch { /* next */ }
  }
  throw new Error('No writable folder for cookies. Set COOKIES_DIR.');
}
const stored = (p) => path.join(cookieDir(), `${p}.txt`);

/** A random secret kept next to the cookies, so every app process (and restart) shares it. */
export function sharedSecret() {
  const f = path.join(path.dirname(cookieDir()), 'page-secret');
  try { const s = fs.readFileSync(f, 'utf8').trim(); if (s.length >= 32) return s; } catch { /* create */ }
  const s = crypto.randomBytes(32).toString('hex');
  try { fs.writeFileSync(f, s, { mode: 0o600, flag: 'wx' }); return s; }
  catch { return fs.readFileSync(f, 'utf8').trim(); } // another process wrote it first
}

/** Path to pass to yt-dlp --cookies, or null. */
export function cookiePath(platform) {
  const env = process.env[ENV[platform]];
  if (env) return env;
  try { const f = stored(platform); return fs.existsSync(f) ? f : null; } catch { return null; }
}

/** Parse Netscape cookies text; returns the cookies for the platform's domain. Throws on bad input. */
export function parseCookies(platform, text) {
  const domain = PLATFORMS[platform];
  if (!domain) throw new CookieError('Unknown platform.');
  const lines = String(text || '').replace(/^﻿/, '').split(/\r?\n/);
  const rows = lines.map(l => l.replace(/^#HttpOnly_/, '')).filter(l => l.trim() && !l.startsWith('#')).map(l => l.split('\t'));
  if (!rows.length) throw new CookieError('The file has no cookies. Export it in Netscape (cookies.txt) format.');
  if (rows.some(r => r.length < 7)) throw new CookieError('This is not a Netscape cookies.txt file (each line needs 7 tab-separated fields).');
  const mine = rows.filter(r => { const d = r[0].replace(/^\./, '').toLowerCase(); return d === domain || d.endsWith('.' + domain); });
  if (!mine.length) throw new CookieError(`No ${domain} cookies in this file. Export while on ${domain}.`);
  return mine;
}

export class CookieError extends Error { constructor(m) { super(m); this.status = 422; } }

export function saveCookies(platform, text) {
  parseCookies(platform, text);
  const body = String(text).replace(/^﻿/, '').replace(/\r\n/g, '\n');
  const f = stored(platform), tmp = f + '.tmp';
  fs.writeFileSync(tmp, body.startsWith('# Netscape') ? body : '# Netscape HTTP Cookie File\n' + body, { mode: 0o600 });
  fs.renameSync(tmp, f);
  return cookieInfo(platform);
}

export function deleteCookies(platform) {
  try { fs.unlinkSync(stored(platform)); } catch { /* none */ }
  return cookieInfo(platform);
}

/** What the admin page shows. Never returns cookie values. */
export function cookieInfo(platform) {
  if (process.env[ENV[platform]]) return { platform, set: true, source: 'env' };
  try {
    const f = stored(platform);
    if (!fs.existsSync(f)) return { platform, set: false };
    const st = fs.statSync(f);
    let count = 0, expires = null;
    try {
      const rows = parseCookies(platform, fs.readFileSync(f, 'utf8'));
      count = rows.length;
      const exp = rows.map(r => Number(r[4])).filter(n => n > 0);
      if (exp.length) expires = new Date(Math.min(...exp) * 1000).toISOString();
    } catch { /* show as set but unreadable */ }
    return { platform, set: true, source: 'upload', updated: st.mtime.toISOString(), count, expires };
  } catch (e) {
    return { platform, set: false, error: e.message };
  }
}
