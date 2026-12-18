import { getEventListeners } from 'node:events';
// The run side of the hub: one authenticated /run socket to the hub of the state dir, the relay wire protocol (hub-relay.mjs),
// the retry loop that starts a hub when none runs, and leases for remote input (run-control.mjs). The run stays the authority
// for privacy: only tabs of the published set, only items of the current connection and privacy epoch (`ep`) reach the wire.
// It returns the same tab API as the legacy /live server (createLive), so attach.mjs does not know which one it has.
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { connectHub, readHubInfo, HubProtoError, HUB_RANGE } from './hub-auth.mjs';
import { readStopped, readStoppedStrict } from './hub.mjs';
import { trustedDir, stateDir, cleanLabel, defaultLabel } from './state-files.mjs';
import { createRunState } from './run-state.mjs';
import { createControl } from './run-control.mjs';
import { checkRelayInput, parseTakeSize, TAB_ID, isEp } from './relay-input.mjs';

const KIB = 1024, MIB = 1 << 20, U32 = 0xfffffffe;
const TEXT_MAX = 8 * MIB + 64 * KIB, FRAME_HIGH = 256 * KIB, PENDING_MAX = 4 * MIB, MAX_JPEG = 4 * MIB, SNAP_MAX = 4 * MIB;
const MAX_TABS = 256, MAX_ROWS = 300, HEADER = 18, TAB_CAP = 16 * KIB, EVENT_CAP = 8 * KIB, FIELD_CAP = 4096;
const VID = /^v[0-9]{1,9}$/, BYE = new Set(['end', 'lost', 'error', 'resync', 'stop', 'close']);
const BIN = fileURLToPath(new URL('../bin/e2ebot.mjs', import.meta.url));
const rqOk = n => Number.isInteger(n) && n >= 1 && n <= 0x7fffffff;
const isByeStop = d => { try { const m = JSON.parse(String(d)); return !!m && m.t === 'bye' && m.reason === 'stop' && Object.keys(m).length === 2; } catch { return false; } };
const exact = (m, req, opt = []) => !!m && typeof m === 'object' && !Array.isArray(m) && req.every(k => Object.hasOwn(m, k)) && Object.keys(m).every(k => req.includes(k) || opt.includes(k));

/** `ui` option rules (spec 2.2): `register: false` wins, then `ui`, then E2EBOT_UI, then CI (unless E2EBOT_OPEN=1), else on. */
export function resolveUi(o = {}, env = process.env) {
  if (o.register === false) return false;
  if (o.ui !== undefined) return !!o.ui;
  if (env.E2EBOT_UI === '0') return false;
  if (env.E2EBOT_UI === '1') return true;
  if (env.CI && env.E2EBOT_OPEN !== '1') return false;
  return true;
}

/** The longest prefix of `s` (cut at a code point) whose JSON-escaped form is at most `max` bytes. */
export function cutJson(s, max) {
  s = String(s ?? ''); let used = 0, out = '';
  for (const ch of s) { const n = Buffer.byteLength(JSON.stringify(ch)) - 2; if (used + n > max) break; used += n; out += ch; }
  return out;
}
const cleanRunId = (id, warn) => {
  const gen = () => 'run-' + Date.now().toString(36) + '-' + crypto.randomBytes(3).toString('hex');
  if (id === undefined || id === null) return gen();
  const s = String(id).replace(/[^A-Za-z0-9_-]/g, '-').slice(0, 64);
  if (!s || /^-+$/.test(s)) { warn(`run id changed to ${(id = gen())}`); return id; }
  if (s !== id) warn(`run id changed to ${s}`);
  return s;
};

/**
 * @param {{ runId?: string, label?: string, interactive?: boolean, logFile?: string, dir?: string, ui?: boolean, stats?: object,
 *   log?: (m: string) => void, _spawn?: Function, timing?: object }} o
 */
