// File-safety helpers for the state dir (~/.e2ebot): small JSON files that are never trusted blindly (no symlinks, our
// own uid, size caps) and the trusted directory of the hub. Shared by the run registry and the hub.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';

export const stateDir = () => process.env.E2EBOT_STATE_DIR || path.join(os.homedir(), '.e2ebot');
export const alive = pid => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };
export const ours = st => typeof process.getuid !== 'function' || st.uid === process.getuid();

const bad = (dir, why) => new Error(`e2ebot: hub state dir ${dir} ${why} (set E2EBOT_STATE_DIR to a private directory of yours)`);

/**
 * The hub's state dir as one absolute real path, checked once; every later file operation uses it. Every component
 * from the root must be a directory of root or of ours that no group/other can write (unless sticky, like /tmp). The
 * last one must be ours with no group/other write bit. It is created 0700 when missing and `create` is set; an
 * existing directory is never chmodded: it is refused instead. Throws otherwise.
 */
export function trustedDir(dir, { create = false } = {}) {
  const abs = path.resolve(dir), posix = typeof process.getuid === 'function';
  let made = false;
  if (create) { try { fs.lstatSync(abs); } catch { made = true; } fs.mkdirSync(abs, { recursive: true, mode: 0o700 }); }
  let real;
  try { real = fs.realpathSync(abs); } catch { throw bad(abs, 'cannot be resolved'); }
  if (made) fs.chmodSync(real, 0o700); // only a directory created just now
  if (!posix) {
    // Windows has no owner or mode in Node: only the user profile (private by default ACL) is trusted.
    const home = fs.realpathSync(os.homedir()), rel = path.relative(home.toLowerCase(), real.toLowerCase());
    if (rel.startsWith('..') || path.isAbsolute(rel)) throw bad(real, 'is outside your user profile, so its access rights cannot be checked');
    return real;
  }
  const parts = real.split(path.sep), uid = process.getuid();
  for (let i = 1; i <= parts.length; i++) {
    const p = parts.slice(0, i).join(path.sep) || path.sep, last = i === parts.length, st = fs.lstatSync(p);
    if (!st.isDirectory()) throw bad(p, 'is not a directory');
    if (last ? st.uid !== uid : st.uid !== 0 && st.uid !== uid) throw bad(p, 'is owned by another user');
    if ((st.mode & 0o022) && (last || !(st.mode & 0o1000))) throw bad(p, 'is writable by group or others');
  }
  return real;
}

// Reads one JSON file: a regular file of ours, not a symlink, within the size cap (`private`: no group/other access
// either). Opens without blocking (a FIFO swapped in after lstat cannot hang us) and reads at most maxBytes + 1 bytes.
// `opts._afterLstat` is a hook for tests. Null otherwise.
export function readPrivateJson(file, maxBytes, opts = {}) {
  let fd;
  const okStat = st => st.isFile() && st.size <= maxBytes && ours(st) && (!opts.private || process.platform === 'win32' || !(st.mode & 0o077));
  try {
    const l = fs.lstatSync(file);
    if (!okStat(l)) return null;
    opts._afterLstat?.(file);
    const c = fs.constants;
    fd = fs.openSync(file, c.O_RDONLY | (c.O_NOFOLLOW ?? 0) | (c.O_NONBLOCK ?? 0));
    const st = fs.fstatSync(fd);
    if (!okStat(st) || st.ino !== l.ino || st.dev !== l.dev) return null;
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

/** Writes `obj` as JSON to a new 0600 temp file next to `file` (whole buffer, mode set on the fd), then renames it over `file`. Throws on failure. */
export function writePrivateJson(file, obj) {
  const tmp = path.join(path.dirname(file), `.tmp-${process.pid}-${crypto.randomBytes(8).toString('hex')}`);
  const c = fs.constants;
  const fd = fs.openSync(tmp, c.O_CREAT | c.O_EXCL | c.O_WRONLY | (c.O_NOFOLLOW ?? 0), 0o600);
  try {
    try {
      fs.fchmodSync(fd, 0o600); // a restrictive umask cannot leave it unreadable
      const buf = Buffer.from(JSON.stringify(obj));
      for (let n = 0; n < buf.length;) n += fs.writeSync(fd, buf, n, buf.length - n);
      fs.fsyncSync(fd);
    } finally { fs.closeSync(fd); }
    fs.renameSync(tmp, file);
  } catch (e) { try { fs.unlinkSync(tmp); } catch {} throw e; }
}
