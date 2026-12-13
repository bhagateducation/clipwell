// Link parsing and host allowlists.

const IG_HOSTS = new Set(['instagram.com', 'www.instagram.com', 'm.instagram.com', 'instagr.am']);
const YT_HOSTS = new Set(['youtube.com', 'www.youtube.com', 'm.youtube.com', 'music.youtube.com', 'youtu.be']);

// Files may only be fetched from these CDNs (stops the server being used to fetch arbitrary URLs).
const CDN_SUFFIXES = ['.googlevideo.com', '.ytimg.com', '.cdninstagram.com', '.fbcdn.net'];

export class LinkError extends Error {
  constructor(message, status = 422) { super(message); this.status = status; }
}

export function parseLink(raw) {
  let s = String(raw ?? '').trim();
  if (!s) throw new LinkError('Paste a link first.');
  if (s.length > 500) throw new LinkError('That link is too long.');
  if (!/^https?:\/\//i.test(s)) s = 'https://' + s;
  let u;
  try { u = new URL(s); } catch { throw new LinkError('That doesn’t look like a link.'); }
  const host = u.hostname.toLowerCase();

  if (IG_HOSTS.has(host)) {
    let m = u.pathname.match(/^\/(?:([\w.]+)\/)?(p|reels?|tv)\/([\w-]+)\/?$/);
    if (m) {
      const kind = m[2].startsWith('reel') ? 'reel' : m[2] === 'tv' ? 'video' : 'post';
      const path = kind === 'reel' ? 'reel' : m[2] === 'tv' ? 'tv' : 'p';
      return { platform: 'instagram', kind, id: m[3], user: m[1] || null, url: `https://www.instagram.com/${path}/${m[3]}/` };
    }
    m = u.pathname.match(/^\/stories\/([\w.]+)\/(\d+)\/?$/);
    if (m) return { platform: 'instagram', kind: 'story', id: m[2], url: `https://www.instagram.com/stories/${m[1]}/${m[2]}/` };
    throw new LinkError('That doesn’t look like a post, reel or story link.');
  }

  if (YT_HOSTS.has(host)) {
    let id = null, kind = 'video';
    if (host === 'youtu.be') id = u.pathname.slice(1).split('/')[0];
    else if (u.pathname === '/watch') id = u.searchParams.get('v');
    else {
      const m = u.pathname.match(/^\/(shorts|live|embed|v)\/([\w-]+)/);
      if (m) { id = m[2]; if (m[1] === 'shorts') kind = 'short'; }
    }
    if (!id || !/^[\w-]{11}$/.test(id)) throw new LinkError('That doesn’t look like a YouTube video link.');
    return { platform: 'youtube', kind, id, url: `https://www.youtube.com/watch?v=${id}` };
  }

  throw new LinkError('Paste a link to an Instagram post or a YouTube video.');
}

export function isCdnUrl(url) {
  try {
    const u = new URL(url);
    const host = u.hostname.toLowerCase();
    return u.protocol === 'https:' && !u.port && !u.username && !u.password && CDN_SUFFIXES.some(s => host.endsWith(s));
  } catch { return false; }
}
