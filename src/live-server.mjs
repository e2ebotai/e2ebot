// Local live server: the dashboard (https://e2ebot.ai by default) connects to ws://127.0.0.1:<port>/live and receives
// tab metadata/events as JSON text messages and JPEG frames as binary messages ([1][u16 tabId length][tabId][jpeg]).
// Only browser pages served from an allowed origin may connect (Origin + Host checks defeat cross-site pages and
// DNS rebinding). Any local process can still connect: do not stream what other local users must not see.
import http from 'node:http';
import { withLegacyEnv } from './legacy-env.mjs';
import { createRunState } from './run-state.mjs';
import crypto from 'node:crypto';
import { WebSocketServer } from 'ws';
import { registerRun, defaultLabel, cleanLabel } from './runs.mjs';

export const DEFAULT_PORT = 0; // any free port
export const DEFAULT_ORIGIN = 'https://e2ebot.ai';
const HIGH = 256 * 1024; // per-socket backlog above which frames are coalesced (latest frame per tab wins)
const MAX_TEXT_BACKLOG = 4 * 1024 * 1024; // a viewer this far behind is dropped (it reconnects and gets a snapshot)
// Remote input (interactive mode only). See docs/remote-input.md.
const MAX_PRE_HELLO = 1024; // bytes a socket may send before it holds control
/**
 * Was `seq` issued in the current block epoch? `last` is the newest seq sent, `start` the first of the epoch (u32 arithmetic,
 * as the seq counter itself wraps). 0 is never issued (the counter skips it).
 * Accepted limit: an epoch longer than 2^31 frames (about 2 years at 30 fps) is not handled.
 */
export const issuedInEpoch = (seq, last, start) => seq >= 1 && ((last - start) >>> 0) < 0x80000000 && ((last - seq) >>> 0) <= ((last - start) >>> 0);
const MIN_VIEW = [320, 240], MAX_VIEW = [2560, 1600]; // device pixels of the controlled card's picture
const MOUSE_ACTIONS = new Set(['move', 'down', 'up']);
const BUTTONS = new Set(['left', 'middle', 'right', 'none']);
const digest = s => crypto.createHash('sha256').update(String(s)).digest();
const sameSecret = (a, b) => typeof a === 'string' && typeof b === 'string' && crypto.timingSafeEqual(digest(a), digest(b));
const token = () => crypto.randomBytes(16).toString('base64url');
const frac = v => typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= 1;
const short = (v, n) => typeof v === 'string' && v.length > 0 && v.length <= n;
// Size of the dashboard's picture area: both w and h integers (clamped), or neither (undefined); null = invalid.
const viewSize = (m, required) => {
  if (m.w === undefined && m.h === undefined) return required ? null : undefined;
  if (!Number.isInteger(m.w) || !Number.isInteger(m.h)) return null;
  return { w: Math.max(MIN_VIEW[0], Math.min(MAX_VIEW[0], m.w)), h: Math.max(MIN_VIEW[1], Math.min(MAX_VIEW[1], m.h)) };
};
/** Validates one input message; returns a normalised copy, or null (dropped). */
export function parseInput(m) {
  if (!m || typeof m !== 'object' || Array.isArray(m) || !short(m.tabId, 64)) return null;
  const seq = m.seq;
  const at = () => frac(m.x) && frac(m.y) && Number.isInteger(seq) && seq >= 0 && seq <= 0xffffffff;
  switch (m.type) {
    case 'release': case 'reload': return { kind: m.type, tabId: m.tabId };
    case 'take': { const v = viewSize(m, false); return v === null ? null : v ? { kind: 'take', tabId: m.tabId, ...v } : { kind: 'take', tabId: m.tabId }; }
    case 'view': { const v = viewSize(m, true); return v ? { kind: 'view', tabId: m.tabId, ...v } : null; }
    case 'mouse':
      if (!at() || !MOUSE_ACTIONS.has(m.action)) return null;
      if (m.action !== 'move' && (!BUTTONS.has(m.button) || m.button === 'none')) return null;
      if (m.action !== 'move' && !(Number.isInteger(m.clicks) && m.clicks >= 1 && m.clicks <= 3)) return null;
      return { kind: 'mouse', tabId: m.tabId, action: m.action, x: m.x, y: m.y, seq, button: m.action === 'move' ? 'none' : m.button, clicks: m.action === 'move' ? 1 : m.clicks };
    case 'wheel': {
      const d = v => typeof v === 'number' && Number.isFinite(v);
      if (!at() || !d(m.dx) || !d(m.dy)) return null;
      const c = v => Math.max(-2000, Math.min(2000, v));
      return { kind: 'wheel', tabId: m.tabId, x: m.x, y: m.y, seq, dx: c(m.dx), dy: c(m.dy) };
    }
    case 'key':
      if ((m.action !== 'down' && m.action !== 'up') || !short(m.key, 32)) return null;
      return { kind: 'key', tabId: m.tabId, action: m.action, key: m.key };
    case 'text':
      if (!short(m.text, 4096)) return null;
      return { kind: 'text', tabId: m.tabId, text: m.text };
  }
  return null;
}

