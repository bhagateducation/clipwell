import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseLink, isCdnUrl, LinkError } from '../src/links.js';
import { buildResult, fillSizes, fmtSize } from '../src/extract.js';
import { parseRange } from '../src/stream.js';
import { createApp } from '../src/app.js';

test('parses Instagram and YouTube links', () => {
  const cases = [
    ['https://www.instagram.com/reel/C9xY2kLpQ4a/', 'instagram', 'reel', 'C9xY2kLpQ4a'],
    ['instagram.com/p/AbC_123/?igsh=xyz', 'instagram', 'post', 'AbC_123'],
    ['https://www.instagram.com/stories/some.user/3456789012/', 'instagram', 'story', '3456789012'],
    ['https://www.youtube.com/watch?v=dQw4w9WgXcQ&list=PL1', 'youtube', 'video', 'dQw4w9WgXcQ'],
    ['https://youtu.be/dQw4w9WgXcQ?t=3', 'youtube', 'video', 'dQw4w9WgXcQ'],
    ['https://m.youtube.com/shorts/dQw4w9WgXcQ', 'youtube', 'short', 'dQw4w9WgXcQ'],
  ];
  for (const [raw, platform, kind, id] of cases) {
    assert.deepEqual((({ platform, kind, id }) => ({ platform, kind, id }))(parseLink(raw)), { platform, kind, id }, raw);
  }
});

test('rejects other links', () => {
  for (const raw of ['', 'https://evil.com/reel/abc/', 'https://instagram.com.evil.com/p/abc/',
    'https://www.instagram.com/someone/', 'https://www.youtube.com/watch?v=short', 'javascript:alert(1)']) {
    assert.throws(() => parseLink(raw), LinkError, raw);
  }
});

test('CDN allowlist blocks other hosts', () => {
  assert.ok(isCdnUrl('https://rr3---sn-abc.googlevideo.com/videoplayback?x=1'));
  assert.ok(isCdnUrl('https://scontent.cdninstagram.com/v/x.mp4'));
  assert.ok(isCdnUrl('https://i.ytimg.com/vi/x/maxresdefault.jpg'));
  assert.ok(!isCdnUrl('http://scontent.cdninstagram.com/x.mp4'));
  assert.ok(!isCdnUrl('https://googlevideo.com.evil.com/x'));
  assert.ok(!isCdnUrl('https://169.254.169.254/latest'));
});

const G = 'https://rr1.googlevideo.com/videoplayback?itag=';
const ytInfo = {
  title: 'Demo', channel: 'Chan', duration: 100, width: 3840, height: 2160,
  thumbnails: [{ url: 'https://i.ytimg.com/vi/x/hq.jpg', width: 480 }, { url: 'https://i.ytimg.com/vi/x/max.jpg', width: 1280 }],
  formats: [
    { format_id: '18', url: G + '18', protocol: 'https', ext: 'mp4', vcodec: 'avc1.42', acodec: 'mp4a.40.2', width: 640, height: 360, tbr: 500, filesize: 6_000_000 },
    { format_id: '137', url: G + '137', protocol: 'https', ext: 'mp4', vcodec: 'avc1.640028', acodec: 'none', width: 1920, height: 1080, tbr: 4000, fps: 30, filesize: 50_000_000 },
    { format_id: '248', url: G + '248', protocol: 'https', ext: 'webm', vcodec: 'vp9', acodec: 'none', width: 1920, height: 1080, tbr: 3000, fps: 30 },
    { format_id: '313', url: G + '313', protocol: 'https', ext: 'webm', vcodec: 'vp9', acodec: 'none', width: 3840, height: 2160, tbr: 18000, fps: 60, filesize_approx: 225_000_000 },
    { format_id: '140', url: G + '140', protocol: 'https', ext: 'm4a', vcodec: 'none', acodec: 'mp4a.40.2', abr: 129, filesize: 1_600_000 },
    { format_id: '251', url: G + '251', protocol: 'https', ext: 'webm', vcodec: 'none', acodec: 'opus', abr: 140, filesize: 1_700_000 },
    { format_id: 'sb0', url: G + 'sb', protocol: 'mhtml', ext: 'mhtml', vcodec: 'none', acodec: 'none' },
    { format_id: 'hls', url: 'https://manifest.googlevideo.com/x.m3u8', protocol: 'm3u8_native', ext: 'mp4', vcodec: 'avc1', acodec: 'mp4a', height: 1080 },
  ],
};

