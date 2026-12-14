// The hub: one local process per state dir. It serves the dashboard (src/ui/) to the app window and publishes where it
// listens in <stateDir>/ui.json. This step has the skeleton only: static files, /status, the start lock and the idle exit.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { stateDir, trustedDir, readPrivateJson, writePrivateJson } from './state-files.mjs';
import { acquireHubLock, HubBusyError } from './hub-lock.mjs';
import { idleClock } from './single-instance.mjs';

export const HUB_PORT = 3223;
export const HUB_PROTO = 1;
const APP = 'e2ebot-hub';
const VERSION = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;

export { HubBusyError };

// A fixed map: a request path never reaches the file system.
const UI = new URL('./ui/', import.meta.url);
const FILES = {
  '/': ['index.html', 'text/html'], '/index.html': ['index.html', 'text/html'],
  '/dashboard.js': ['dashboard.js', 'text/javascript'], '/dashboard.css': ['dashboard.css', 'text/css'],
};
const HEX32 = /^[0-9a-f]{32}$/, KEY = /^[A-Za-z0-9_-]{43}$/;
const int = (n, lo, hi) => Number.isInteger(n) && n >= lo && n <= hi;

/** The hub's ui.json, or null when the dir is not trusted or the file is missing, unsafe or malformed. */
export function readHubInfo(dir) {
  let real; try { real = trustedDir(dir, { create: false }); } catch { return null; }
  const r = readPrivateJson(path.join(real, 'ui.json'), 4096, { private: true });
  if (!r || typeof r !== 'object') return null;
  const ok = r.app === APP && int(r.pid, 1, Infinity) && int(r.port, 1024, 65535) && typeof r.key === 'string' && KEY.test(r.key)
    && typeof r.version === 'string' && r.version.length <= 32 && int(r.proto, 1, Infinity) && typeof r.generation === 'string' && HEX32.test(r.generation);
  return ok ? r : null;
}

const securityHeaders = port => ({
  'Content-Security-Policy': `default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' blob: data:; connect-src 'self' ws://127.0.0.1:${port}; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`,
  'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer', 'Cache-Control': 'no-store',
  'Cross-Origin-Resource-Policy': 'same-origin', 'Cross-Origin-Opener-Policy': 'same-origin',
});
// A rejection written straight to a socket (CONNECT, parse errors), where Node's own reply has no security headers.
const rawReject = (sock, code, headers) => {
  if (!sock.writable) return sock.destroy();
  const h = { ...headers, 'Content-Length': 0, Connection: 'close' };
  sock.end(`HTTP/1.1 ${code} ${http.STATUS_CODES[code]}\r\n${Object.entries(h).map(([k, v]) => `${k}: ${v}\r\n`).join('')}\r\n`, () => sock.destroy());
};
// Scans the raw header list (req.headers merges duplicates and Node truncates it): the rejecting status or 0.
function rawCheck(req, port) {
  const raw = req.rawHeaders, count = name => { let n = 0; for (let i = 0; i < raw.length; i += 2) if (raw[i].toLowerCase() === name) n++; return n; };
  if (raw.length >= 100) return 431;
  if (count('host') !== 1 || req.headers.host !== `127.0.0.1:${port}`) return 421;
  const fetchSite = req.headers['sec-fetch-site'];
  if (count('origin') > 1 || count('sec-fetch-site') > 1) return 403;
  if ((req.headers.origin !== undefined && req.headers.origin !== `http://127.0.0.1:${port}`) || (fetchSite !== undefined && fetchSite !== 'same-origin' && fetchSite !== 'none')) return 403;
  return 0;
}

export async function startHub({ dir = stateDir(), port = HUB_PORT, idleMs = 600000, checkMs = 1000 } = {}) {
  if (!Number.isInteger(port) || (port !== 0 && (port < 1024 || port > 65535))) throw new TypeError('e2ebot: hub port must be 0 or 1024-65535');
  const real = trustedDir(dir, { create: true });
  const generation = crypto.randomBytes(16).toString('hex');
  const info = path.join(real, 'ui.json');
  // Held until close(): only the holder writes or removes ui.json, so one found now is stale and is overwritten.
  const lock = await acquireHubLock(real);
  let server, bound;
  try {
    const reply = (res, code, type, body, extra) => res.writeHead(code, { ...securityHeaders(bound), ...extra, ...(type && { 'Content-Type': type + (type.startsWith('text/') ? '; charset=utf-8' : '') }) }).end(body);
    const handler = (req, res) => {
      const bad = rawCheck(req, bound);
      if (bad) return reply(res, bad);
      if (req.method !== 'GET' && req.method !== 'HEAD') return reply(res, 405);
      const p = (req.url ?? '').split('?')[0];
      if (p === '/status') return reply(res, 200, 'application/json', JSON.stringify({ app: APP, version: VERSION, proto: HUB_PROTO, generation })); // no idle touch
      const f = Object.hasOwn(FILES, p) ? FILES[p] : null;
      if (!f) return reply(res, 404);
      let body; try { body = fs.readFileSync(new URL(f[0], UI)); } catch { return reply(res, 404); }
      reply(res, 200, f[1], req.method === 'HEAD' ? undefined : body);
    };
    // requireHostHeader off: a request without Host reaches rawCheck (421) instead of Node's headerless 400.
    server = http.createServer({ headersTimeout: 5000, requestTimeout: 10000, keepAliveTimeout: 5000, connectionsCheckingInterval: 1000, requireHostHeader: false }, handler);
    server.maxHeadersCount = 50; // only a property works; rawCheck rejects a list that hit the cap
    // Expect: 100-continue and other expectations: never answer 100, always reject.
    const expect = (req, res) => reply(res, rawCheck(req, bound) || 417, undefined, undefined, { Connection: 'close' });
    server.on('checkContinue', expect);
    server.on('checkExpectation', expect);
    server.on('connect', (req, sock) => rawReject(sock, 405, securityHeaders(bound)));
    server.on('clientError', (err, sock) => rawReject(sock, err.code === 'ERR_HTTP_REQUEST_TIMEOUT' ? 408 : err.code === 'HPE_HEADER_OVERFLOW' ? 431 : 400, securityHeaders(bound)));
    const listen = p => new Promise((res, rej) => { const onErr = e => rej(e); server.once('error', onErr); server.listen(p, '127.0.0.1', () => { server.off('error', onErr); res(); }); });
    try { await listen(port); } catch (e) { if (e.code !== 'EADDRINUSE') throw e; await listen(0); }
    bound = server.address().port;
    writePrivateJson(info, { app: APP, pid: process.pid, port: bound, key: crypto.randomBytes(32).toString('base64url'), version: VERSION, proto: HUB_PROTO, generation });
  } catch (e) { server?.close(); server?.closeAllConnections?.(); await lock.release(); throw e; }

  const idle = idleClock(idleMs);
  const isActive = () => false; // B2: true while a run or a viewer is connected
  let done, timer;
  const closed = new Promise(r => { done = r; });
  let closing = null;
  const close = () => closing ??= (async () => {
    clearInterval(timer);
    await new Promise(r => { if (!server.listening) return r(); server.close(() => r()); server.closeAllConnections(); });
    if (readHubInfo(real)?.generation === generation) try { fs.unlinkSync(info); } catch {}
    await lock.release(); // last: a new hub can only start after ui.json is gone
    done();
  })();
  timer = setInterval(() => { if (idle.expired(isActive())) close(); }, checkMs);
  timer.unref();
  return { port: bound, generation, close, closed };
}
