// The hub's single-instance lock: held by the hub process for its whole life and released by the kernel when it dies
// (also on kill -9). No pid check, no age rule: a live holder keeps it, a dead one never does.
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { ours } from './state-files.mjs';

export class HubBusyError extends Error {
  constructor(msg = 'e2ebot: a hub already runs for this state dir') { super(msg); this.name = 'HubBusyError'; }
}

const sha = s => crypto.createHash('sha256').update(s).digest('hex').slice(0, 32);

/** Lock identity per platform: a file path (darwin, freebsd), an abstract Unix socket name (linux), a named pipe (win32), else null. `who` is the uid (linux) or user name (win32). */
export function lockName(platform, realDir, who) {
  if (platform === 'darwin' || platform === 'freebsd') return path.join(realDir, 'hub.lock');
  if (platform === 'linux') return `\0e2ebot-hub-${who}-${sha(realDir)}`;
  // NTFS is case-insensitive by default, so case variants of one dir share one name (a case-sensitive dir is not told apart).
  if (platform === 'win32') return `\\\\.\\pipe\\e2ebot-hub-${sha(who + realDir.toLowerCase())}`;
  return null;
}

const listenLock = name => new Promise((resolve, reject) => {
  const server = net.createServer(s => s.destroy()); // never unref'd; a stranger that connects is dropped, so close() cannot hang
  server.once('error', e => reject(e.code === 'EADDRINUSE' ? new HubBusyError() : e));
  server.listen({ path: name, exclusive: true }, () => resolve({ release: () => new Promise(r => server.close(() => r())) }));
});

/** Abstract socket names need Node 20.8 on Linux (earlier versions strip the leading NUL). Other platforms: any version. */
export const hubNodeOk = (platform, version) => {
  if (platform !== 'linux') return true;
  const [maj, min] = version.split('.').map(Number);
  return maj > 20 || (maj === 20 && min >= 8);
};

const openLock = name => {
  const c = fs.constants;
  // O_EXLOCK (flock at open) is not exported by Node; 0x20 on darwin and freebsd. The fd stays open for the hub's life.
  const O_EXLOCK = 0x20;
  try { return fs.openSync(name, c.O_RDWR | c.O_CREAT | c.O_NOFOLLOW | c.O_NONBLOCK | O_EXLOCK, 0o600); }
  catch (e) { throw e.code === 'EAGAIN' || e.code === 'EWOULDBLOCK' ? new HubBusyError() : e; }
};

/** Takes the lock for `realDir` (a trusted real path) or throws HubBusyError. `release()` gives it back. `_platform`, `_version` (the Node floor decision) and `_fchmod` are test hooks. */
export async function acquireHubLock(realDir, { _platform = process.platform, _version = process.versions.node, _fchmod = fs.fchmodSync } = {}) {
  if (!hubNodeOk(_platform, _version)) throw new Error('e2ebot: the e2ebot hub needs Node >= 20.8 on Linux');
  const name = lockName(process.platform, realDir, process.platform === 'win32' ? os.userInfo().username : process.getuid?.());
  if (!name) throw new Error(`e2ebot: the hub is not supported on ${process.platform}`);
  if (process.platform === 'linux' || process.platform === 'win32') {
    // On Linux another local user can squat the abstract name: denial of service only (they cannot read ui.json),
    // and the hub then refuses to start with this message. Two hubs in different network namespaces that share one
    // state dir are not prevented (both work, the last ui.json wins): not a confidentiality issue.
    return listenLock(name);
  }
  let fd;
  try { fd = openLock(name); }
  catch (e) {
    // A lock file left at mode 000 (by a restrictive umask or an old crash): repair it when it is a regular file of ours.
    let l; if (e.code === 'EACCES') try { l = fs.lstatSync(name); } catch {}
    if (!l?.isFile() || l.isSymbolicLink() || !ours(l)) throw e;
    fs.chmodSync(name, 0o600);
    fd = openLock(name);
  }
  try { _fchmod(fd, 0o600); } catch (e) { try { fs.closeSync(fd); } catch {} throw e; }
  return { release: () => { try { fs.closeSync(fd); } catch {} } };
}
