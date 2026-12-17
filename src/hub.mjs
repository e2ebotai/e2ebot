// The hub: one local process per state dir. It serves the dashboard (src/ui/) to the app window and publishes where it
// listens in <stateDir>/ui.json. It serves static files and /status, takes /run, /ctl and /ui WebSockets (hub-ws.mjs,
// hub-auth.mjs), holds the start lock and exits when idle.
// B2b: relay of run data. Viewer identity = the authenticated UI socket; run identity = (generation, conn); a revoked
// session takes effect in dispatch before its close frame goes out; the run keeps a client-side watchdog.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { stateDir, trustedDir, readPrivateJson, writePrivateJson } from './state-files.mjs';
import { acquireHubLock, HubBusyError } from './hub-lock.mjs';
import { idleClock } from './single-instance.mjs';
import { createAppWindow } from './app-window.mjs';
import { APP, HUB_PROTO, readHubInfo } from './hub-auth.mjs';
import { createSockets, MAX_CONNECTIONS } from './hub-ws.mjs';
import { RELAY_OPTS, checkRelayLimits } from './hub-relay.mjs';

export const HUB_PORT = 3223;
const VERSION = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;

export { HubBusyError, HUB_PROTO, readHubInfo };

// A fixed map: a request path never reaches the file system.
const UI = new URL('./ui/', import.meta.url);
const FILES = {
  '/': ['index.html', 'text/html'], '/index.html': ['index.html', 'text/html'],
  '/dashboard.js': ['dashboard.js', 'text/javascript'], '/dashboard.css': ['dashboard.css', 'text/css'],
};
// The hub marks the page it serves: dashboard.js then runs in hub mode. The file on disk has no marker (the Pages site never does).
const MODE_ANCHOR = '<meta charset="utf-8">', MODE_MARKER = '<meta name="e2ebot-mode" content="hub">';
const HEX32 = /^[0-9a-f]{32}$/;

const STOPPED_KEEP = 16, STOPPED_MAX = 4096;
let warnedStopped = false;
/**
 * The generations that stopped on purpose: `stopped.json` is { list: [{ generation, ts }] }, the last 16. A run that was
 * connected to generation G and lost the socket stays log-only when G is listed. An unreadable, malformed or over-cap
 * file gives an empty set and one warning (an explicit start must still work).
 */
// One validator for read and append: a marker that fails it is ignored by the reader and replaced by the next stop.
function validStopped(r) {
  return !!r && typeof r === 'object' && Object.keys(r).length === 1 && Array.isArray(r.list) && r.list.length <= STOPPED_KEEP
    && r.list.every(e => e && typeof e === 'object' && Object.keys(e).length === 2 && typeof e.generation === 'string' && HEX32.test(e.generation) && Number.isInteger(e.ts));
}
/** The stopped generations, or null when stopped.json exists but cannot be trusted (callers that must fail closed). */
export function readStoppedStrict(dir) {
  let real; try { real = trustedDir(dir, { create: false }); } catch { return null; }
  const file = path.join(real, 'stopped.json');
  const r = readPrivateJson(file, STOPPED_MAX, { private: true });
  if (validStopped(r)) return new Set(r.list.map(e => e.generation));
  try { fs.lstatSync(file); } catch (e) { return e?.code === 'ENOENT' ? new Set() : null; }
  return null; // it exists but cannot be trusted (or read)
}
export function readStopped(dir) {
  const none = new Set();
  let real; try { real = trustedDir(dir, { create: false }); } catch { return none; }
  const file = path.join(real, 'stopped.json');
  const r = readPrivateJson(file, STOPPED_MAX, { private: true });
  if (validStopped(r)) return new Set(r.list.map(e => e.generation));
  if (!warnedStopped && fs.existsSync(file)) { warnedStopped = true; console.error('[e2ebot] stopped.json is unreadable: ignored'); }
  return none;
}
// Appended under the hub lock; keeps the last 16 entries. A file that cannot be read starts a new list.
function appendStopped(dir, generation, write) {
  let list = [];
  const r = readPrivateJson(path.join(dir, 'stopped.json'), STOPPED_MAX, { private: true });
  if (validStopped(r)) list = r.list; // an invalid list starts fresh
  list.push({ generation, ts: Date.now() });
  write(path.join(dir, 'stopped.json'), { list: list.slice(-STOPPED_KEEP) });
}

