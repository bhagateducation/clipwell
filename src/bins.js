// Find runnable copies of yt-dlp and ffmpeg. Shared hosts (Hostinger included) may
// drop the execute bit when they copy a build, or mount the app folder noexec.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const WIN = process.platform === 'win32';

const works = (cmd, args) => {
  try { return spawnSync(cmd, args, { timeout: 20_000, windowsHide: true }).status === 0; } catch { return false; }
};
const executable = (f) => { try { fs.accessSync(f, fs.constants.X_OK); return true; } catch { return false; } };

/** Return a path to `file` that can be executed, fixing permissions or copying it to tmp. */
function runnable(file, name) {
  if (!file || !fs.existsSync(file)) return null;
  if (WIN || executable(file)) return file;
  try { fs.chmodSync(file, 0o755); } catch { /* read-only */ }
  if (executable(file)) return file;
  try {
    const tmp = path.join(os.tmpdir(), `clipwell-${process.getuid?.() ?? 'u'}-${name}`);
    fs.copyFileSync(file, tmp);
    fs.chmodSync(tmp, 0o755);
    if (executable(tmp)) return tmp;
  } catch { /* tmp not usable */ }
  return null;
}

let yt, ff;

/** { cmd, pre, kind } to run yt-dlp, or null. */
export function ytdlp() {
  if (yt !== undefined) return yt;
  const tries = [];
  if (process.env.YTDLP_PATH) tries.push({ cmd: process.env.YTDLP_PATH, pre: [], kind: 'env' });
  const bin = runnable(path.join(ROOT, 'bin', WIN ? 'yt-dlp.exe' : 'yt-dlp'), 'yt-dlp');
  if (bin) tries.push({ cmd: bin, pre: [], kind: 'binary' });
  const pyz = path.join(ROOT, 'bin', 'yt-dlp.pyz');
  if (fs.existsSync(pyz)) for (const py of ['python3', 'python']) tries.push({ cmd: py, pre: [pyz], kind: 'python' });
  tries.push({ cmd: 'yt-dlp', pre: [], kind: 'path' });
  yt = tries.find(t => works(t.cmd, [...t.pre, '--version'])) || null;
  return yt;
}

/** Path to a runnable ffmpeg, or null. */
export function ffmpeg() {
  if (ff !== undefined) return ff;
  let stat = null;
  try { stat = createRequire(import.meta.url)('ffmpeg-static'); } catch { /* optional */ }
  const tries = [process.env.FFMPEG_PATH, runnable(stat, 'ffmpeg'), 'ffmpeg'].filter(Boolean);
  ff = tries.find(c => works(c, ['-version'])) || null;
  return ff;
}

export function toolStatus() {
  const y = ytdlp();
  return { ytdlp: y ? y.kind : 'missing', ffmpeg: ffmpeg() ? 'ok' : 'missing' };
}
