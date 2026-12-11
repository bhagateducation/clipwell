// Download the official yt-dlp builds into ./bin (runs on npm install):
// - the standalone build for this OS (no Python needed), and
// - on Linux/macOS also the Python zipapp, used when the host won't run the binary.
// Set SKIP_YTDLP_DOWNLOAD=1 to skip, or YTDLP_PATH to use one you installed yourself.
import { chmod, mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

if (process.env.SKIP_YTDLP_DOWNLOAD === '1' || process.env.YTDLP_PATH) process.exit(0);

const BASE = 'https://github.com/yt-dlp/yt-dlp/releases/latest/download/';
const names = {
  'linux-x64': 'yt-dlp_linux', 'linux-arm64': 'yt-dlp_linux_aarch64',
  'darwin-x64': 'yt-dlp_macos', 'darwin-arm64': 'yt-dlp_macos', 'win32-x64': 'yt-dlp.exe',
};
const dir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin');
const win = process.platform === 'win32';

async function get(asset, out) {
  try {
    const res = await fetch(BASE + asset);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    await mkdir(dir, { recursive: true });
    await writeFile(out, Buffer.from(await res.arrayBuffer()));
    await chmod(out, 0o755);
    console.log(`[clipwell] ${asset} saved to ${out}`);
  } catch (e) {
    console.warn(`[clipwell] Could not download ${asset} (${e.message}).`);
  }
}

const name = names[`${process.platform}-${process.arch}`];
if (name) await get(name, path.join(dir, win ? 'yt-dlp.exe' : 'yt-dlp'));
else console.warn(`[clipwell] No standalone yt-dlp for ${process.platform}-${process.arch}.`);
if (!win) await get('yt-dlp', path.join(dir, 'yt-dlp.pyz'));
