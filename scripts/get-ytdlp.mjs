// Download the official standalone yt-dlp build for this OS into ./bin (runs on npm install).
// Set SKIP_YTDLP_DOWNLOAD=1 to skip, or YTDLP_PATH to use one you installed yourself.
import { chmod, mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

if (process.env.SKIP_YTDLP_DOWNLOAD === '1' || process.env.YTDLP_PATH) process.exit(0);

const names = {
  'linux-x64': 'yt-dlp_linux', 'linux-arm64': 'yt-dlp_linux_aarch64',
  'darwin-x64': 'yt-dlp_macos', 'darwin-arm64': 'yt-dlp_macos', 'win32-x64': 'yt-dlp.exe',
};
const name = names[`${process.platform}-${process.arch}`];
if (!name) { console.warn(`[clipwell] No yt-dlp build for ${process.platform}-${process.arch}; set YTDLP_PATH.`); process.exit(0); }

const dir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin');
const out = path.join(dir, process.platform === 'win32' ? 'yt-dlp.exe' : 'yt-dlp');
const url = `https://github.com/yt-dlp/yt-dlp/releases/latest/download/${name}`;
try {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  await mkdir(dir, { recursive: true });
  await writeFile(out, Buffer.from(await res.arrayBuffer()));
  await chmod(out, 0o755);
  console.log(`[clipwell] yt-dlp saved to ${out}`);
} catch (e) {
  console.warn(`[clipwell] Could not download yt-dlp (${e.message}). Set YTDLP_PATH to an installed copy.`);
}
