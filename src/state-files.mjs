// File-safety helpers for the state dir (~/.e2ebot): small JSON files that are never trusted blindly (no symlinks, our
// own uid, size caps) and the trusted directory of the hub. Shared by the hub and the run side.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';

export const stateDir = () => process.env.E2EBOT_STATE_DIR || path.join(os.homedir(), '.e2ebot');
export const ours = st => typeof process.getuid !== 'function' || st.uid === process.getuid();

const bad = (dir, why) => new Error(`e2ebot: hub state dir ${dir} ${why} (set E2EBOT_STATE_DIR to a private directory of yours)`);

// Every component of `real` (an existing real path) must be a directory of root or of ours that no group/other can write
// (unless sticky, like /tmp). The last one must be ours with no group/other write bit, unless `parent`: then it is held to
// the same rule as the ancestors, because it is only the place where a new directory will be created.
function walkTrusted(real, parent) {
  const parts = real.split(path.sep), uid = process.getuid();
  for (let i = 1; i <= parts.length; i++) {
    const p = parts.slice(0, i).join(path.sep) || path.sep, last = i === parts.length && !parent, st = fs.lstatSync(p);
    if (!st.isDirectory()) throw bad(p, 'is not a directory');
    if (last ? st.uid !== uid : st.uid !== 0 && st.uid !== uid) throw bad(p, 'is owned by another user');
    if ((st.mode & 0o022) && (last || !(st.mode & 0o1000))) throw bad(p, 'is writable by group or others');
  }
}

/**
 * The hub's state dir as one absolute real path, checked once; every later file operation uses it. Every component
 * from the root must be a directory of root or of ours that no group/other can write (unless sticky, like /tmp). The
 * last one must be ours with no group/other write bit. With `create`, the nearest existing ancestor is checked first,
 * then each missing component is made with mkdir(0700), one at a time; only a directory that this very call made is
 * chmodded 0700 (EEXIST: never chmodded, checked like any existing one). An existing directory is never chmodded: it
 * is refused instead. Extended ACLs (macOS) are not read: only mode bits and owners. Throws otherwise.
 * Windows: the profile check runs on the nearest existing ancestor and on each resolved directory before the next one is made.
 * `_beforeMkdir(path)` and `_win` (a home dir: take the Windows branch with it) are hooks for tests.
 */
export function trustedDir(dir, { create = false, _beforeMkdir, _win } = {}) {
  const abs = path.resolve(dir), posix = !_win && typeof process.getuid === 'function';
  // Windows has no owner or mode in Node: only the user profile (private by default ACL) is trusted. The account's
  // home (os.userInfo), not the USERPROFILE variable. A real ACL check is tracked as W1 (phase C, Windows runner).
  const inProfile = real => {
    const home = fs.realpathSync(_win ?? os.userInfo().homedir), rel = path.relative(home.toLowerCase(), real.toLowerCase());
    if (rel.startsWith('..') || path.isAbsolute(rel)) throw bad(real, 'is outside your user profile, so its access rights cannot be checked');
  };
  if (create) {
    const missing = [];
    let top = abs;
    for (;;) {
      try { fs.lstatSync(top); break; } catch (e) { if (e.code !== 'ENOENT' || path.dirname(top) === top) break; missing.unshift(path.basename(top)); top = path.dirname(top); }
    }
    let cur;
    try { cur = fs.realpathSync(top); } catch { throw bad(top, 'cannot be resolved'); }
    if (posix && missing.length) walkTrusted(cur, true);
    if (!posix && missing.length) inProfile(cur);
    for (const [i, name] of missing.entries()) {
      const p = path.join(cur, name);
      _beforeMkdir?.(p);
      try { fs.mkdirSync(p, { mode: 0o700 }); fs.chmodSync(p, 0o700); } catch (e) { if (e.code !== 'EEXIST') throw e; }
      try { cur = fs.realpathSync(p); } catch { throw bad(p, 'cannot be resolved'); }
      if (posix && i < missing.length - 1) walkTrusted(cur, true);
      if (!posix && i < missing.length - 1) inProfile(cur);
    }
  }
  let real;
  try { real = fs.realpathSync(abs); } catch { throw bad(abs, 'cannot be resolved'); }
  if (!posix) {
    inProfile(real);
    return real;
  }
  walkTrusted(real, false);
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

const MAX_LABEL = 120;

/** Strips control characters, trims, caps at 120 characters. */
export const cleanLabel = s => String(s ?? '').replace(/[\p{Cc}\u2028\u2029]/gu, '').trim().slice(0, MAX_LABEL);

/** `<folder>` plus ` · <branch>` when the folder is in a git checkout. Reads .git files only; never throws. */
export function defaultLabel(cwd = process.cwd()) {
  let base = '';
  try {
    base = path.basename(cwd);
    let dir = path.resolve(cwd);
    for (;;) {
      const g = path.join(dir, '.git');
      let st = null; try { st = fs.lstatSync(g); } catch {}
      if (st) {
        let gitdir = g;
        if (st.isFile()) {
          const m = /^gitdir:\s*(.+)$/m.exec(fs.readFileSync(g, 'utf8'));
          if (!m) break;
          gitdir = path.resolve(dir, m[1].trim());
        }
        const head = fs.readFileSync(path.join(gitdir, 'HEAD'), 'utf8').trim();
        const ref = /^ref:\s*refs\/heads\/(.+)$/.exec(head);
        const branch = ref ? ref[1] : /^[0-9a-f]{40,64}$/i.test(head) ? head.slice(0, 7) : '';
        return cleanLabel(branch ? `${base} · ${branch}` : base);
      }
      const up = path.dirname(dir);
      if (up === dir) break;
      dir = up;
    }
  } catch {}
  return cleanLabel(base);
}