/** Thrown by startHub when `replaces` names a generation that was stopped on purpose (exit code 76 of `__hub-serve`). */
export class HubRefusedError extends Error { constructor() { super('e2ebot: the hub this start would replace was stopped on purpose'); this.name = 'HubRefusedError'; } }

const securityHeaders = port => ({
  'Content-Security-Policy': `default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' blob: data:; connect-src 'self' ws://127.0.0.1:${port}; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`,
  'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer', 'Cache-Control': 'no-store',
  'Cross-Origin-Resource-Policy': 'same-origin', 'Cross-Origin-Opener-Policy': 'same-origin',
});
// A rejection written straight to a socket (CONNECT, parse errors), where Node's own reply has no security headers.
// Only destroys when a response already started on the socket or it is not writable.
const rawReject = (sock, code, headers, test) => {
  if (test?.holdReject?.(sock, code)) return; // test hook: withhold the reply, so the write stays pending
  if (sock._httpMessage?.headersSent || !sock.writable) return sock.destroy();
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

const posInt = (name, v) => { if (v !== undefined && !(Number.isInteger(v) && v > 0)) throw new TypeError(`e2ebot: hub option ${name} must be a positive integer`); return v; };

/** Timing options (ms, positive integers): pingMs, authMs, ticketMs, ctlMs, closeGraceMs, idleMs, checkMs; relay options (positive integers, see RELAY_OPTS in hub-relay.mjs). Anything else is ignored. `_writeMarker`, `_genKey`, `_afterLock`, `_afterSockets`, `_inCleanup`, `_test` and `_window` (`{ headless, openUrl, launch, platform }` of the app window) are test hooks. */
export async function startHub({ dir = stateDir(), port = HUB_PORT, replaces, pingMs, authMs, ticketMs, ctlMs, closeGraceMs, idleMs = 600000, checkMs = 1000, _writeMarker, _genKey, _afterLock, _afterSockets, _inCleanup, _test, _window, ...rest } = {}) {
  if (!Number.isInteger(port) || (port !== 0 && (port < 1024 || port > 65535))) throw new TypeError('e2ebot: hub port must be 0 or 1024-65535');
  const timing = Object.fromEntries(Object.entries({ pingMs, authMs, ticketMs, ctlMs, closeGraceMs }).map(([k, v]) => [k, posInt(k, v)]).filter(([, v]) => v !== undefined));
  const relay = Object.fromEntries(Object.keys(RELAY_OPTS).filter(k => rest[k] !== undefined).map(k => [k, posInt(k, rest[k])]));
  checkRelayLimits(relay); // before the lock
  if (_test) relay._test = _test;
  const stats = {};
  posInt('idleMs', idleMs); posInt('checkMs', checkMs);
  const real = trustedDir(dir, { create: true });
  _genKey?.(); const generation = crypto.randomBytes(16).toString('hex'), key = crypto.randomBytes(32); // before the lock: nothing can throw between taking it and the try
  const info = path.join(real, 'ui.json');
  // Held until close(): only the holder writes or removes ui.json, so one found now is stale and is overwritten.
  const lock = await acquireHubLock(real);
  let server, bound, close, sockets, idle, window;
  const conns = new Set(); // every accepted TCP socket, upgraded or rejected ones included
  try {
    _afterLock?.();
    if (replaces !== undefined && readStopped(real).has(replaces)) throw new HubRefusedError(); // checked under the lock
    sockets = createSockets({
      key, generation, port: () => bound, test: _test, idle: (idle = idleClock(idleMs)), ...timing, relay, stats,
      rawCheck: req => rawCheck(req, bound), reject: (sock, code) => rawReject(sock, code, securityHeaders(bound), _test),
      onStop: () => appendStopped(real, generation, _writeMarker ?? writePrivateJson), stop: () => close('stop'), fatal: () => close('close'), show: focus => window.show(focus),
    });
    _afterSockets?.();
    const reply = (res, code, type, body, extra) => res.writeHead(code, { ...securityHeaders(bound), ...extra, ...(type && { 'Content-Type': type + (type.startsWith('text/') ? '; charset=utf-8' : '') }) }).end(body);
    const handler = (req, res) => {
      const bad = rawCheck(req, bound);
      if (bad) return reply(res, bad);
      if (req.headers.expect !== undefined) return reply(res, 417, undefined, undefined, { Connection: 'close' }); // HTTP/1.0 never reaches checkContinue
      if (req.method !== 'GET' && req.method !== 'HEAD') return reply(res, 405);
      const p = (req.url ?? '').split('?')[0];
      if (p === '/status') return reply(res, 200, 'application/json', JSON.stringify({ app: APP, version: VERSION, proto: HUB_PROTO, generation })); // no idle touch
      const f = Object.hasOwn(FILES, p) ? FILES[p] : null;
      if (!f) return reply(res, 404);
      let body; try { body = fs.readFileSync(new URL(f[0], UI)); } catch { return reply(res, 404); }
      if (f[0] === 'index.html') { // an exact replace: any other count of the anchor is a broken file
        const text = body.toString('utf8');
        if (text.split(MODE_ANCHOR).length !== 2) return reply(res, 500);
        body = Buffer.from(text.replace(MODE_ANCHOR, () => MODE_ANCHOR + MODE_MARKER));
      }
      reply(res, 200, f[1], req.method === 'HEAD' ? undefined : body);
    };
    // requireHostHeader off: a request without Host reaches rawCheck (421) instead of Node's headerless 400.
    server = http.createServer({ headersTimeout: 5000, requestTimeout: 10000, keepAliveTimeout: 5000, connectionsCheckingInterval: 1000, requireHostHeader: false }, handler);
    server.maxConnections = MAX_CONNECTIONS;
    server.on('connection', sock => { conns.add(sock); sock.on('close', () => conns.delete(sock)); });
    server.on('upgrade', sockets.upgrade);
    server.maxHeadersCount = 50; // only a property works; rawCheck rejects a list that hit the cap
    // Expect: 100-continue and other expectations: never answer 100, always reject.
    const expect = (req, res) => reply(res, rawCheck(req, bound) || 417, undefined, undefined, { Connection: 'close' });
    server.on('checkContinue', expect);
    server.on('checkExpectation', expect);
    server.on('connect', (req, sock) => { sock.on('error', () => {}); _test?.connect?.(); rawReject(sock, 405, securityHeaders(bound), _test); });
    // Parse errors map to 400, a request timeout to 408 and a header overflow to 431.
    server.on('clientError', (err, sock) => { sock.on('error', () => {}); rawReject(sock, err.code === 'ERR_HTTP_REQUEST_TIMEOUT' ? 408 : err.code === 'HPE_HEADER_OVERFLOW' ? 431 : 400, securityHeaders(bound), _test); });
    const listen = p => new Promise((res, rej) => { const onErr = e => rej(e); server.once('error', onErr); server.listen(p, '127.0.0.1', () => { server.off('error', onErr); res(); }); });
    try { await listen(port); } catch (e) { if (e.code !== 'EADDRINUSE') throw e; await listen(0); }
    bound = server.address().port;
    // Closing the window stops a hub that serves no run; with runs it stays, so their stream goes on.
    window = createAppWindow({ dir: real, origin: 'http://127.0.0.1:' + bound, mintTicket: sockets.mintTicket, onClosed: () => { if (!sockets.hasRuns()) close('close'); }, ..._window });
    writePrivateJson(info, { app: APP, pid: process.pid, port: bound, key: key.toString('base64url'), version: VERSION, proto: HUB_PROTO, generation });
  } catch (e) {
    // The lock is released even when another cleanup step throws.
    try { await sockets?.shutdown('close'); _inCleanup?.(); for (const c of conns) c.destroy(); server?.close(); server?.closeAllConnections?.(); }
    finally { await lock.release(); }
    throw e;
  }

  let done, timer, closing = null;
  const closed = new Promise(r => { done = r; });
  // Order: refuse upgrades and say goodbye, close the window, terminate what is left after the grace, close HTTP, then
  // ui.json, then the lock. The runs hear the goodbye before the window goes, so they never see it as a closed window.
  close = (reason = 'close') => closing ??= (async () => {
    clearInterval(timer);
    await sockets.shutdown(reason);
    let deadline; // cleared once the race settles, so no timer outlives close()
    try { await Promise.race([window.close(), new Promise(r => { deadline = setTimeout(r, 5000); deadline.unref(); })]); } finally { clearTimeout(deadline); }
    for (const c of conns) c.destroy(); // survivors after the grace (a rejected upgrade whose peer does not read, ...)
    await new Promise(r => { if (!server.listening) return r(); server.close(() => r()); server.closeAllConnections(); });
    if (readHubInfo(real)?.generation === generation) try { fs.unlinkSync(info); } catch {}
    await lock.release(); // last: a new hub can only start after ui.json is gone
    done();
  })();
  timer = setInterval(() => { if (idle.expired(sockets.isActive())) close(); }, checkMs);
  timer.unref();
  return { port: bound, generation, close, closed, stats, window };
}