test('lists every resolution, highest first, with size estimates', () => {
  const r = buildResult(ytInfo, { platform: 'youtube', kind: 'video', id: 'x' });
  const labels = r.options.map(o => o.label);
  assert.deepEqual(labels, ['2160p 4K', '1080p Full HD', '360p', 'Audio only', 'Cover image']);
  const k4 = r.options[0];
  assert.equal(k4.plan.type, 'merge');
  assert.equal(k4.size, 225_000_000 + 1_600_000);  // video + AAC audio (m4a preferred, close to best)
  assert.equal(r.options[1].plan.video.url, G + '137');  // higher bitrate 1080p wins
  assert.equal(r.options[2].plan.type, 'direct');  // 360p already has audio
  assert.equal(r.thumbnail, 'https://i.ytimg.com/vi/x/max.jpg');
  assert.equal(r.title, 'Demo');
});

test('formats sizes', () => {
  assert.equal(fmtSize(0), '');
  assert.equal(fmtSize(5 * 1024 * 1024), '5.0 MB');
  assert.equal(fmtSize(3 * 1024 ** 3), '3.00 GB');
});

test('parses Range headers', () => {
  assert.deepEqual(parseRange('bytes=100-', null), { start: 100, end: null });
  assert.deepEqual(parseRange('bytes=0-99', 50), { start: 0, end: 49 });
  assert.deepEqual(parseRange('bytes=-10', 100), { start: 90, end: 99 });
  assert.equal(parseRange('bytes=200-', 100), 'invalid');
  assert.equal(parseRange('nope', 100), null);
});

