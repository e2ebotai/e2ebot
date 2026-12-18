// The hub's WebSocket side: /run and /ctl (mutual HMAC handshake, see hub-auth.mjs) and /ui (single-use tickets, then
// sessions). Admission is decided before ws allocates anything; every failure closes the socket and says little.
// Run data and viewer input go through hub-relay.mjs; drop() is the one terminal op and ends the peer's relay state first.
import crypto from 'node:crypto';
import WebSocket, { WebSocketServer } from 'ws';
import { createRelay } from './hub-relay.mjs';
import { serverHello, checkAuth, serverProof, selectProto, HUB_RANGE, canon, exact } from './hub-auth.mjs';

const PATHS = { '/run': { role: 'run', max: 8 << 20 }, '/ctl': { role: 'ctl', max: 4096 }, '/ui': { role: 'ui', max: 65536 } };
const CAP = { run: 64, ctl: 4 }; // reserved sockets per role; ui is bound by the session cap
const MAX_CONN = 999999998; // conn ids are r<n>/k<n>, n up to 9 digits
const MAX_PRE = 16, MAX_SESSIONS = 8, MAX_RETIRING = 8, MAX_TICKETS = 16, MAX_SPENT = 64, SPENT_MS = 600000;
const PRE_MSG = 1024, PRE_BYTES = 4096; // before auth: one message at most, and this many raw bytes in all
export const MAX_CONNECTIONS = 128;

const dg = s => crypto.createHash('sha256').update(s).digest('hex');
const rand = n => crypto.randomBytes(n).toString('base64url');
const sleep = ms => new Promise(r => { const t = setTimeout(r, ms); t.unref(); });
const parse = d => { try { return JSON.parse(d.toString('utf8')); } catch { return undefined; } };
// The message kinds of the protocol (run -> hub and ctl -> hub): the only text a test hook ever sees from a peer.
const KINDS = new Set(['run', 'base', 'tab', 'blocked', 'closed', 'event', 'snapshot', 'sync-end', 'took', 'released', 'lost', 'bye', 'ticket', 'show', 'stop']);
const kindOf = d => { const t = parse(d)?.t; return typeof t === 'string' && KINDS.has(t) ? t : '?'; };
const WARN_TWICE = '[e2ebot] hub: a UI link was used twice; if you did not open it twice, stop the hub (npx e2ebot stop)';

