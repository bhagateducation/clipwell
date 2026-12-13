import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../src/app.js';
import { isCdnUrl } from '../src/links.js';

async function withServer(opts, fn) {
  const server = createApp({ platforms: { instagram: true, youtube: false }, pageSecret: 'sec-test', ...opts }).listen(0);
  await new Promise(r => server.once('listening', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  try { await fn(base); } finally { server.close(); }
}
const tokenOf = (html) => (html.match(/name="cw-token" content="([^"]+)"/) || [])[1];

test('pages carry security headers and a nonce CSP that covers every script', async () => {
  await withServer({}, async (b) => {
    const r = await fetch(b + '/');
    const html = await r.text();
    const csp = r.headers.get('content-security-policy');
    const nonce = /'nonce-([^']+)'/.exec(csp)[1];
    assert.match(csp, /frame-ancestors 'none'/);
    assert.match(csp, /object-src 'none'/);
    assert.equal(r.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(r.headers.get('x-frame-options'), 'DENY');
    assert.equal(r.headers.get('x-powered-by'), null);
    const scripts = html.match(/<script[^>]*>/g);
    assert.ok(scripts.length >= 2);
    for (const s of scripts) assert.ok(s.includes(`nonce="${nonce}"`), s);
    assert.notEqual(nonce, /'nonce-([^']+)'/.exec((await fetch(b + '/')).headers.get('content-security-policy'))[1]);
    assert.ok(!html.includes('{{ORIGIN}}'));
    const a = await fetch(b + '/admin');
    assert.match(a.headers.get('content-security-policy'), /nonce-/);
    assert.match(a.headers.get('x-robots-tag'), /noindex/);
  });
});

test('resolve refuses bad tokens, bad bodies and other sites', async () => {
  await withServer({ extract: async () => { throw new Error('must not run'); } }, async (b) => {
    const tok = tokenOf(await (await fetch(b + '/')).text());
    const post = (body, h = {}) => fetch(b + '/api/resolve', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Clipwell-Token': tok, ...h }, body });
    assert.equal((await post('{"url":"https://www.instagram.com/reel/abc/"}', { 'X-Clipwell-Token': tok.slice(0, -1) + 'x' })).status, 403);
    assert.equal((await post('{"url":"x"}', { 'X-Clipwell-Token': tok + '.extra' })).status, 403);
    assert.equal((await post('{"url":"x"}', { 'Sec-Fetch-Site': 'cross-site' })).status, 403);
    const bad = await post('{not json');
    assert.equal(bad.status, 400);
    assert.deepEqual(Object.keys(await bad.json()), ['error']);
    assert.equal((await post(JSON.stringify({ url: { a: 1 } }))).status, 422);
    assert.equal((await post(JSON.stringify({ url: 'x'.repeat(5000) }))).status, 413);
    assert.equal((await post(JSON.stringify({ url: 'https://evil.example.com/reel/abc/' }))).status, 422);
  });
});

test('download tokens are checked and the CDN allowlist is strict', async () => {
  await withServer({}, async (b) => {
    assert.equal((await fetch(b + '/api/file/../../etc/passwd')).status, 404);
    assert.equal((await fetch(b + '/api/file/' + 'a'.repeat(22))).status, 410);
    assert.equal((await fetch(b + '/api/file/short')).status, 410);
  });
  assert.equal(isCdnUrl('https://scontent.cdninstagram.com/v/x.mp4'), true);
  for (const u of ['http://scontent.cdninstagram.com/x', 'https://cdninstagram.com.evil.com/x', 'https://evilcdninstagram.com/x',
    'https://scontent.cdninstagram.com:8443/x', 'https://user:pw@scontent.cdninstagram.com/x', 'file:///etc/passwd', 'not a url'])
    assert.equal(isCdnUrl(u), false, u);
});

test('robots.txt and sitemap.xml point at the site', async () => {
  await withServer({}, async (b) => {
    const robots = await (await fetch(b + '/robots.txt')).text();
    assert.match(robots, /Disallow: \/api\//);
    assert.match(robots, new RegExp(`Sitemap: ${b}/sitemap.xml`));
    assert.match(await (await fetch(b + '/sitemap.xml')).text(), new RegExp(`<loc>${b}/</loc>`));
  });
});