export function parseOrigins(v) {
  const list = (Array.isArray(v) ? v : String(v || '').split(',')).map(s => String(s).trim()).filter(Boolean);
  const out = list.map(s => {
    let u; try { u = new URL(s); } catch { throw new Error(`e2ebot: invalid origin "${s}"`); }
    if (u.protocol !== 'https:' && u.protocol !== 'http:') throw new Error(`e2ebot: origin must be http(s): "${s}"`);
    return u.origin; // drops any path or trailing slash
  });
  if (!out.length) throw new Error('e2ebot: no allowed origin');
  return out;
}

export function parsePort(v, fallback = DEFAULT_PORT) {
  if (v === undefined || v === null) return fallback;
  const s = String(v).trim();
  if (!/^\d{1,5}$/.test(s) || +s > 65535) throw new Error(`e2ebot: invalid port "${v}"`);
  return +s;
}

/**
 * @param {{ port?: number, origins?: string|string[], dashboardUrl?: string, logFile?: string, runId?: string, interactive?: boolean, label?: string, register?: boolean }} [opts]
 */
export function createLive({ port, origins, dashboardUrl, logFile, runId = 'run-' + Date.now().toString(36) + '-' + crypto.randomBytes(3).toString('hex'), interactive = false, label, register = true } = {}) {
  port = parsePort(port);
  label = cleanLabel(label ?? (process.env.E2EBOT_LABEL || defaultLabel()));
  let registration = null;
  const allowed = parseOrigins(origins ?? (withLegacyEnv().E2EBOT_ORIGINS || DEFAULT_ORIGIN));
  const allowedSet = new Set(allowed);
  const dash = new URL(dashboardUrl || allowed[0] + '/');
  if (!allowedSet.has(dash.origin)) throw new Error(`e2ebot: dashboardUrl ${dash.href} is not on an allowed origin`);
  let boundPort = null, closed = false, closing = null;
  const viewerCbs = new Set(); let watched = false; // listeners of the 0 -> 1 / 1 -> 0 change of the open viewers
  const clients = new Set(); const waiters = new Set();
  const stats = { framesSent: 0, framesSkipped: 0, rejected: 0, accepted: 0, viewersDropped: 0, logLinesDropped: 0, inputs: 0, inputsDropped: 0 };
  // Interactive mode: a single-use claim token (in the dashboard URL fragment), exchanged on the first hello for a
  // session token that reconnects of that dashboard reuse. Tokens are compared as SHA-256 digests (constant time).
  let claim = interactive ? token() : null, spent = null; const sessions = [];
  const owners = new Map(); // tabId -> the socket controlling it
  const server = http.createServer((q, r) => r.writeHead(404).end('e2ebot live server: connect a dashboard to /live'));
  const wss = new WebSocketServer({
    server, path: '/live', maxPayload: interactive ? 16384 : 1024, // read-only viewers never need to send data
    verifyClient: ({ req, origin }, cb) => {
      const ok = !closed && boundPort !== null && origin && allowedSet.has(origin) && req.headers.host === `127.0.0.1:${boundPort}`;
      if (!ok) { stats.rejected++; return cb(false, 403, 'Forbidden'); }
      stats.accepted++; cb(true);
    },
  });
  wss.on('error', () => {}); // http server errors (EADDRINUSE...) are re-emitted here; listen() reports them

  // Frame sends and the snapshot come from the run state; it reaches the viewers only through these hooks.
  const st = createRunState({
    runId, label, logFile, interactive, stats,
    hooks: {
      closed: () => closed,
      send: t => { for (const c of clients) sendText(c, t); },
      sendFrame: (tabId, msg) => {
        for (const c of clients) {
          if (c.readyState !== 1) continue;
          if (c.bufferedAmount > HIGH) { c.pending.set(tabId, msg); stats.framesSkipped++; continue; }
          c.pending.delete(tabId); c.send(msg); stats.framesSent++;
        }
      },
      dropPending: tabId => { for (const c of clients) c.pending.delete(tabId); },
      releaseOwner: tabId => { const o = owners.get(tabId); if (o) release(tabId, o); },
    },
  });
  const { tabs, gone, isBlocked } = st;
  const sendText = (c, t) => {
    if (c.readyState !== 1) return;
    if (c.bufferedAmount > MAX_TEXT_BACKLOG) { stats.viewersDropped++; c.terminate(); return; }
    c.send(t);
  };
  function flush(ws) {
    for (const [id, buf] of ws.pending) {
      if (ws.bufferedAmount > HIGH) return;
      ws.pending.delete(id);
      if (gone.has(id) || isBlocked(id)) continue; // blocked or closed after the frame was queued
      ws.send(buf); stats.framesSent++;
    }
  }
  wss.on('connection', ws => {
    if (closed) return void ws.close(1001, 'run ended');
    ws.pending = new Map(); ws.alive = true; clients.add(ws);
    ws.on('pong', () => { ws.alive = true; });
    ws.on('close', () => { clients.delete(ws); viewersChanged(); clearInterval(ws.drain); for (const [id, o] of owners) if (o === ws) release(id, ws); });
    ws.on('error', () => {});
    // Read-only viewers' messages are ignored. In interactive mode a bad message drops the socket, never the runner.
    ws.on('message', (d, bin) => { if (!interactive) return; try { onMessage(ws, d, bin); } catch { try { ws.terminate(); } catch {} } });
    ws.drain = setInterval(() => flush(ws), 100);
    // Events are stored already serialised (see event()): the snapshot is assembled from those strings.
    ws.send(st.snapshot());
    for (const [id, frame] of st.lastFrames()) ws.pending.set(id, frame);
    flush(ws);
    viewersChanged();
    for (const w of waiters) w();
  });
  const hb = setInterval(() => { for (const c of clients) { if (!c.alive) { c.terminate(); continue; } c.alive = false; c.ping(); } }, 10000);
  hb.unref();
  const viewers = () => { let n = 0; for (const c of clients) if (c.readyState === 1) n++; return n; };
  // Tells the listeners when the open viewers go from none to some, or back. A listener never throws into the server.
  const viewersChanged = () => {
    const now = viewers() > 0; if (now === watched) return; watched = now;
    for (const cb of [...viewerCbs]) { try { cb(now); } catch {} }
  };

  const api = {
    runId, label, stats, wss, server, origins: allowed,
    get port() { return boundPort ?? port; },
    get closed() { return closed; },
    /** Dashboard URL for this server, always with ?port= (the bare / of the dashboard never streams a run). */
    get dashboardUrl() {
      const u = new URL(dash.href); u.searchParams.set('port', String(boundPort ?? port)); // the bound port wins
      return u.href;
    },
    viewers,
    /** Calls `cb(true)` when the first viewer opens and `cb(false)` when the last one leaves; returns the unsubscribe function. */
    onViewers(cb) { viewerCbs.add(cb); return () => { viewerCbs.delete(cb); }; },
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
      const bind = p => new Promise((res, rej) => {
        const onErr = e => { server.off('listening', onOk); rej(e.code === 'EADDRINUSE' ? Object.assign(new Error(`e2ebot: port ${p} is in use (another e2ebot run?)`), { code: e.code }) : e); };
        const onOk = () => { server.off('error', onErr); boundPort = server.address().port; res(boundPort); };
        server.once('error', onErr).once('listening', onOk).listen(p, '127.0.0.1');
      });
      return (async () => {
        await bind(port);
        if (register && !closed) registration = registerRun({ runId, port: boundPort, label, origins: allowed });
        return boundPort;
      })();
    },
    /** New tab id, unique for the life of this server (never reused, so late messages cannot hit a newer tab). */
    newTabId: () => st.newTabId(),
    /** New window id ('win1', 'win2'...): one per attached BrowserContext, never reused. */
    newWinId: () => st.newWinId(),
    /** Creates the tab record with its window and opener (a tab id or null). Call once, before update/event/frame. */
    open: (tabId, o) => st.open(tabId, o),
    /** Tab metadata. Ignored while the tab is blocked. */
    update: (tabId, patch) => st.update(tabId, patch),
    /** A JSON-serialisable event. Events that do not serialise, or exceed 4 KB, are dropped. */
    event: (tabId, ev) => st.event(tabId, ev),
    /**
     * Blocks or unblocks a tab. `url` replaces the URL shown for it (the blocked one, or the one after); null is the
     * URL from before the block. Without it a block keeps the URL shown and an unblock goes back to the URL from before
     * the block. Blocking a blocked tab again with a new `url` only updates its header.
     */
    block: (tabId, on, url) => st.block(tabId, on, url),
    isBlocked,
    /**
     * A JPEG frame. `view` ({ epoch, w, h }: the attachment's block epoch and the CSS viewport size the frame shows)
     * is what an input naming this frame is mapped with; without it, input on this frame is dropped.
     */
    frame: (tabId, buf, view) => st.frame(tabId, buf, view),
    /** Registers the input handler of a tab (attach.mjs); returns the function that removes it. */
    onInput: (tabId, fn) => st.onInput(tabId, fn),
    interactive,
    /** Dashboard URL carrying the single-use control claim (interactive mode), else null. */
    get controlUrl() {
      if (!interactive) return null;
      return this.dashboardUrl + '#control=' + encodeURIComponent(runId + '.' + (claim ?? 'used'));
    },
    closeTab: tabId => st.closeTab(tabId),
    /** Closes every viewer socket first (code 1001: the dashboard goes back to its empty state), then the server. */
    close() { return closing ||= shut(); },
  };
  // ---- remote input -----------------------------------------------------------------------------------------------
  const sendJson = (ws, o) => { try { if (ws.readyState === 1) ws.send(JSON.stringify(o)); } catch {} };
  // Ends a socket's control of a tab: tells it, and lets the tab release held buttons and keys (queued last).
  function release(tabId, ws) {
    if (owners.get(tabId) !== ws) return;
    owners.delete(tabId); sendJson(ws, { type: 'owner', tabId, mine: false });
    const q = st.queues.get(tabId); if (q) q.q.length = 0;
    st.enqueue(tabId, { kind: 'release', tabId });
    if (!gone.has(tabId)) event(tabId, { type: 'node:input', ts: Date.now(), kind: 'release' });
  }
  function event(tabId, ev) { api.event(tabId, ev); }
  function onMessage(ws, d, bin) {
    if (bin) return void ws.terminate();
    if (!ws.control && d.length > MAX_PRE_HELLO) return void ws.terminate();
    const m = JSON.parse(d.toString());
    if (!m || typeof m !== 'object') return;
    if (m.type === 'hello') {
      if (ws.control || ws.helloFailed) return void ws.close(1008, 'control refused');
      const v = typeof m.control === 'string' && m.control.length <= 256 ? m.control : '';
      if (claim && sameSecret(v, claim)) {
        spent = digest(claim); claim = null; const s = token(); sessions.push(digest(s)); ws.control = true;
        sendJson(ws, { type: 'control', on: true, session: s });
        console.error('[e2ebot] control link used: a dashboard now controls this run');
      } else if (v && sessions.some(h => crypto.timingSafeEqual(h, digest(v)))) {
        ws.control = true; sendJson(ws, { type: 'control', on: true });
      } else {
        ws.helloFailed = true; sendJson(ws, { type: 'control', on: false });
        if (spent && v && crypto.timingSafeEqual(spent, digest(v))) console.error('[e2ebot] the control link was presented again after it was used: if the dashboard you opened shows Take control greyed out (disabled), someone else used the link: stop the run');
        return;
      }
      st.log(JSON.stringify({ type: 'control', ts: Date.now() })); // a dashboard took control of this run
      return;
    }
    if (!ws.control) return;
    const ev = parseInput(m);
    if (!ev || !tabs.has(ev.tabId) || gone.has(ev.tabId)) { stats.inputsDropped++; return; }
    const { tabId } = ev;
    if (ev.kind === 'take') {
      if (isBlocked(tabId) || !st.hasHandler(tabId)) return void sendJson(ws, { type: 'owner', tabId, mine: false });
      const prev = owners.get(tabId); if (prev && prev !== ws) release(tabId, prev);
      owners.set(tabId, ws); sendJson(ws, { type: 'owner', tabId, mine: true });
      event(tabId, { type: 'node:input', ts: Date.now(), kind: 'take' });
      if (ev.w) st.enqueue(tabId, { kind: 'view', tabId, w: ev.w, h: ev.h }); // sharper picture while controlled
      return;
    }
    if (ev.kind === 'release') { if (owners.get(tabId) !== ws) return void sendJson(ws, { type: 'owner', tabId, mine: false }); return void release(tabId, ws); }
    if (owners.get(tabId) !== ws || isBlocked(tabId)) { stats.inputsDropped++; return; }
    if (ev.seq !== undefined) {
      const tb = tabs.get(tabId);
      // A mouse release whose frame left the cache still goes through, with the latest geometry (else the button stays held).
      let view = tb.views?.get(ev.seq);
      if (view === undefined && ev.kind === 'mouse' && ev.action === 'up' && issuedInEpoch(ev.seq, tb.seq ?? 0, tb.epochStartSeq ?? 1)) view = tb.lastView; // issued here, same epoch
      if (!view) { stats.inputsDropped++; return; } // unknown frame, or a frame without geometry: never guess
      ev.view = view;
    }
    if ((ev.kind === 'mouse' && ev.action === 'down') || ev.kind === 'text' || ev.kind === 'reload' || (ev.kind === 'key' && ev.action === 'down' && ev.key.length > 1))
      event(tabId, { type: 'node:input', ts: Date.now(), kind: ev.kind === 'mouse' ? 'click' : ev.kind === 'text' ? 'text' : ev.kind === 'reload' ? 'reload' : 'key' }); // kind only: never keys, text or coordinates
    st.enqueue(tabId, ev);
  }

  async function shut() {
      closed = true; registration?.remove();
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
      await st.closeLog();
  }
  return api;
}
