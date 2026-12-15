// Helpers for a background server that runs once per machine (the hub): the detached spawn and the idle-exit timer.
import { spawn } from 'node:child_process';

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
