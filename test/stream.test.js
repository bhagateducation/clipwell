import { test } from 'node:test';
import assert from 'node:assert/strict';
process.env.CHUNK_MB = '0.001'; // ~1 KB chunks so a small file needs many requests
const { openChunked } = await import('../src/stream.js');

const FILE = Buffer.from(Array.from({ length: 10_000 }, (_, i) => i % 251));
const URL_ = 'https://rr1.googlevideo.com/videoplayback?x=1';

function fakeCdn({ breakAt = [], emptyAt = [], failAt = [] } = {}) {
  let n = 0;
  return async (url, { headers }) => {
    n++;
    if (failAt.includes(n)) throw new TypeError('fetch failed');
    const [, a, b] = /bytes=(\d+)-(\d*)/.exec(headers.Range);
    const s = Number(a), e = Math.min(b ? Number(b) : FILE.length - 1, FILE.length - 1);
    const part = emptyAt.includes(n) ? Buffer.alloc(0) : FILE.subarray(s, e + 1);
    const cut = breakAt.includes(n);
    const body = (async function* () {
      if (cut) { yield part.subarray(0, 300); throw new Error('socket hang up'); }
      yield part;
    })();
    return { status: 206, url, body, headers: new Map([['content-range', `bytes ${s}-${e}/${FILE.length}`], ['content-type', 'video/mp4']]) };
  };
}
const collect = async (it) => { const out = []; for await (const c of it) out.push(c); return Buffer.concat(out); };

test('chunked download survives broken, empty and failed chunks', async () => {
  const real = globalThis.fetch;
  try {
    globalThis.fetch = fakeCdn({ breakAt: [2, 5], emptyAt: [7], failAt: [9] });
    const f = await openChunked(URL_, {});
    const got = await collect(f.body);
    assert.equal(got.length, FILE.length);
    assert.ok(got.equals(FILE), 'bytes arrive complete and in order');
  } finally { globalThis.fetch = real; }
});

test('a download that keeps failing throws instead of ending short', async () => {
  const real = globalThis.fetch;
  try {
    globalThis.fetch = fakeCdn({ failAt: [2, 3, 4, 5, 6, 7, 8] });
    const f = await openChunked(URL_, {});
    await assert.rejects(collect(f.body));
  } finally { globalThis.fetch = real; }
});
