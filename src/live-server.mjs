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
const MAX_TEXT_BACKLOG = 4 * 1024 * 1024; // a viewer this far behind is dropped (it reconnects and gets a snapshot)
const MAX_LOG_BACKLOG = 4 * 1024 * 1024; // JSONL lines are dropped (and counted) while the disk is this far behind
const MAX_EVENTS = 300;
const MAX_EVENT_BYTES = 4096;
const MAX_FIELD = 2048;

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
  if (v === undefined || v === null) return fallback;
  const s = String(v).trim();
  if (!/^\d{1,5}$/.test(s) || +s > 65535) throw new Error(`e2e.bot: invalid port "${v}"`);
  return +s;
}

/**
 * @param {{ port?: number, origins?: string|string[], dashboardUrl?: string, logFile?: string, runId?: string }} [opts]
 */
export function createLive({ port, origins, dashboardUrl, logFile, runId = 'run-' + Date.now().toString(36) } = {}) {
  port = parsePort(port);
  const allowed = parseOrigins(origins ?? (process.env.E2E_BOT_ORIGINS || DEFAULT_ORIGIN));
  const allowedSet = new Set(allowed);
  const dash = new URL(dashboardUrl || allowed[0] + '/');
  if (!allowedSet.has(dash.origin)) throw new Error(`e2e.bot: dashboardUrl ${dash.href} is not on an allowed origin`);
  let boundPort = null, closed = false, closing = null, nextTab = 1, logStream = null, logBroken = false, logDropped = 0;
  const tabs = new Map(); const gone = new Set(); const events = []; const clients = new Set(); const waiters = new Set();
  const stats = { framesSent: 0, framesSkipped: 0, rejected: 0, accepted: 0, viewersDropped: 0, logLinesDropped: 0 };
  const server = http.createServer((q, r) => r.writeHead(404).end('e2e.bot live server: connect a dashboard to /live'));
  const wss = new WebSocketServer({
    server, path: '/live', maxPayload: 1024, // send-only: viewers never need to send data
    verifyClient: ({ req, origin }, cb) => {
      const ok = !closed && boundPort !== null && origin && allowedSet.has(origin) && req.headers.host === `127.0.0.1:${boundPort}`;
      if (!ok) { stats.rejected++; return cb(false, 403, 'Forbidden'); }
      stats.accepted++; cb(true);
    },
  });
  wss.on('error', () => {}); // http server errors (EADDRINUSE...) are re-emitted here; listen() reports them

  // JSONL log: tab, event, blocked and closed messages (not snapshots, not frames), one JSON object per line.
  const disableLog = msg => { logBroken = true; console.error('[e2e.bot] log file disabled: ' + msg); try { logStream?.destroy(); } catch {} logStream = null; };
  const log = t => {
    if (!logFile || logBroken) return;
    if (!logStream) {
      try {
        // Non-blocking open (a FIFO with no reader must not stall the run), regular files only, and private or not at
        // all: a file that cannot be made 0600 (owned by someone else...) is not written.
        const C = fs.constants;
        // Where O_NOFOLLOW does not exist (Windows), refuse a symlink up front.
        if (!C.O_NOFOLLOW) { try { if (fs.lstatSync(logFile).isSymbolicLink()) throw new Error('is a symlink'); } catch (e) { if (e.code !== 'ENOENT') throw e; } }
        const fd = fs.openSync(logFile, C.O_WRONLY | C.O_APPEND | C.O_CREAT | (C.O_NONBLOCK ?? 0) | (C.O_NOFOLLOW ?? 0), 0o600);
        try {
          if (!fs.fstatSync(fd).isFile()) throw new Error('not a regular file');
          fs.fchmodSync(fd, 0o600);
          logStream = fs.createWriteStream(logFile, { fd });
        } catch (e) { fs.closeSync(fd); throw new Error(`${logFile} cannot be made private (0600): ${e.message}`); }
        logStream.on('error', e => disableLog(e.message));
      } catch (e) { return disableLog(e.message); }
    }
    if (logStream.writableLength > MAX_LOG_BACKLOG) {
      if (!logDropped++) console.error('[e2e.bot] log file is falling behind: dropping lines');
      stats.logLinesDropped++; return;
    }
    logStream.write(t + '\n');
  };
  const header = tabId => { const id = Buffer.from(tabId); const h = Buffer.alloc(3 + id.length); h[0] = 1; h.writeUInt16BE(id.length, 1); id.copy(h, 3); return h; };
  const sendText = (c, t) => {
    if (c.readyState !== 1) return;
    if (c.bufferedAmount > MAX_TEXT_BACKLOG) { stats.viewersDropped++; c.terminate(); return; }
    c.send(t);
  };
  const bcastText = t => { log(t); for (const c of clients) sendText(c, t); };
  const bcast = o => bcastText(JSON.stringify(o));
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
    if (closed) return void ws.close(1001, 'run ended');
    ws.pending = new Map(); ws.alive = true; clients.add(ws);
    ws.on('pong', () => { ws.alive = true; });
    ws.on('close', () => { clients.delete(ws); clearInterval(ws.drain); });
    ws.on('error', () => {});
    ws.on('message', () => {}); // ignored
    ws.drain = setInterval(() => flush(ws), 100);
    // Events are stored already serialised (see event()): the snapshot is assembled from those strings.
    const evs = events.filter(e => tabs.has(e.tabId)).map(e => e.t);
    ws.send(`{"type":"snapshot","runId":${JSON.stringify(runId)},"tabs":${JSON.stringify([...tabs.values()].map(tabInfo))},"events":[${evs.join(',')}]}`);
    for (const t of tabs.values()) if (t.frame && t.status !== 'blocked') ws.pending.set(t.tabId, t.frame);
    flush(ws);
    for (const w of waiters) w();
  });
  const hb = setInterval(() => { for (const c of clients) { if (!c.alive) { c.terminate(); continue; } c.alive = false; c.ping(); } }, 10000);
  hb.unref();
  const viewers = () => { let n = 0; for (const c of clients) if (c.readyState === 1) n++; return n; };
  const str = v => String(v ?? '').slice(0, MAX_FIELD);

  const api = {
    runId, stats, wss, server, origins: allowed,
    get port() { return boundPort ?? port; },
    get closed() { return closed; },
    /** Dashboard URL for this server; adds ?port= when the port is not the default one. */
    get dashboardUrl() {
      const p = boundPort ?? port; const u = new URL(dash.href);
      if (p !== DEFAULT_PORT) u.searchParams.set('port', String(p)); else u.searchParams.delete('port'); // the bound port wins
      return u.href;
    },
    viewers,
    /** Resolves true once an accepted dashboard socket is open, false after `ms` or on close. */
    waitViewer(ms) {
      return new Promise(r => {
        if (viewers()) return r(true);
        if (closed) return r(false);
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
    /** Tab metadata. Ignored while the tab is blocked. */
    update(tabId, patch = {}) {
      if (closed || gone.has(tabId) || isBlocked(tabId)) return;
      const t = tab(tabId);
      if (patch.url !== undefined) t.url = str(patch.url);
      if (patch.title !== undefined) t.title = str(patch.title);
      bcast({ type: 'tab', tab: tabInfo(t) });
    },
    /** A JSON-serialisable event. Events that do not serialise, or exceed 4 KB, are dropped. */
    event(tabId, ev) {
      if (closed || gone.has(tabId) || isBlocked(tabId)) return;
      let t; try { t = JSON.stringify({ type: 'event', tabId, ev }); } catch { return; }
      if (typeof t !== 'string' || t.length > MAX_EVENT_BYTES) return;
      tab(tabId); events.push({ tabId, t }); if (events.length > MAX_EVENTS) events.shift();
      bcastText(t);
    },
    /**
     * Blocks or unblocks a tab. `url` replaces the URL shown for it (the blocked one, or the one after); null is the
     * URL from before the block. Without it a block keeps the URL shown and an unblock goes back to the URL from before
     * the block. Blocking a blocked tab again with a new `url` only updates its header.
     */
    block(tabId, on, url) {
      if (closed || gone.has(tabId)) return;
      const t = tab(tabId);
      if ((t.status === 'blocked') === !!on) {
        if (on && url === null) url = t.openUrl ?? '';
        if (on && typeof url === 'string' && str(url) !== t.url) { t.url = str(url); bcast({ type: 'blocked', tabId, url: t.url }); }
        return;
      }
      t.status = on ? 'blocked' : 'open';
      if (on) { t.frame = null; for (const c of clients) c.pending.delete(tabId); t.openUrl = t.url; }
      if (typeof url === 'string') t.url = str(url); else if (!on) t.url = t.openUrl ?? t.url;
      bcast(on ? { type: 'blocked', tabId, url: t.url } : { type: 'tab', tab: tabInfo(t) });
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
    /** Closes every viewer socket first (code 1001: the dashboard goes back to its empty state), then the server. */
    close() { return closing ||= shut(); },
  };
  async function shut() {
      closed = true;
      clearInterval(hb); for (const w of waiters) w.cancel();
      for (const c of clients) { clearInterval(c.drain); try { c.close(1001, 'run ended'); } catch {} }
      // Let the close handshakes finish (up to 500 ms), then cut whatever is left.
      await new Promise(r => {
        const end = () => { clearInterval(iv); clearTimeout(kill); r(); };
        const iv = setInterval(() => { if (!clients.size) end(); }, 10);
        const kill = setTimeout(() => { for (const c of clients) c.terminate(); end(); }, 500);
        if (!clients.size) end();
      });
      await new Promise(r => wss.close(() => r()));
      await new Promise(r => { if (!server.listening) return r(); server.close(() => r()); server.closeAllConnections?.(); });
      const s = logStream; logStream = null;
      if (s && !s.destroyed) await new Promise(r => { s.once('error', r); s.end(r); setTimeout(r, 1000).unref(); });
  }
  return api;
}