async function withServer(opts, fn) {
  const server = createApp({ platforms: { instagram: true, youtube: true }, ...opts }).listen(0);
  await new Promise(r => server.once('listening', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  try { await fn(base); } finally { server.close(); }
}
const tokenFor = async (base) => ((await (await fetch(base + '/')).text()).match(/name="cw-token" content="([^"]+)"/) || [])[1];
const post = async (base, url, headers = {}) => fetch(base + '/api/resolve', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Clipwell-Token': await tokenFor(base), ...headers }, body: JSON.stringify({ url }) });

test('resolve is private to the site’s own pages', async () => {
  await withServer({ pageSecret: 'test-secret', extract: async (link) => buildResult(ytInfo, link) }, async (base) => {
    const raw = (h) => fetch(base + '/api/resolve', { method: 'POST', headers: { 'Content-Type': 'application/json', ...h }, body: JSON.stringify({ url: 'https://youtu.be/dQw4w9WgXcQ' }) });
    assert.equal((await raw({})).status, 403);
    assert.equal((await raw({ 'X-Clipwell-Token': 'abc.def' })).status, 403);
    const old = (Date.now() - 13 * 3600_000).toString(36);
    assert.equal((await raw({ 'X-Clipwell-Token': `${old}.${'x'.repeat(32)}` })).status, 403);
    assert.equal((await post(base, 'https://youtu.be/dQw4w9WgXcQ', { 'Sec-Fetch-Site': 'cross-site' })).status, 403);
    assert.equal((await post(base, 'https://youtu.be/dQw4w9WgXcQ', { 'Sec-Fetch-Site': 'same-origin' })).status, 200);
    const health = await (await fetch(base + '/api/health?debug=1')).json();
    assert.equal(health.tools.attempts, undefined);
  });
});

test('API resolves a link and hides CDN URLs behind tokens', async () => {
  await withServer({ extract: async (link) => buildResult(ytInfo, link) }, async (base) => {
    const r = await post(base, 'https://youtu.be/dQw4w9WgXcQ');
    assert.equal(r.status, 200);
    const j = await r.json();
    assert.equal(j.options[0].sizeText, '216.1 MB');
    assert.ok(j.options.every(o => o.file.startsWith('/api/file/')));
    assert.ok(!JSON.stringify(j).includes('googlevideo'));
    assert.equal((await fetch(base + '/api/file/nope')).status, 410);
    assert.equal((await post(base, 'https://example.com/x')).status, 422);
  });
});

test('API rate-limits per client', async () => {
  await withServer({ rate: 2, extract: async () => { throw new LinkError('x', 404); } }, async (base) => {
    const codes = [];
    for (let i = 0; i < 3; i++) codes.push((await post(base, 'bad')).status);
    assert.deepEqual(codes, [422, 422, 429]);
  });
});

test('YouTube with only HLS above 360p: HLS fills the missing heights and gives audio', () => {
  const cdn = 'https://rr1---sn-x.googlevideo.com/videoplayback?id=1';
  const m3u8 = 'https://manifest.googlevideo.com/api/manifest/hls_playlist/id/1/file/index.m3u8';
  const info = {
    id: 'aqz-KE-bpKQ', title: 'T', duration: 100, extractor_key: 'Youtube', webpage_url: 'https://www.youtube.com/watch?v=aqz-KE-bpKQ',
    formats: [
      { format_id: '18', protocol: 'https', url: cdn, ext: 'mp4', vcodec: 'avc1', acodec: 'mp4a.40.2', width: 640, height: 360, tbr: 500 },
      { format_id: '93', protocol: 'm3u8_native', url: m3u8, ext: 'mp4', vcodec: 'avc1', acodec: 'mp4a.40.2', width: 640, height: 360, tbr: 800 },
      { format_id: '300', protocol: 'm3u8_native', url: m3u8, ext: 'mp4', vcodec: 'avc1', acodec: 'mp4a.40.2', width: 1280, height: 720, tbr: 3800, fps: 60 },
    ],
  };
  const r = buildResult(info, parseLink('https://youtu.be/aqz-KE-bpKQ'));
  const v = r.options.filter(o => o.kind === 'video');
  assert.deepEqual(v.map(o => [o.height, o.plan.type]), [[720, 'hls'], [360, 'direct']]);
  const a = r.options.find(o => o.kind === 'audio');
  assert.equal(a.plan.type, 'hls');
  assert.equal(a.plan.audioOnly, true);
});

test('YouTube is off unless ENABLE_YOUTUBE=1', async () => {
  const saved = process.env.ENABLE_YOUTUBE;
  delete process.env.ENABLE_YOUTUBE;
  try {
    await withServer({ platforms: undefined, pageSecret: 'test-secret', extract: async () => { throw new Error('must not be called'); } }, async (base) => {
      const r = await post(base, 'https://youtu.be/dQw4w9WgXcQ');
      assert.equal(r.status, 403);
      assert.match((await r.json()).error, /Instagram posts only/);
      assert.deepEqual((await (await fetch(base + '/api/health')).json()).platforms, ['instagram']);
    });
  } finally { if (saved !== undefined) process.env.ENABLE_YOUTUBE = saved; }
});

test('Instagram: H.264 over VP9, @username not the numeric id, largest cover', () => {
  const cdn = 'https://scontent.cdninstagram.com/v/';
  const info = {
    id: 'DfUcq9aRcm4', uploader_id: '41522031845', uploader: 'Dr Ramniwas', description: 'hi',
    thumbnails: [
      { url: cdn + 'square.jpg', width: 540, height: 540, preference: 1 },
      { url: cdn + 'full.jpg', width: 1080, height: 1920, preference: 0 },
    ],
    formats: [
      { format_id: 'dash-v-vp9', url: cdn + 'v9', protocol: 'https', ext: 'mp4', vcodec: 'vp09.00.40.08', acodec: 'none', width: 1080, height: 1920, tbr: 900 },
      { format_id: 'dash-v-avc', url: cdn + 'avc', protocol: 'https', ext: 'mp4', vcodec: 'avc1.640028', acodec: 'none', width: 1080, height: 1920, tbr: 700 },
      { format_id: 'dash-a', url: cdn + 'a', protocol: 'https', ext: 'm4a', vcodec: 'none', acodec: 'mp4a.40.2', abr: 64 },
    ],
  };
  const r = buildResult(info, parseLink('https://www.instagram.com/dr_ramniwas_bijarniya/reel/DfUcq9aRcm4/'));
  assert.equal(r.author, 'dr_ramniwas_bijarniya');
  assert.equal(r.options[0].codec, 'avc1');
  assert.equal(r.options[0].plan.video.url, cdn + 'avc');
  assert.equal(r.thumbnail, cdn + 'full.jpg');
  assert.deepEqual([r.width, r.height], [1080, 1920]);
});

test('missing sizes are read from the CDN', async () => {
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, o) => ({ url, status: 206, body: null,
    headers: new Headers({ 'content-range': `bytes 0-0/${url.endsWith('v') ? 5_000_000 : 700_000}` }), o });
  try {
    const opts = [
      { size: 0, plan: { type: 'merge', video: { url: 'https://x.cdninstagram.com/v' }, audio: { url: 'https://x.cdninstagram.com/a' } } },
      { size: 0, plan: { type: 'direct', url: 'https://evil.example.com/a' } },
    ];
    await fillSizes(opts);
    assert.equal(opts[0].size, 5_700_000);
    assert.equal(opts[1].size, 0);
  } finally { globalThis.fetch = realFetch; }
});