/** Sockets of one hub. `ctx`: key (Buffer), generation, port(), rawCheck(req), reject(sock, code), idle, onStop(), stop(), `test` (hooks) and timing options. */
export function createSockets({ key, generation, port, rawCheck, reject, idle, onStop, stop, fatal = stop, pingMs = 10000, authMs = 3000, ctlMs = 10000, ticketMs = 60000, closeGraceMs = 1000, relay: relayOpts, stats = {}, test, show }) {
  const wss = Object.fromEntries(Object.entries(PATHS).map(([p, v]) => [p, new WebSocketServer({ noServer: true, maxPayload: v.max, perMessageDeflate: false })]));
  const all = new Set(), reserved = { run: 0, ctl: 0, ui: 0 }, authed = { run: 0, ctl: 0, ui: 0 };
  const retiring = new Set(), tickets = new Map(), spent = new Map(), sessions = new Map(), seq = { r: 0, k: 0 }, logged = new Map();
  let pre = 0, down = false, stopping = false, hold = 0;

  const log = (kind, line) => { const n = performance.now(); if (n - (logged.get(kind) ?? -Infinity) >= 10000) { logged.set(kind, n); console.error(line); } };
  let relay; // created right after drop and kill, which it calls
  const drop = (c, code, why = '') => {
    if (c.dead) return; c.dead = true;
    relay.end(c, why); // synchronously, before the close frame: a revoked viewer leaves the runs first
    if (stopping && c.role === 'ui') return; // the shutdown closes it after every run got its bye and its close call
    test?.trace?.('close ' + c.id + ' ' + code);
    try { c.ws.close(code, why); } catch {}
    const t = setTimeout(() => c.ws.terminate(), closeGraceMs); t.unref(); c.ws.once('close', () => clearTimeout(t));
  };
  const kill = c => { c.dead = true; relay.end(c, 'lost'); c.ws.terminate(); }; // dead first: nothing already buffered in ws may act after this
  relay = createRelay({ stats, opts: relayOpts, drop, fatal: () => fatal() });
  relay._hooks();
  if (test) test.seedConn = (role, n) => { seq[role === 'run' ? 'r' : 'k'] = n; };
  // A socket that was replaced or evicted waits for its close reply; at most MAX_RETIRING wait, the oldest is cut first.
  const retire = (c, code) => {
    retiring.add(c); c.ws.once('close', () => retiring.delete(c));
    while (retiring.size > MAX_RETIRING) { const o = retiring.values().next().value; retiring.delete(o); kill(o); }
    drop(c, code);
  };
  const deny = c => { log(c.path, `[e2ebot] hub: rejected ${c.path} auth`); drop(c, 4401); };
  const send = (c, m) => c.ws.send(JSON.stringify(m));

  const hb = setInterval(() => {
    for (const c of all) {
      if (c.ping) { kill(c); continue; } // no pong with the last payload: dead or hostile
      c.ping = crypto.randomBytes(8);
      try { c.ws.ping(c.ping); } catch { kill(c); }
    }
  }, pingMs);
  hb.unref();

  function authenticated(c) {
    c.authed = true; c.stopBudget(); clearTimeout(c.authTimer);
    pre--; authed[c.role]++; idle.touch();
    if (c.role === 'ctl') { c.life = setTimeout(() => drop(c, 1000), ctlMs); }
  }
  function attach(c, s) { c.sess = s; s.c = c; authenticated(c); }

  function preAuth(c, data, isBinary) {
    if (isBinary || data.length > PRE_MSG) return kill(c);
    const m = parse(data);
    if (m === undefined) return kill(c);
    if (c.role === 'ui') return uiAuth(c, m);
    const f = checkAuth(key, m, { path: c.path, gen: generation, sn: c.sn, sp: HUB_RANGE });
    if (!f) return deny(c);
    const sel = selectProto(f.cp, HUB_RANGE);
    if (!sel) { send(c, serverProof(key, f, 0)); return drop(c, 4426); }
    c.proto = sel;
    if (c.role === 'run') {
      if (seq.r >= MAX_CONN) return drop(c, 1013, 'full'); // the next id would not fit r<9 digits>: refused before the ok
      c.conn = 'r' + (++seq.r);
    } else { seq.k = seq.k >= MAX_CONN ? 1 : seq.k + 1; c.conn = 'k' + seq.k; } // /ctl is never refused (an authenticated stop must work): its ids wrap
    send(c, serverProof(key, f, sel, c.conn));
    authenticated(c);
    if (c.role === 'run') relay.runReady(c);
  }

  function uiAuth(c, m) {
    if (!exact(m, 't', 'v') || (m.t !== 'ticket' && m.t !== 'session') || !canon(m.v, m.t === 'ticket' ? 22 : 43)) return deny(c);
    const d = dg(m.v), now = performance.now();
    let s, token;
    if (m.t === 'session') {
      s = sessions.get(d);
      if (!s) return deny(c);
      if (s.c) { const old = s.c; old.sess = null; s.c = null; retire(old, 4409); } // one active socket per session
    } else {
      for (const [k, v] of spent) if (now - v.t > SPENT_MS) spent.delete(k);
      const exp = tickets.get(d);
      if (exp !== undefined && exp < now) { tickets.delete(d); return deny(c); } // expired: never "spent"
      if (exp === undefined) {
        const sp = spent.get(d);
        if (sp && !sp.warned) { sp.warned = true; console.error(WARN_TWICE); }
        return deny(c);
      }
      // One synchronous step: consume the ticket, make room, create the session, attach the socket.
      tickets.delete(d); spent.set(d, { t: now, warned: false });
      while (spent.size > MAX_SPENT) spent.delete(spent.keys().next().value);
      if (sessions.size >= MAX_SESSIONS) {
        const [od, os] = sessions.entries().next().value;
        sessions.delete(od);
        if (os.c) { os.c.sess = null; retire(os.c, 4401); }
      }
      token = rand(32); s = { c: null }; sessions.set(dg(token), s);
    }
    attach(c, s);
    if (token) send(c, { t: 'session', v: token });
    send(c, { t: 'ready', gen: generation });
    relay.uiReady(c);
  }

  function mintTicket() {
    const v = rand(16), now = performance.now();
    tickets.set(dg(v), now + ticketMs);
    while (tickets.size > MAX_TICKETS) tickets.delete(tickets.keys().next().value);
    hold = Math.max(hold, now + ticketMs); idle.touch(); // a ticket in flight keeps the hub alive until it expires
    return v;
  }

  async function ctlCommand(c, data) {
    const m = parse(data);
    if (exact(m, 't') && m.t === 'ticket') { const v = mintTicket(); return send(c, { t: 'ticket', v, ttl: Math.round(ticketMs / 1000) }); }
    if (exact(m, 't', 'focus') && m.t === 'show' && typeof m.focus === 'boolean') {
      const r = await show(m.focus);
      return c.ws.readyState === 1 ? send(c, { t: 'show', ...r }) : undefined;
    }
    if (exact(m, 't', 'reason') && m.t === 'stop' && m.reason === 'cli') {
      try { onStop(); } catch (e) { console.error('[e2ebot] hub: could not write the stop marker: ' + e.message); return send(c, { t: 'error', why: 'marker' }); } // the hub keeps running
      send(c, { t: 'bye' });
      return stop();
    }
    drop(c, 4400);
  }

  function upgrade(req, sock, head) {
    sock.on('error', () => {});
    const no = code => reject(sock, code);
    if (down) return no(503);
    const bad = rawCheck(req);
    if (bad) return no(bad);
    const p = (req.url ?? '').split('?')[0];
    if (!Object.hasOwn(PATHS, p)) return no(404);
    const { role } = PATHS[p], h = req.headers;
    if (role === 'ui' ? h.origin !== `http://127.0.0.1:${port()}` : h.origin !== undefined) return no(403);
    if (req.method !== 'GET' || h.upgrade?.toLowerCase() !== 'websocket' || !/(^|,)\s*upgrade\s*(,|$)/i.test(h.connection ?? '')
      || h['sec-websocket-version'] !== '13' || !/^[A-Za-z0-9+/]{22}==$/.test(h['sec-websocket-key'] ?? '')) return no(400);
    test?.upgrade?.({ head: head.length });
    // bytes sent with the request count against the pre-auth budget. The one over-budget chunk was already parsed by
    // Node's HTTP parser and may be parsed once more by ws (at most one socket read); the dead flag and the destroy
    // stop any effect, so nothing in it can authenticate.
    if (head.length > PRE_BYTES) return sock.destroy();
    // We negotiate no subprotocol and no extension. Browsers offer permessage-deflate on every WebSocket: on /ui ws ignores
    // that offer (perMessageDeflate is off: extension negotiation is disabled and every offer is ignored), so it is accepted there; elsewhere any offer is refused.
    if (h['sec-websocket-protocol'] !== undefined || (role !== 'ui' && h['sec-websocket-extensions'] !== undefined)) return no(400);
    if (pre >= MAX_PRE || (role !== 'ui' && reserved[role] >= CAP[role])) return no(503);
    pre++; reserved[role]++;
    // The byte budget is installed before ws sees the socket (prepended: ws's receiver is not first). ws replays `head`
    // through the socket as one 'data' chunk: that part is counted once, at upgrade time.
    const st = { bytes: head.length, replay: head.length, c: null };
    const budget = d => {
      const n = Math.min(st.replay, d.length); st.replay -= n; st.bytes += d.length - n;
      if (st.bytes > PRE_BYTES) { if (st.c) st.c.dead = true; sock.destroy(); }
    };
    sock.prependListener('data', budget);
    let started = false;
    wss[p].handleUpgrade(req, sock, head, ws => { started = true; start(ws, sock, p, role, st, budget); });
    if (!started) { sock.off('data', budget); pre--; reserved[role]--; }
  }

  function start(ws, sock, path, role, st, budget) {
    const c = { ws, role, path, authed: false, dead: st.bytes > PRE_BYTES, ping: null, sess: null };
    st.c = c;
    c.gone = new Promise(r => ws.once('close', r));
    all.add(c);
    c.stopBudget = () => sock.off('data', budget);
    if (role === 'ui') { try { test?.uiOut?.({ raw: d => ws.send(d) }); } catch {} } // tests only: send straight to this socket, bypassing the relay
    ws.on('error', () => { test?.trace?.('error ' + c.id); drop(c, 1011, 'lost'); }); // ends the relay state now; ws keeps a protocol close it already started
    ws.on('pong', d => { if (c.ping && d.equals(c.ping)) c.ping = null; }); // only the outstanding payload counts
    ws.on('close', () => {
      c.dead = true; relay.end(c, 'lost'); all.delete(c); clearTimeout(c.authTimer); clearTimeout(c.life); c.stopBudget();
      reserved[role]--;
      if (c.authed) { authed[role]--; idle.touch(); } else pre--;
      if (c.sess?.c === c) c.sess.c = null;
    });
    ws.on('message', (data, isBinary) => {
      if (down || c.dead || ws.readyState !== WebSocket.OPEN) return;
      if (!c.authed) return preAuth(c, data, isBinary);
      if (test?.inbound && role !== 'ui') { try { test.inbound(role, isBinary ? 'binary' : kindOf(data)); } catch {} } // tests only: the role and an allowlisted kind, never ids or content
      if (role === 'ctl') return ctlCommand(c, data);
      relay.message(c, data, isBinary);
    });
    c.authTimer = setTimeout(() => deny(c), authMs);
    if (role !== 'ui') { const h = serverHello(generation); c.sn = h.sn; send(c, h.msg); }
  }

  /** Starts the shutdown: refuses new upgrades, says goodbye, waits closeGraceMs for the peers, then terminates the rest. */
  async function shutdown(reason) {
    down = true; stopping = true; clearInterval(hb);
    relay.stop(); // no sync starts; every run ends with "stop" (viewers hear run-removed) before any byes and closes; nothing else goes to a run
    const list = [...all], runs = list.filter(c => c.role === 'run'), rest = list.filter(c => c.role !== 'run');
    for (const c of runs) if (c.authed) { test?.trace?.('bye ' + c.id); try { send(c, { t: 'bye', reason }); } catch {} } // every bye, then the runs close, then the rest
    for (const c of [...runs, ...rest]) { test?.trace?.('shut ' + c.id); try { c.ws.close(c.role === 'ui' ? 4000 : 1001, c.role === 'ui' ? 'stopped' : ''); } catch {} }
    await Promise.race([Promise.all([...all].map(c => c.gone)), sleep(closeGraceMs)]);
    for (const c of all) c.ws.terminate();
  }

  return { upgrade, shutdown, mintTicket, hasRuns: () => authed.run > 0, isActive: () => authed.run > 0 || authed.ui > 0 || performance.now() < hold };
}
