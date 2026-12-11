import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.COOKIES_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'cw-cookies-'));
delete process.env.YTDLP_COOKIES_YOUTUBE;
const { createApp } = await import('../src/app.js');
const { cookiePath, parseCookies, CookieError } = await import('../src/cookies.js');

const TOKEN = 'test-token-0123456789';
const YT = '# Netscape HTTP Cookie File\n.youtube.com\tTRUE\t/\tTRUE\t1999999999\tSID\tabc\n#HttpOnly_.youtube.com\tTRUE\t/\tTRUE\t1899999999\tHSID\tdef\n';

test('cookie files are checked', () => {
  assert.equal(parseCookies('youtube', YT).length, 2);
  assert.throws(() => parseCookies('youtube', 'hello world'), CookieError);
  assert.throws(() => parseCookies('youtube', '.instagram.com\tTRUE\t/\tTRUE\t0\tsessionid\tx\n'), CookieError);
  assert.throws(() => parseCookies('youtube', '.youtube.com.evil.com\tTRUE\t/\tTRUE\t0\tSID\tx\n'), CookieError);
});

async function withServer(opts, fn) {
  const srv = createApp(opts).listen(0);
  await new Promise(r => srv.once('listening', r));
  try { await fn(`http://127.0.0.1:${srv.address().port}`); } finally { srv.close(); }
}

test('admin API needs a token, then stores cookies without showing them', () => withServer({ adminToken: TOKEN }, async (b) => {
  const h = (t) => ({ Authorization: 'Bearer ' + t });
  assert.equal((await fetch(b + '/api/admin/cookies')).status, 401);
  assert.equal((await fetch(b + '/api/admin/cookies', { headers: h('wrong-token-0123456789') })).status, 401);
  let r = await fetch(b + '/api/admin/cookies/youtube', { method: 'PUT', headers: h(TOKEN), body: 'not cookies' });
  assert.equal(r.status, 422);
  r = await fetch(b + '/api/admin/cookies/youtube', { method: 'PUT', headers: h(TOKEN), body: YT });
  const info = await r.json();
  assert.equal(r.status, 200);
  assert.deepEqual([info.set, info.source, info.count], [true, 'upload', 2]);
  assert.ok(!JSON.stringify(info).includes('abc'));
  assert.ok(cookiePath('youtube').startsWith(process.env.COOKIES_DIR));
  if (process.platform !== 'win32') assert.equal(fs.statSync(cookiePath('youtube')).mode & 0o777, 0o600);
  r = await fetch(b + '/api/admin/cookies/youtube', { method: 'DELETE', headers: h(TOKEN) });
  assert.equal((await r.json()).set, false);
  assert.equal(cookiePath('youtube'), null);
  assert.equal((await fetch(b + '/api/admin/cookies/tiktok', { method: 'DELETE', headers: h(TOKEN) })).status, 404);
}));

test('admin is off without a long enough token', () => withServer({ adminToken: 'short' }, async (b) => {
  assert.equal((await fetch(b + '/api/admin/cookies', { headers: { Authorization: 'Bearer short' } })).status, 503);
  const page = await fetch(b + '/admin');
  assert.equal(page.status, 200);
  assert.match(page.headers.get('x-robots-tag'), /noindex/);
}));
