// Local live server: the dashboard (https://e2e.bot by default) connects to ws://127.0.0.1:<port>/live and receives
// tab metadata/events as JSON text messages and JPEG frames as binary messages ([1][u16 tabId length][tabId][jpeg]).
// Only browser pages served from an allowed origin may connect (Origin + Host checks defeat cross-site pages and
// DNS rebinding). Any local process can still connect: do not stream what other local users must not see.
import http from 'node:http';
import fs from 'node:fs';
import { WebSocketServer } from 'ws';

export const DEFAULT_PORT = 8787;
export const DEFAULT_ORIGIN = 'https://e2e.bot';
const HIGH = 256 * 1024; // per-socket backlog above which frames are coalesced (latest frame per tab wins)
const MAX_EVENTS = 300;

export function parseOrigins(v) {
  const list = (Array.isArray(v) ? v : String(v || '').split(',')).map(s => String(s).trim()).filter(Boolean);
  const out = list.map(s => {
    let u; try { u = new URL(s); } catch { throw new Error(`e2e.bot: invalid origin "${s}"`); }
    if (u.protocol !== 'https:' && u.protocol !== 'http:') throw new Error(`e2e.bot: origin must be http(s): "${s}"`);
    return u.origin; // drops any path or trailing slash
  });
  if (!out.length) throw new Error('e2e.bot: no allowed origin');
  return out;
}

export function parsePort(v, fallback = DEFAULT_PORT) {
  if (v === undefined || v === null || v === '') return fallback;
  const n = Number(v);
  if (!Number.isInteger(n) || n < 0 || n > 65535) throw new Error(`e2e.bot: invalid port "${v}"`);
  return n;
}

/**
 * @param {{ port?: number, origins?: string|string[], logFile?: string, runId?: string }} [opts]
 */
