// The hub's single-instance lock: held by the hub process for its whole life and released by the kernel when it dies
// (also on kill -9). No pid check, no age rule: a live holder keeps it, a dead one never does.
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';

export class HubBusyError extends Error {
  constructor(msg = 'e2ebot: a hub already runs for this state dir') { super(msg); this.name = 'HubBusyError'; }
}

const sha = s => crypto.createHash('sha256').update(s).digest('hex').slice(0, 32);

/** Lock identity per platform: a file path (darwin, freebsd), an abstract Unix socket name (linux), a named pipe (win32), else null. `who` is the uid (linux) or user name (win32). */
export function lockName(platform, realDir, who) {
  if (platform === 'darwin' || platform === 'freebsd') return path.join(realDir, 'hub.lock');
  if (platform === 'linux') return `\0e2ebot-hub-${who}-${sha(realDir)}`;
  if (platform === 'win32') return `\\\\.\\pipe\\e2ebot-hub-${sha(who + realDir)}`;
  return null;
}

const listenLock = name => new Promise((resolve, reject) => {
  const server = net.createServer(s => s.destroy()); // never unref'd; a stranger that connects is dropped, so close() cannot hang
  server.once('error', e => reject(e.code === 'EADDRINUSE' ? new HubBusyError() : e));
  server.listen({ path: name }, () => resolve({ release: () => new Promise(r => server.close(() => r())) }));
});

/** Takes the lock for `realDir` (a trusted real path) or throws HubBusyError. `release()` gives it back. */
export async function acquireHubLock(realDir) {
  const name = lockName(process.platform, realDir, process.platform === 'win32' ? os.userInfo().username : process.getuid?.());
  if (!name) throw new Error(`e2ebot: the hub is not supported on ${process.platform}`);
  if (process.platform === 'linux' || process.platform === 'win32') {
    // On Linux another local user can squat the abstract name: denial of service only (they cannot read ui.json),
    // and the hub then refuses to start with this message.
    return listenLock(name);
  }
  const c = fs.constants;
  // O_EXLOCK (flock at open) is not exported by Node; 0x20 on darwin and freebsd. The fd stays open for the hub's life.
  const O_EXLOCK = 0x20;
  let fd;
  try { fd = fs.openSync(name, c.O_RDWR | c.O_CREAT | c.O_NOFOLLOW | c.O_NONBLOCK | O_EXLOCK, 0o600); }
  catch (e) { throw e.code === 'EAGAIN' || e.code === 'EWOULDBLOCK' ? new HubBusyError() : e; }
  try { fs.fchmodSync(fd, 0o600); } catch {}
  return { release: () => { try { fs.closeSync(fd); } catch {} } };
}
