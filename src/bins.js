// Find runnable copies of yt-dlp and ffmpeg. Shared hosts (Hostinger included) may
// drop the execute bit when they copy a build, mount /tmp noexec, or lack Python.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const WIN = process.platform === 'win32';
const attempts = [];

const writableDir = (d) => { try { fs.mkdirSync(d, { recursive: true }); fs.accessSync(d, fs.constants.W_OK); return true; } catch { return false; } };

// The standalone yt-dlp build unpacks itself into TMPDIR before running, so TMPDIR
// must allow executing files. Prefer folders next to the app or in the home folder.
const EXEC_TMP = [path.join(ROOT, '.tmp'), path.join(os.homedir(), '.clipwell', 'tmp'), os.tmpdir()].find(writableDir) || os.tmpdir();
export const toolEnv = { ...process.env, TMPDIR: EXEC_TMP, TEMP: EXEC_TMP, TMP: EXEC_TMP };

function works(kind, cmd, args) {
  try {
    const r = spawnSync(cmd, args, { timeout: 30_000, windowsHide: true, env: toolEnv });
    const ok = r.status === 0;
    attempts.push({ kind, cmd: path.basename(String(cmd)), ok, code: r.error?.code ?? r.status, err: ok ? '' : String(r.stderr || r.error?.message || '').slice(0, 300) });
    return ok;
  } catch (e) {
    attempts.push({ kind, cmd: path.basename(String(cmd)), ok: false, err: e.message });
    return false;
  }
}
const executable = (f) => { try { fs.accessSync(f, fs.constants.X_OK); return true; } catch { return false; } };

/** Paths to try for `file`: itself (with the execute bit restored), then copies in exec-friendly folders. */
function* candidates(file, name) {
  if (!file || !fs.existsSync(file)) return;
  if (WIN) { yield file; return; }
  try { fs.chmodSync(file, 0o755); } catch { /* read-only */ }
  if (executable(file)) yield file;
  for (const dir of [path.join(os.homedir(), '.clipwell', 'bin'), path.join(ROOT, '.bin'), os.tmpdir()]) {
    try {
      if (!writableDir(dir)) continue;
      const copy = path.join(dir, name);
      fs.copyFileSync(file, copy);
      fs.chmodSync(copy, 0o755);
      if (executable(copy)) yield copy;
    } catch { /* try next */ }
  }
}

let yt, ff;

/** { cmd, pre, kind } to run yt-dlp, or null. */
export function ytdlp() {
  if (yt !== undefined) return yt;
  yt = null;
  const check = (t) => works(t.kind, t.cmd, [...t.pre, '--version']) ? (yt = t) : null;
  if (process.env.YTDLP_PATH && check({ cmd: process.env.YTDLP_PATH, pre: [], kind: 'env' })) return yt;
  for (const c of candidates(path.join(ROOT, 'bin', WIN ? 'yt-dlp.exe' : 'yt-dlp'), WIN ? 'yt-dlp.exe' : 'yt-dlp')) {
    if (check({ cmd: c, pre: [], kind: 'binary' })) return yt;
  }
  const pyz = path.join(ROOT, 'bin', 'yt-dlp.pyz');
  if (fs.existsSync(pyz)) {
    for (const py of ['python3', 'python3.12', 'python3.11', 'python3.10', 'python3.9', '/usr/bin/python3', '/usr/local/bin/python3', 'python']) {
      if (check({ cmd: py, pre: [pyz], kind: 'python' })) return yt;
    }
  }
  check({ cmd: 'yt-dlp', pre: [], kind: 'path' });
  return yt;
}

/** Path to a runnable ffmpeg, or null. */
export function ffmpeg() {
  if (ff !== undefined) return ff;
  ff = null;
  let stat = null;
  try { stat = createRequire(import.meta.url)('ffmpeg-static'); } catch { /* optional */ }
  const tries = function* () { if (process.env.FFMPEG_PATH) yield process.env.FFMPEG_PATH; yield* candidates(stat, 'ffmpeg'); yield 'ffmpeg'; };
  for (const c of tries()) if (works('ffmpeg', c, ['-version'])) { ff = c; break; }
  return ff;
}

export function toolStatus(debug = false) {
  const y = ytdlp();
  const s = { ytdlp: y ? y.kind : 'missing', ffmpeg: ffmpeg() ? 'ok' : 'missing' };
  if (debug) Object.assign(s, { platform: `${process.platform}-${process.arch}`, node: process.version, execTmp: path.basename(EXEC_TMP), attempts });
  return s;
}
