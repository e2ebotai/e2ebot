// File-safety helpers for the state dir (~/.e2ebot): private directories and small JSON files that are never trusted
// blindly (no symlinks, our own uid, size caps, no group/other access). Shared by the run registry and the hub.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';

export const stateDir = () => process.env.E2EBOT_STATE_DIR || path.join(os.homedir(), '.e2ebot');
export const alive = pid => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };
export const ours = st => typeof process.getuid !== 'function' || st.uid === process.getuid();

/** Creates `dir` (0700) when missing and checks it: a real directory of ours, not a symlink. Throws otherwise. */
export function ensurePrivateDir(dir) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const st = fs.lstatSync(dir);
  if (st.isSymbolicLink()) throw new Error(`${dir} is a symlink`);
  if (!st.isDirectory()) throw new Error(`${dir} is not a directory`);
  if (!ours(st)) throw new Error(`${dir} is owned by another user`);
  fs.chmodSync(dir, 0o700);
}

// Reads one JSON file: a regular file of ours, not a symlink, within the size cap, with no group/other access.
// Opens without blocking (a FIFO swapped in after lstat cannot hang us) and reads at most maxBytes + 1 bytes. Null otherwise.
export function readPrivateJson(file, maxBytes) {
  let fd;
  const open = st => st.isFile() && st.size <= maxBytes && ours(st) && (process.platform === 'win32' || !(st.mode & 0o077));
  try {
    const l = fs.lstatSync(file);
    if (!open(l)) return null;
    const c = fs.constants;
    fd = fs.openSync(file, c.O_RDONLY | (c.O_NOFOLLOW ?? 0) | (c.O_NONBLOCK ?? 0));
    const st = fs.fstatSync(fd);
    if (!open(st) || st.ino !== l.ino || st.dev !== l.dev) return null;
    const buf = Buffer.alloc(maxBytes + 1); let n = 0;
    for (;;) {
      const k = fs.readSync(fd, buf, n, buf.length - n, null);
      if (k === 0) break;
      n += k;
      if (n > maxBytes) return null;
    }
    return JSON.parse(buf.toString('utf8', 0, n));
  } catch { return null; } finally { if (fd !== undefined) try { fs.closeSync(fd); } catch {} }
}

/** Writes `obj` as JSON to a new 0600 temp file next to `file`, then renames it over `file`. Throws on failure. */
export function writePrivateJson(file, obj) {
  const tmp = path.join(path.dirname(file), `.tmp-${process.pid}-${crypto.randomBytes(8).toString('hex')}`);
  const c = fs.constants;
  const fd = fs.openSync(tmp, c.O_CREAT | c.O_EXCL | c.O_WRONLY | (c.O_NOFOLLOW ?? 0), 0o600);
  try {
    try { fs.writeSync(fd, JSON.stringify(obj)); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    fs.renameSync(tmp, file);
  } catch (e) { try { fs.unlinkSync(tmp); } catch {} throw e; }
}
