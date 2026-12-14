// The hub: one local process per state dir. It serves the dashboard (src/ui/) to the app window and publishes where it
// listens in <stateDir>/ui.json. This step has the skeleton only: static files, /status, the start lock and the idle exit.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { stateDir, alive, ensurePrivateDir, readPrivateJson, writePrivateJson } from './state-files.mjs';
import { probeStatus, idleClock } from './single-instance.mjs';

const HUB_PORT = 3223;
const HUB_PROTO = 1;
const APP = 'e2ebot-hub';
const LOCK_STALE_MS = 15000;
const VERSION = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;

export class HubBusyError extends Error {
  constructor(msg = 'e2ebot: a hub already runs for this state dir') { super(msg); this.name = 'HubBusyError'; }
}

// A fixed map: a request path never reaches the file system.
const UI = new URL('./ui/', import.meta.url);
const FILES = {
  '/': ['index.html', 'text/html'], '/index.html': ['index.html', 'text/html'],
  '/dashboard.js': ['dashboard.js', 'text/javascript'], '/dashboard.css': ['dashboard.css', 'text/css'],
};
const HEX32 = /^[0-9a-f]{32}$/, KEY = /^[A-Za-z0-9_-]{43}$/;
const int = (n, lo, hi) => Number.isInteger(n) && n >= lo && n <= hi;

/** The hub's ui.json, or null when it is missing, unsafe or malformed. */
export function readHubInfo(dir) {
  const r = readPrivateJson(path.join(dir, 'ui.json'), 4096);
  if (!r || typeof r !== 'object') return null;
  const ok = r.app === APP && int(r.pid, 1, Infinity) && int(r.port, 1024, 65535) && typeof r.key === 'string' && KEY.test(r.key)
    && typeof r.version === 'string' && r.version.length <= 32 && int(r.proto, 1, Infinity) && typeof r.generation === 'string' && HEX32.test(r.generation);
  return ok ? r : null;
}

// Takes <dir>/hub.lock (exclusive create). A lock of a dead process, an old one or an unreadable one is replaced once.
function takeLock(dir, generation) {
  const file = path.join(dir, 'hub.lock'), c = fs.constants;
  for (let attempt = 0; ; attempt++) {
    try {
      const fd = fs.openSync(file, c.O_CREAT | c.O_EXCL | c.O_WRONLY | (c.O_NOFOLLOW ?? 0), 0o600);
      try { fs.writeSync(fd, JSON.stringify({ pid: process.pid, generation, ts: Date.now() })); } finally { fs.closeSync(fd); }
      return () => { const l = readPrivateJson(file, 4096); if (l?.generation === generation) try { fs.unlinkSync(file); } catch {} };
    } catch (e) {
      if (e.code !== 'EEXIST' || attempt) { if (e.code === 'EEXIST') throw new HubBusyError(); throw e; }
      const l = readPrivateJson(file, 4096);
      if (l && int(l.pid, 1, Infinity) && alive(l.pid) && typeof l.ts === 'number' && Date.now() - l.ts <= LOCK_STALE_MS) throw new HubBusyError();
      try { fs.unlinkSync(file); } catch {}
    }
  }
}

export async function startHub({ dir = stateDir(), port = HUB_PORT, idleMs = 600000, checkMs = 1000 } = {}) {
  ensurePrivateDir(dir);
  if (!Number.isInteger(port) || (port !== 0 && (port < 1024 || port > 65535))) throw new TypeError('e2ebot: hub port must be 0 or 1024-65535');
  const generation = crypto.randomBytes(16).toString('hex');
  const release = takeLock(dir, generation);
  let server, bound;
  try {
    const old = readHubInfo(dir);
    if (old && alive(old.pid)) {
      const st = await probeStatus(old.port, APP); // a stale ui.json is overwritten below
      if (st.kind === 'index' && st.generation === old.generation) throw new HubBusyError();
    }
    const headers = () => ({
      'Content-Security-Policy': `default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' blob: data:; connect-src 'self' ws://127.0.0.1:${bound}; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`,
      'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer', 'Cache-Control': 'no-store',
      'Cross-Origin-Resource-Policy': 'same-origin', 'Cross-Origin-Opener-Policy': 'same-origin',
    });
    const reply = (res, code, type, body) => res.writeHead(code, { ...headers(), ...(type && { 'Content-Type': type + (type.startsWith('text/') ? '; charset=utf-8' : '') }) }).end(body);
    const handler = (req, res) => {
      const origin = `http://127.0.0.1:${bound}`, fetchSite = req.headers['sec-fetch-site'];
      if (req.headers.host !== `127.0.0.1:${bound}`) return reply(res, 421);
      if ((req.headers.origin !== undefined && req.headers.origin !== origin) || (fetchSite !== undefined && fetchSite !== 'same-origin' && fetchSite !== 'none')) return reply(res, 403);
      if (req.method !== 'GET' && req.method !== 'HEAD') return reply(res, 405);
      const p = (req.url ?? '').split('?')[0];
      if (p === '/status') return reply(res, 200, 'application/json', JSON.stringify({ app: APP, version: VERSION, proto: HUB_PROTO, generation })); // no idle touch
      const f = Object.hasOwn(FILES, p) ? FILES[p] : null;
      if (!f) return reply(res, 404);
      let body; try { body = fs.readFileSync(new URL(f[0], UI)); } catch { return reply(res, 404); }
      reply(res, 200, f[1], req.method === 'HEAD' ? undefined : body);
    };
    server = http.createServer({ headersTimeout: 5000, requestTimeout: 10000, keepAliveTimeout: 5000, maxHeadersCount: 50 }, handler);
    const listen = p => new Promise((res, rej) => { const onErr = e => rej(e); server.once('error', onErr); server.listen(p, '127.0.0.1', () => { server.off('error', onErr); res(); }); });
    try { await listen(port); } catch (e) { if (e.code !== 'EADDRINUSE') throw e; await listen(0); }
    bound = server.address().port;
    writePrivateJson(path.join(dir, 'ui.json'), { app: APP, pid: process.pid, port: bound, key: crypto.randomBytes(32).toString('base64url'), version: VERSION, proto: HUB_PROTO, generation });
  } catch (e) { server?.close(); server?.closeAllConnections?.(); release(); throw e; }
  release();

  const idle = idleClock(idleMs);
  const isActive = () => false; // B2: true while a run or a viewer is connected
  let done, timer;
  const closed = new Promise(r => { done = r; });
  let closing = null;
  const close = () => closing ??= (async () => {
    clearInterval(timer);
    await new Promise(r => { if (!server.listening) return r(); server.close(() => r()); server.closeAllConnections(); });
    const info = readHubInfo(dir);
    if (info?.generation === generation) try { fs.unlinkSync(path.join(dir, 'ui.json')); } catch {}
    done();
  })();
  timer = setInterval(() => { if (idle.expired(isActive())) close(); }, checkMs);
  timer.unref();
  return { port: bound, generation, close, closed };
}