export function createHubClient({ runId, group = process.env.E2EBOT_GROUP, groupKey, label, interactive = false, logFile, dir, ui = true, stats: st0, log = m => console.log('[e2ebot] ' + m), _spawn, timing = {}, _test: T0 = {} } = {}) {
  const T = { rejoinMs: 2000, pingMs: 10000, watchdogMs: 25000, graceMs: 3000, backoffMs: 250, backoffMax: 5000, slowMs: 5000, budget: 5, ...timing };
  const warn = m => console.error('[e2ebot] ' + m);
  runId = cleanRunId(runId, warn);
  // The group (one test): an explicit name, else `groupKey` (the Playwright runner), else this process. Only a hash of it reaches the hub.
  const gname = typeof group === 'string' ? group.trim() : '';
  const groupId = 'g-' + crypto.createHash('sha256').update(gname ? 'name:' + gname : groupKey ? String(groupKey) : 'pid:' + process.pid).digest('hex').slice(0, 16);
  label = cleanLabel(label ?? (process.env.E2EBOT_LABEL || defaultLabel()));
  const stats = st0 ?? {};
  for (const k of ['framesSent', 'framesSkipped', 'framesTooBig', 'rejected', 'accepted', 'viewersDropped', 'logLinesDropped', 'inputs', 'inputsDropped', 'hubErrors']) stats[k] ??= 0;

  let conn = null, state = ui ? 'connecting' : 'log-only', closed = false, closing = null, lostGen = null, driving = 0, loopId = 0, rejoinLoop = 0, rejoinSeq = 0, closingTab = null;
  let realDir = null, rejoining = false, warnedIds = false, viewersN = 0, cleanup = Promise.resolve();
  const life = new AbortController(); let attemptAbort = null;
  const stateCbs = new Set(), viewerCbs = new Set(), waiters = new Set(); let watched = false;
  const idMap = new Map(), used = { tab: new Set(), win: new Set() }; const buffered = cn => T0.buffered?.(cn) ?? cn.ws.bufferedAmount; // T0.buffered: tests only (a deterministic send backlog)
  let connSeq = 0, lastCn = null; // lastCn: tests only (T0.keepConn), never kept otherwise
  const timers = new Set();
  const sleep = ms => new Promise(r => {
    const end = () => { clearTimeout(t); timers.delete(t); life.signal.removeEventListener('abort', end); r(); };
    const t = setTimeout(end, ms); t.unref?.(); timers.add(t); life.signal.addEventListener('abort', end, { once: true });
  });

  const setState = s => { if (state === s) return; state = s; for (const cb of [...stateCbs]) { try { cb(s); } catch {} } };
  const fireViewers = () => { const now = viewersN > 0; if (now !== watched) { watched = now; for (const cb of [...viewerCbs]) { try { cb(now); } catch {} } } if (now) for (const w of [...waiters]) w(); };
  const setViewers = n => { viewersN = n; fireViewers(); };

  // ---- ids --------------------------------------------------------------------------------------------------------
  // One allocator reserves every wire id (a literal or a generated one), so two caller ids never share a wire id.
  const fresh = kind => { let m; do m = kind === 'win' ? st.newWinId() : st.newTabId(); while (used[kind].has(m)); used[kind].add(m); return m; };
  // A public allocator id is an identity mapping: open(thatId) keeps it, an opener or win given as that id resolves to it.
  const issued = kind => { const m = fresh(kind); idMap.set(kind + ':' + m, m); return m; };
  // Events of the control and audit code already carry the canonical wire id: they are never mapped again.
  const wireEvent = (tabId, ev) => { const p = conn && entry(conn, tabId); st.event(tabId, ev, { conn: conn?.id, ep: p?.ep }); };
  const mapId = (id, kind = 'tab') => {
    if (id === undefined || id === null) return id;
    const key = kind + ':' + String(id), literal = typeof id === 'string' && TAB_ID.test(id);
    let m = idMap.get(key); if (m) return m;
    if (literal && !used[kind].has(id)) { used[kind].add(id); m = id; }
    else { m = fresh(kind); if (!warnedIds) { warnedIds = true; warn('tab ids changed to wire-safe ids'); } }
    idMap.set(key, m); return m;
  };

  // ---- per-connection state ---------------------------------------------------------------------------------------
  const factOf = tabId => { const p = conn?.pub.get(tabId); return p?.published ? { published: true, blocked: p.blocked, ep: p.ep } : null; };
  const entry = (cn, tabId) => {
    let p = cn.pub.get(tabId);
    if (!p) { const blocked = st.isBlocked(tabId); cn.pub.set(tabId, p = { ep: blocked ? 1 : 0, fid: 0, sent: 0, openedAt: cn.order++, published: false, blocked }); }
    return p;
  };
  const hooks = {
    closed: () => closed,
    send: (text, meta) => toWire(text, meta),
    sendFrame: () => {}, // frames go through live.frame (cast token check, fid, back-pressure)
    dropPending: tabId => dropPend(tabId),
    releaseOwner: tabId => control.revoke(tabId, st.isBlocked(tabId) ? 'blocked' : closingTab === tabId ? 'closed' : 'handler'),
    overflow: tabId => { control.revoke(tabId, 'overflow'); },
  };
  const st = createRunState({ runId, label, logFile, interactive, stats, hooks });

  const control = createControl({
    st, interactive, stats, conn: () => conn, fact: factOf,
    reply: (cn, m) => { if (conn === cn) sendText(cn, m, 0); }, down: () => closed,
    event: (tabId, ev) => wireEvent(tabId, ev), record: o => st.log(JSON.stringify(o)),
    present: (cn, viewer) => cn.viewers.has(viewer),
    nextLease: cn => { if (cn.lease >= U32 - 1) { loss(cn, 'counter'); return 0; } return ++cn.lease; },
  });

  // ---- wire out ---------------------------------------------------------------------------------------------------
  function rawSend(cn, data, cb) { try { if (cn.ws.readyState === 1) cn.ws.send(data, cb ? err => cb(err) : undefined); else cb?.(new Error('not open')); } catch (e) { cb?.(e); loss(cn, 'send'); } }
  /** One text message. `m.n` (when present) is allocated only after the encoded size passed `cap`; false when it was skipped. */
  function sendText(cn, m, cap, cb) { // cb (optional): called once with the write's error, or none when the socket took it
    const r = sendText0(cn, m, cap, cb); if (!r) cb?.(new Error('not sent')); return r;
  }
  function sendText0(cn, m, cap, cb) {
    if (cn.lost || cn.ws.readyState !== 1) return false;
    if (m.n === null) { // a delta: its n is allocated only after the size passed the cap
      if (Buffer.byteLength(JSON.stringify({ ...m, n: U32 })) > cap) return false; // skipped: no n used
      if (cn.n >= U32 - 1) { loss(cn, 'counter'); return false; }
      m.n = ++cn.n;
    }
    const s = JSON.stringify(m), bytes = Buffer.byteLength(s);
    if (buffered(cn) + bytes > TEXT_MAX) { loss(cn, 'backlog'); return false; } // text is never skipped: terminate, then reconnect
    rawSend(cn, s, cb); return true;
  }
  const winOpener = t => ({ ...(t.win ? { win: t.win } : {}), ...(t.opener ? { opener: t.opener } : {}) });
  const record = (tabId, p) => {
    const t = st.tabs.get(tabId);
    return p.blocked ? { tabId, url: cutJson(t.url, FIELD_CAP), title: '', status: 'blocked', ep: p.ep, ...winOpener(t) }
      : { tabId, url: cutJson(t.url, FIELD_CAP), title: cutJson(t.title, FIELD_CAP), status: 'open', ep: p.ep, ...winOpener(t) };
  };
  const published = cn => { let n = 0; for (const p of cn.pub.values()) if (p.published) n++; return n; };
  function announce(cn, tabId) {
    const p = entry(cn, tabId), t = st.tabs.get(tabId); if (!t) return;
    if (!p.published) { if (published(cn) >= MAX_TABS) return; p.published = true; }
    const r = record(tabId, p);
    if (p.blocked) { const { status, title, ...b } = r; sendText(cn, { t: 'blocked', n: null, ...b }, TAB_CAP); } else sendText(cn, { t: 'tab', n: null, tab: r }, TAB_CAP);
  }
  function toWire(text, meta) {
    const cn = conn; if (!cn?.ready) return;
    let m; try { m = JSON.parse(text); } catch { return; }
    if (m.type === 'tab') announce(cn, m.tab.tabId);
    else if (m.type === 'blocked') announce(cn, m.tabId);
    else if (m.type === 'closed') {
      const p = cn.pub.get(m.tabId); if (!p) return;
      cn.pub.delete(m.tabId); cn.last.delete(m.tabId); dropPend(m.tabId, cn);
      if (!p.published) return;
      sendText(cn, { t: 'closed', n: null, tabId: m.tabId }, TAB_CAP);
      for (const [id, q] of cn.pub) if (!q.published && st.tabs.has(id)) { announce(cn, id); break; } // the oldest waiting tab takes the place
    } else if (m.type === 'event') {
      const p = cn.pub.get(m.tabId);
      if (!p?.published || p.blocked || !meta || meta.conn !== cn.id || meta.ep !== p.ep) return; // not published, blocked, or from another connection or epoch
      sendText(cn, { t: 'event', n: null, tabId: m.tabId, ep: p.ep, ev: m.ev }, EVENT_CAP);
    }
  }

  // ---- frames -----------------------------------------------------------------------------------------------------
  const frameBuf = (kind, ep, fid, seq, sid, tabId, jpeg) => {
    const id = Buffer.from(tabId, 'latin1'), h = Buffer.alloc(HEADER + id.length);
    h[0] = kind; h.writeUInt32BE(ep, 1); h.writeUInt32BE(fid, 5); h.writeUInt32BE(seq >>> 0, 9); h.writeUInt32BE(sid, 13); h[17] = id.length; id.copy(h, HEADER);
    return Buffer.concat([h, jpeg]);
  };
  function dropPend(tabId, cn = conn) { const e = cn?.pend.get(tabId); if (e) { cn.pend.delete(tabId); cn.pendBytes -= e.n; } }
  function pushFrame(cn, tabId, p, buf, fid) {
    const n = buf.length, b = buffered(cn);
    if (n > FRAME_HIGH) { if (b === 0) { rawSend(cn, buf); p.sent = fid; stats.framesSent++; dropPend(tabId, cn); } else stats.framesSkipped++; return; } // a big frame waits for nothing
    if (b + n <= FRAME_HIGH) { rawSend(cn, buf); p.sent = fid; stats.framesSent++; dropPend(tabId, cn); return; }
    const had = cn.pend.get(tabId); dropPend(tabId, cn);
    if (cn.pendBytes + n > PENDING_MAX) { stats.framesSkipped++; return; }
    if (had) stats.framesSkipped++;
    cn.pend.set(tabId, { buf, n, fid, ep: p.ep }); cn.pendBytes += n;
  }
  function flush(cn) {
    for (const [tabId, e] of [...cn.pend]) {
      const p = cn.pub.get(tabId);
      if (!p?.published || p.blocked || p.ep !== e.ep || e.fid <= p.sent) { dropPend(tabId, cn); continue; }
      if (buffered(cn) + e.n <= FRAME_HIGH) { dropPend(tabId, cn); rawSend(cn, e.buf); p.sent = e.fid; stats.framesSent++; }
    }
  }

  // ---- snapshot and base ------------------------------------------------------------------------------------------
  function project(cn) {
    const tabs = [];
    for (const [id, p] of cn.pub) if (p.published && st.tabs.has(id)) tabs.push(record(id, p));
    let rows = [];
    for (const r of st.eventRows()) {
      const p = cn.pub.get(r.tabId); if (!p?.published || p.blocked) continue; // history of a blocked tab is left out
      let ev; try { ev = JSON.parse(r.t).ev; } catch { continue; }
      const row = { tabId: r.tabId, ep: r.meta?.conn === cn.id ? r.meta.ep : p.ep, ev };
      if (Buffer.byteLength(JSON.stringify(row)) > EVENT_CAP) continue; // the same limit as a delta
      rows.push(row);
    }
    rows = rows.slice(-MAX_ROWS);
    return { tabs, rows };
  }
  const fit = (head, tabs, rows) => {
    while (rows.length && Buffer.byteLength(JSON.stringify({ ...head, tabs, events: rows })) > SNAP_MAX) rows = rows.slice(Math.ceil(rows.length / 8)); // oldest rows first
    return rows;
  };
  function sendBase(cn, cb) {
    for (const [id] of st.tabs) { const p = entry(cn, id); if (published(cn) < MAX_TABS) p.published = true; }
    const { tabs, rows } = project(cn);
    return sendText(cn, { t: 'base', n: 0, tabs, events: fit({ t: 'base', n: 0 }, tabs, rows) }, SNAP_MAX, cb);
  }
  function answerSync(cn, sid) {
    const { tabs, rows } = project(cn);
    const snap = { t: 'snapshot', sid, n: cn.n, tabs, events: fit({ t: 'snapshot', sid, n: cn.n }, tabs, rows) };
    if (!sendText(cn, snap, SNAP_MAX)) return;
    for (const [id, p] of cn.pub) {
      const l = cn.last.get(id);
      if (cn.lost) return;
      if (!p.published || p.blocked || !l || l.token.conn !== cn.id || l.token.ep !== p.ep) continue; // only a current cast
      const size = l.jpeg.length + HEADER + id.length;
      if (buffered(cn) + size > FRAME_HIGH) continue; // optional: a frame that does not fit the remaining budget is skipped
      rawSend(cn, frameBuf(2, p.ep, l.fid, l.seq, sid, id, l.jpeg));
    }
    sendText(cn, { t: 'sync-end', sid }, 256);
  }

  // ---- wire in ----------------------------------------------------------------------------------------------------
  function onMessage(cn, data, isBinary) {
    if (cn.lost || conn !== cn) return;
    if (!cn.based) { cn.hold.push([data, isBinary]); return; } // until the base write completed: nothing is answered
    cn.seen = Date.now();
    if (isBinary) return hubBad(cn);
    let m; try { m = JSON.parse(data.toString('utf8')); } catch { return hubBad(cn); }
    const bad = () => hubBad(cn);
    if (!m || typeof m !== 'object' || Array.isArray(m)) return bad();
    switch (m.t) {
      case 'viewers': if (!exact(m, ['t', 'n']) || !Number.isInteger(m.n) || m.n < 0 || m.n > 2 ** 31) return bad(); return setViewers(m.n);
      case 'sync': if (!exact(m, ['t', 'sid']) || !isEp(m.sid) || m.sid < 1) return bad(); return answerSync(cn, m.sid);
      case 'leave': if (!exact(m, ['t', 'viewer']) || typeof m.viewer !== 'string' || !VID.test(m.viewer)) return bad(); cn.viewers.delete(m.viewer); return control.revokeViewer(cn, m.viewer);
      case 'take': {
        if (!exact(m, ['t', 'viewer', 'rq', 'tabId', 'ep'], ['w', 'h']) || typeof m.viewer !== 'string' || !VID.test(m.viewer) || !rqOk(m.rq) || typeof m.tabId !== 'string' || !TAB_ID.test(m.tabId) || !isEp(m.ep)) return bad();
        const size = parseTakeSize(m); if (!size) return bad();
        cn.viewers.add(m.viewer);
        return void control.take(cn, { viewer: m.viewer, rq: m.rq, tabId: m.tabId, ep: m.ep, ...size }).catch(() => {});
      }
      case 'release':
        if (!exact(m, ['t', 'viewer', 'rq', 'tabId', 'lease']) || typeof m.viewer !== 'string' || !VID.test(m.viewer) || !rqOk(m.rq) || typeof m.tabId !== 'string' || !TAB_ID.test(m.tabId) || !isEp(m.lease)) return bad();
        return void control.release(cn, m).catch(() => {});
      case 'input':
        if (!exact(m, ['t', 'viewer', 'lease', 'i']) || typeof m.viewer !== 'string' || !VID.test(m.viewer) || !isEp(m.lease) || !checkRelayInput(m.i)) return bad();
        return control.input(cn, m);
      case 'bye':
        if (!exact(m, ['t', 'reason']) || !BYE.has(m.reason)) return bad();
        if (m.reason === 'stop') { cn.byeStop = true; loss(cn, 'stop'); }
        return;
      default: return bad();
    }
  }
  function hubBad(cn) {
    if (cn.lost) return; stats.hubErrors++;
    try { cn.ws.close(1002); } catch {}
    loss(cn, 'hub-bad');
  }

  // ---- loss and states --------------------------------------------------------------------------------------------
  function logOnly(why, quiet) {
    if (state === 'log-only') { if (rejoining && why !== 'stopped') endRejoin(why); return; } // a final cause ends the wait
    loopId++; attemptAbort?.abort();
    const wait = why === 'stopped' && !closed;
    if (wait) startRejoin(); // before the state change: a state listener already sees `hub.waiting`
    setState('log-only');
    if (viewersN) setViewers(0);
    for (const w of [...waiters]) w();
    if (wait) { if (!quiet) console.error('[e2ebot] e2ebot UI stopped; this run keeps only its JSONL log until an e2ebot UI starts again'); return; }
    if (!quiet) console.error(`[e2ebot] e2ebot UI ${why}; this run keeps only its JSONL log`);
  }
  function endRejoin(why) { rejoining = false; console.error(`[e2ebot] e2ebot UI ${why}; this run keeps only its JSONL log`); }
  /** After a deliberate stop: never start a hub, but join the next one that someone else starts (the hub record names a generation that is not stopped). */
  async function startRejoin() {
    rejoining = true;
    if (rejoinLoop) return; // the one loop that runs goes on (it loops while `rejoining`)
    const me = rejoinLoop = ++rejoinSeq;
    try {
      while (rejoining && rejoinLoop === me && !closed) {
        await sleep(T.rejoinMs);
        if (!rejoining || rejoinLoop !== me || closed) return;
        const info = readHubInfo(realDir), stopped = readStoppedStrict(realDir);
        if (!info || !stopped || stopped.has(info.generation)) continue; // unreadable or stopped: no attempt (fail closed)
        await attempt(loopId);
      }
    } finally { if (rejoinLoop === me) rejoinLoop = 0; }
  }
  /** The frame teardown shared by loss and close: pending and last frames, run-state frames and view maps. */
  function dropFrames(cn) { cn.pend.clear(); cn.pendBytes = 0; cn.last.clear(); st.clearFrames(); }
  /** The one terminal handler of a connection (idempotent). */
  function loss(cn, cause, code) {
    if (cn.lost) return; cn.lost = true; cn.why = { cause, code };
    clearInterval(cn.ping); clearInterval(cn.flusher); clearInterval(cn.watch);
    const wasCurrent = conn === cn;
    try { cn.ws.terminate(); } catch {}
    if (!wasCurrent) return;
    conn = null; dropFrames(cn);
    setViewers(0);
    cleanup = control.revokeAll('lost').catch(() => {});
    if (cn.based || lostGen === null) lostGen = cn.generation; // a failed base to a new generation never replaces the generation that was really lost
    if (closed) return;
    if (rejoining) { if (code === 4400 || code === 4413) endRejoin(`rejected a message (${code})`); return; } // a failed adoption while waiting: stay log-only, never spawn
    if (cn.byeStop || cause === 'stop' || readStopped(realDir).has(lostGen)) return logOnly('stopped');
    if (code === 4400 || code === 4413) return logOnly(`rejected a message (${code})`);
    setState('connecting');
    log('e2ebot UI lost; reconnecting (the JSONL log goes on)');
    // 4010 (the hub closed it for a new base), counter exhaustion and a text backlog rediscover at once; every other loss backs off (spec 1.2).
    drive(code === 4010 || cause === 'counter' || cause === 'backlog' ? 0 : T.backoffMs);
  }

  // ---- connect and the retry loop ---------------------------------------------------------------------------------
  const child = { outstanding: false, graceUntil: 0, onExit: null, procs: new Set() };
  function startHub(replaces) {
    child.outstanding = true;
    const args = [BIN, '__hub-serve', '--state-dir', realDir, ...(replaces ? ['--replaces', replaces] : [])];
    let p;
    try { p = (_spawn ?? spawn)(process.execPath, args, { detached: true, stdio: 'ignore', windowsHide: true }); } catch { child.outstanding = false; return; }
    const onErr = () => { child.outstanding = false; child.procs.delete(p); }; // harmless: a spawn error is never uncaught
    p.on('error', onErr); p.once?.('spawn', () => p.off?.('error', onErr)); p.unref?.();
    const onExit = code => {
      child.procs.delete(p); child.outstanding = false;
      if (closed) return;
      if (code === 76) logOnly('stopped');
      else if (code === 75) child.graceUntil = Date.now() + T.graceMs; // the holder is a winner or an old hub that closes
    };
    p.on('exit', onExit); child.procs.add(p); p._onExit = onExit;
  }
  // A connection that ended during its own adoption: the driver (not loss()) applies the cause-specific delay and does not spawn before it.
  const delayOf = w => (w?.code === 4010 || w?.cause === 'counter' || w?.cause === 'backlog' ? 0 : T.backoffMs);
  const failed = cn => (cn.why ? { after: delayOf(cn.why) } : false);
  async function attempt(id) {
    const ac = attemptAbort = new AbortController();
    let cn = null; const early = []; // messages that arrive in the same read as the auth answer wait for the connection
    try {
      const r = await connectHub({ dir: realDir, role: 'run', path: '/run', signal: ac.signal, onMessage: (d, b) => (cn ? onMessage(cn, d, b) : early.push([d, b])) });
      if (closed || loopId !== id || attemptAbort !== ac || ac.signal.aborted) { r.ws.terminate(); return false; } // not current any more
      if (readStopped(realDir).has(r.info.generation)) { r.ws.terminate(); logOnly('stopped'); return false; } // decided by the hub reached; in the wait it stays quiet
      cn = adopt(r);
      const based = await cn.wrote;
      if (!based) { // a failed adoption (loss() ran): a queued `bye stop` still stops this run
        if (!closed && (early.some(([d, b]) => !b && isByeStop(d)) || cn.hold.some(([d, b]) => !b && isByeStop(d)))) logOnly('stopped');
        return failed(cn);
      }
      for (const [d, b] of [...early.splice(0), ...cn.hold.splice(0)]) onMessage(cn, d, b);
      return cn.lost ? failed(cn) : true; // a terminal message that came with the proof ended this connection: the active driver gets its cause
    } catch (e) {
      if (e instanceof HubProtoError) { const [a, b] = e.serverRange ?? ['?', '?']; logOnly(`speaks protocol ${a}-${b}, this run ${HUB_RANGE[0]}-${HUB_RANGE[1]}`); }
      return false;
    }
  }
  function adopt({ ws, conn: wire, info, proto }) {
    const cn = { ws, wire, info, generation: info.generation, n: 0, pub: new Map(), last: new Map(), pend: new Map(), pendBytes: 0, lease: 0, id: ++connSeq, viewers: new Set(), order: 0, ready: false, lost: false, based: false, hold: [], seen: Date.now(), byeStop: false };
    conn = cn; if (T0.keepConn) lastCn = cn; setViewers(0);
    ws.on('close', code => loss(cn, 'close', code)); ws.on('error', () => loss(cn, 'error'));
    ws.on('ping', () => { cn.seen = Date.now(); }); ws.on('pong', () => { cn.seen = Date.now(); });
    cn.ping = setInterval(() => { try { ws.ping(); } catch {} }, T.pingMs); cn.ping.unref?.();
    cn.watch = setInterval(() => { if (Date.now() - cn.seen > T.watchdogMs) loss(cn, 'watchdog'); }, Math.max(50, Math.min(1000, T.watchdogMs / 4))); cn.watch.unref?.();
    cn.flusher = setInterval(() => flush(cn), 100); cn.flusher.unref?.();
    const hello = { t: 'run', runId, label: cutJson(label, 256), interactive };
    if (proto >= 2) hello.group = groupId; // an older hub (protocol 1) takes no group
    rawSend(cn, JSON.stringify(hello));
    cn.ready = true;
    T0.beforeBase?.(cn); // test hook
    // The adoption commits only when the base write completed (its callback): a failed write leaves the lost generation (and its stop marker) in force.
    cn.wrote = new Promise(res => { if (!sendBase(cn, err => res(!err)) || cn.lost) { loss(cn, 'base'); res(false); } }).then(ok => {
      if (!ok || cn.lost || conn !== cn) { loss(cn, 'base'); return false; }
      cn.based = true; lostGen = null; rejoining = false; drive.backoff = 0;
      log(`connected to the e2ebot hub on 127.0.0.1:${info.port} as "${String(label).slice(0, 80)}" (${runId})`);
      setState('connected');
      return true;
    });
    return cn;
  }
  async function drive(initial = 0) {
    if (closed || (driving && driving === loopId)) return; const id = ++loopId; driving = id; let starts = 0, warned = false; // a superseded drive() never blocks a new one
    try {
      if (initial) { await sleep(initial * (1 + Math.random() * 0.25)); if (closed || loopId !== id) return; }
      for (let first = true; !closed && loopId === id && state !== 'log-only'; first = false) {
        if (lostGen && readStopped(realDir).has(lostGen)) return logOnly('stopped');
        if (child.graceUntil > Date.now() && !first) { await sleep(Math.min(T.backoffMs, child.graceUntil - Date.now())); if (closed || loopId !== id) break; }
        const r = await attempt(id); if (r === true) return;
        if (r && r.after !== undefined) { if (closed || loopId !== id || state === 'log-only') break; if (r.after) await sleep(r.after * (1 + Math.random() * 0.25)); if (closed || loopId !== id) break; continue; }
        if (closed || loopId !== id || state === 'log-only') break;
        if (starts < T.budget) {
          if (!child.outstanding && Date.now() >= child.graceUntil) { startHub(lostGen); starts++; }
        } else if (!warned) { warned = true; warn(`could not start the e2ebot UI; retrying every ${Math.round(T.slowMs / 1000)} s`); }
        const base = starts >= T.budget ? T.slowMs : Math.min(T.backoffMax, T.backoffMs * 2 ** (drive.backoff = (drive.backoff ?? 0) + 1) / 2);
        await sleep(base * (1 + Math.random() * 0.25));
      }
    } finally { if (driving === id) driving = 0; }
  }

  // ---- the tab API (same as the legacy server) --------------------------------------------------------------------
  const live = {
    runId, label, stats, interactive, transport: 'hub',
    port: null, controlUrl: null, dashboardUrl: null, origins: [], wss: null, server: null,
    get hub() { return { state, port: conn?.info?.port ?? null, generation: conn?.generation ?? null }; },
    get closed() { return closed; },
    viewers: () => viewersN,
    onViewers(cb) { viewerCbs.add(cb); return () => viewerCbs.delete(cb); },
    waitViewer(ms) {
      return new Promise(r => {
        if (viewersN > 0) return r(true);
        if (closed || state === 'log-only') return r(false);
        const t = setTimeout(() => done(false), ms), on = () => done(viewersN > 0);
        const done = v => { clearTimeout(t); waiters.delete(on); r(v); };
        t.unref?.(); on.cancel = () => done(false); waiters.add(on);
      });
    },
    onState(cb) { stateCbs.add(cb); return () => stateCbs.delete(cb); },
    /** Starts the client and resolves at once: the connection (and a hub start) goes on in the background. */
    async listen() {
      if (!ui) { logOnly('', true); return null; }
      try { realDir = trustedDir(dir ?? stateDir()); } catch (e) { logOnly(`state folder is not usable (${e.message.replace(/^e2ebot: /, '')})`); return null; }
      drive();
      return null;
    },
    newTabId: () => issued('tab'),
    newWinId: () => issued('win'),
    open(tabId, o = {}) {
      tabId = mapId(tabId); if (conn) entry(conn, tabId);
      st.open(tabId, { win: mapId(o.win, 'win'), opener: mapId(o.opener) });
    },
    update(tabId, patch) { tabId = mapId(tabId); if (conn) entry(conn, tabId); st.update(tabId, patch); },
    event(tabId, ev) { wireEvent(mapId(tabId), ev); },
    block(tabId, on, url) {
      tabId = mapId(tabId);
      if (conn && !closed && !st.gone.has(tabId)) {
        const p = entry(conn, tabId);
        if (!!on !== p.blocked) {
          if (p.ep >= U32 - 1) loss(conn, 'counter'); // an unblock would need ep 2^32-2: terminate, then reconnect
          else { p.ep++; p.blocked = !!on; dropPend(tabId); conn.last.delete(tabId); }
        }
      }
      st.block(tabId, on, url);
    },
    isBlocked: tabId => st.isBlocked(mapId(tabId)),
    /** The token a screencast of `tabId` must pass with every frame: frames of an older connection or epoch are dropped. */
    castToken(tabId) { const p = conn?.pub.get(mapId(tabId)); return p && conn ? { conn: conn.id, ep: p.ep } : null; },
    /** `token` undefined: a synchronous producer, the token is the current connection and epoch. null or old: dropped. */
    frame(tabId, buf, view, token) {
      tabId = mapId(tabId); const cn = conn;
      if (!cn?.ready || closed) return;
      const p = cn.pub.get(tabId); if (!p) return;
      if (token === undefined) token = { conn: cn.id, ep: p.ep };
      if (!token || token.conn !== cn.id || p.blocked || token.ep !== p.ep || !p.published) return;
      if (buf.length > MAX_JPEG) { stats.framesTooBig++; return; } // before caching or sending
      if (p.fid >= U32 - 1) return void loss(cn, 'counter');
      st.frame(tabId, buf, view);
      const t = st.tabs.get(tabId); if (!t?.frame) return;
      const fid = ++p.fid;
      cn.last.set(tabId, { jpeg: buf, token, fid, seq: t.seq ?? 0 });
      pushFrame(cn, tabId, p, frameBuf(1, p.ep, fid, t.seq ?? 0, 0, tabId, buf), fid);
    },
    onInput(tabId, fn) { return st.onInput(mapId(tabId), fn); },
    closeTab(tabId) { tabId = mapId(tabId); closingTab = tabId; try { st.closeTab(tabId); } finally { closingTab = null; } },
    close() {
      return closing ||= (async () => {
        closed = true; loopId++; attemptAbort?.abort(); life.abort();
        for (const t of timers) clearTimeout(t);
        for (const p of child.procs) p.off?.('exit', p._onExit);
        child.procs.clear();
        await Promise.all([cleanup, control.revokeAll('close', 2000)]); // both are bounded inside revokeAll: nothing races the post-prepare sweep
        for (const w of [...waiters]) w.cancel();
        const cn = conn;
        if (cn) {
          conn = null; clearInterval(cn.ping); clearInterval(cn.flusher); clearInterval(cn.watch); cn.lost = true; dropFrames(cn);
          await new Promise(r => {
            const t = setTimeout(r, 1000); t.unref?.();
            try { cn.ws.send(JSON.stringify({ t: 'bye', reason: 'end' }), () => { clearTimeout(t); r(); }); } catch { clearTimeout(t); r(); }
          });
          await new Promise(r => {
            const t = setTimeout(() => { try { cn.ws.terminate(); } catch {} r(); }, 1000); t.unref?.();
            cn.ws.once('close', () => { clearTimeout(t); r(); }); try { cn.ws.close(1000); } catch { clearTimeout(t); try { cn.ws.terminate(); } catch {} r(); }
          });
        }
        setViewers(0); setState('closed');
        await st.closeLog();
      })();
    },
  };
  Object.defineProperty(live, 'hub', { get: () => ({ state, port: conn?.info.port ?? null, generation: conn?.generation ?? null, waiting: state === 'log-only' && rejoining }), enumerable: true });
  live._st = st; // tests
  live._test = { lostGen: () => lostGen, procs: () => child.procs.size, lastConn: () => lastCn, timers: () => timers.size, abortListeners: () => getEventListeners(life.signal, 'abort').length };
  return live;
}