export function createLive({ port, origins, logFile, runId = 'run-' + Date.now().toString(36) } = {}) {
  port = parsePort(port);
  const allowed = parseOrigins(origins ?? process.env.E2E_BOT_ORIGINS ?? DEFAULT_ORIGIN);
  const allowedSet = new Set(allowed);
  let boundPort = null, closed = false, nextTab = 1, logStream = null, logBroken = false;
  const tabs = new Map(); const gone = new Set(); const events = []; const clients = new Set(); const waiters = new Set();
  const stats = { framesSent: 0, framesSkipped: 0, rejected: 0, accepted: 0 };
  const server = http.createServer((q, r) => r.writeHead(404).end('e2e.bot live server: connect a dashboard to /live'));
  const wss = new WebSocketServer({
    server, path: '/live', maxPayload: 1024, // send-only: viewers never need to send data
    verifyClient: ({ req, origin }, cb) => {
      const ok = boundPort !== null && origin && allowedSet.has(origin) && req.headers.host === `127.0.0.1:${boundPort}`;
      if (!ok) { stats.rejected++; return cb(false, 403, 'Forbidden'); }
      stats.accepted++; cb(true);
    },
  });
  wss.on('error', () => {}); // http server errors (EADDRINUSE...) are re-emitted here; listen() reports them

  const log = t => {
    if (!logFile || logBroken) return;
    if (!logStream) {
      logStream = fs.createWriteStream(logFile, { flags: 'a', mode: 0o600 });
      logStream.on('error', e => { logBroken = true; console.error('[e2e.bot] log file disabled: ' + e.message); });
    }
    logStream.write(t + '\n');
  };
  const header = tabId => { const id = Buffer.from(tabId); const h = Buffer.alloc(3 + id.length); h[0] = 1; h.writeUInt16BE(id.length, 1); id.copy(h, 3); return h; };
  const bcast = o => { const t = JSON.stringify(o); log(t); for (const c of clients) if (c.readyState === 1) c.send(t); };
  const tabInfo = t => ({ tabId: t.tabId, url: t.url, title: t.title, status: t.status });
  const tab = id => { let t = tabs.get(id); if (!t) tabs.set(id, t = { tabId: id, url: '', title: '', status: 'open', frame: null }); return t; };
  const isBlocked = id => tabs.get(id)?.status === 'blocked';
  function flush(ws) {
    for (const [id, buf] of ws.pending) {
      if (ws.bufferedAmount > HIGH) return;
      ws.pending.delete(id);
      if (gone.has(id) || isBlocked(id)) continue; // blocked or closed after the frame was queued
      ws.send(Buffer.concat([header(id), buf])); stats.framesSent++;
    }
  }
  wss.on('connection', ws => {
    ws.pending = new Map(); ws.alive = true; clients.add(ws);
    ws.on('pong', () => { ws.alive = true; });
    ws.on('close', () => { clients.delete(ws); clearInterval(ws.drain); });
    ws.on('error', () => {});
    ws.on('message', () => {}); // ignored
    ws.drain = setInterval(() => flush(ws), 100);
    const snap = { type: 'snapshot', runId, tabs: [...tabs.values()].map(tabInfo), events: events.filter(e => tabs.has(e.tabId)).slice(-MAX_EVENTS) };
    const t = JSON.stringify(snap); log(t); ws.send(t);
    for (const t of tabs.values()) if (t.frame && t.status !== 'blocked') ws.pending.set(t.tabId, t.frame);
    flush(ws);
    for (const w of waiters) w();
  });
  const hb = setInterval(() => { for (const c of clients) { if (!c.alive) { c.terminate(); continue; } c.alive = false; c.ping(); } }, 10000);
  hb.unref();
  const viewers = () => { let n = 0; for (const c of clients) if (c.readyState === 1) n++; return n; };

  return {
    runId, stats, wss, server, origins: allowed,
    get port() { return boundPort ?? port; },
    /** Dashboard URL for this server; adds ?port= when the port is not the default one. */
    get dashboardUrl() { const p = boundPort ?? port; return allowed[0] + '/' + (p === DEFAULT_PORT ? '' : '?port=' + p); },
    viewers,
    /** Resolves true once an accepted dashboard socket is open, false after `ms` or on close. */
    waitViewer(ms) {
      return new Promise(r => {
        if (viewers()) return r(true);
        const done = v => { clearTimeout(t); waiters.delete(on); r(v); };
        const on = () => done(true); const t = setTimeout(() => done(false), ms); t.unref?.();
        on.cancel = () => done(false); waiters.add(on);
      });
    },
    /** Binds 127.0.0.1:<port> (0 = any free port). Rejects on EADDRINUSE and friends. Resolves the bound port. */
    listen() {
      return new Promise((res, rej) => {
        const onErr = e => { server.off('listening', onOk); rej(e.code === 'EADDRINUSE' ? Object.assign(new Error(`e2e.bot: port ${port} is in use (another e2e.bot run?)`), { code: e.code }) : e); };
        const onOk = () => { server.off('error', onErr); boundPort = server.address().port; res(boundPort); };
        server.once('error', onErr).once('listening', onOk).listen(port, '127.0.0.1');
      });
    },
    /** New tab id, unique for the life of this server (never reused, so late messages cannot hit a newer tab). */
    newTabId: () => 'tab' + nextTab++,
    update(tabId, patch) { if (closed || gone.has(tabId)) return; const t = tab(tabId); Object.assign(t, patch); bcast({ type: 'tab', tab: tabInfo(t) }); },
    event(tabId, ev) {
      if (closed || gone.has(tabId) || isBlocked(tabId)) return;
      tab(tabId); const e = { tabId, ev }; events.push(e); if (events.length > MAX_EVENTS) events.shift(); bcast({ type: 'event', ...e });
    },
    block(tabId, on) {
      if (closed || gone.has(tabId)) return;
      const t = tab(tabId); if ((t.status === 'blocked') === !!on) return;
      t.status = on ? 'blocked' : 'open';
      if (on) { t.frame = null; for (const c of clients) c.pending.delete(tabId); }
      bcast(on ? { type: 'blocked', tabId } : { type: 'tab', tab: tabInfo(t) });
    },
    isBlocked,
    frame(tabId, buf) {
      if (closed || gone.has(tabId)) return;
      const t = tab(tabId); if (t.status === 'blocked') return; t.frame = buf;
      for (const c of clients) {
        if (c.readyState !== 1) continue;
        if (c.bufferedAmount > HIGH) { c.pending.set(tabId, buf); stats.framesSkipped++; continue; }
        c.pending.delete(tabId); c.send(Buffer.concat([header(tabId), buf])); stats.framesSent++;
      }
    },
    closeTab(tabId) {
      if (closed || gone.has(tabId)) return;
      gone.add(tabId); tabs.delete(tabId); for (const c of clients) c.pending.delete(tabId);
      bcast({ type: 'closed', tabId });
    },
    /** Closes every viewer socket first (the dashboard goes back to its empty state), then the server. */
    async close() {
      if (closed) return; closed = true;
      clearInterval(hb); for (const w of waiters) w.cancel();
      for (const c of clients) { clearInterval(c.drain); try { c.close(1001, 'run ended'); } catch {} }
      const kill = setTimeout(() => { for (const c of clients) c.terminate(); }, 500); kill.unref();
      await new Promise(r => wss.close(() => r()));
      await new Promise(r => { if (!server.listening) return r(); server.close(() => r()); server.closeAllConnections?.(); });
      clearTimeout(kill);
      if (logStream) await new Promise(r => logStream.end(r));
    },
  };
}
