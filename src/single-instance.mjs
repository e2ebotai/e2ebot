// Helpers for a background server that runs once per machine (the runs index): the /status probe, the detached spawn
// and the idle-exit timer.
import http from 'node:http';
import { spawn } from 'node:child_process';

/** GET /status of 127.0.0.1:<port>: { kind: 'index', ...status } (answers as `app`), { kind: 'none' } (nothing listens) or { kind: 'other' }. */
export const probeStatus = (port, app) => new Promise(res => {
  const req = http.get({ host: '127.0.0.1', port, path: '/status', timeout: 1000 }, r => {
    let b = ''; r.setEncoding('utf8'); r.on('data', d => { if (b.length < 4096) b += d; });
    r.on('end', () => { try { const j = JSON.parse(b); res(r.statusCode === 200 && j?.app === app ? { kind: 'index', ...j } : { kind: 'other' }); } catch { res({ kind: 'other' }); } });
  });
  req.on('timeout', () => { req.destroy(); res({ kind: 'other' }); });
  req.on('error', e => res({ kind: e.code === 'ECONNREFUSED' ? 'none' : 'other' }));
});

/** Starts `node <script> ...args` detached, with no stdio. Returns its pid; throws when it cannot be spawned. */
export function spawnDetached(script, args, env) {
  const child = spawn(process.execPath, [script, ...args], { detached: true, stdio: 'ignore', env });
  child.on('error', () => {});
  child.unref();
  return child.pid;
}

/** Idle clock: monotonic; `touch()` marks activity; `expired(active)` touches when `active`, else tells whether `idleMs` passed since the last touch. */
export function idleClock(idleMs) {
  let since = performance.now();
  return {
    touch() { since = performance.now(); },
    expired(active) {
      if (active) { since = performance.now(); return false; }
      return performance.now() - since >= idleMs;
    },
  };
}
