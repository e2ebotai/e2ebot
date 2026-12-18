// The hub's relay: run data to the dashboards (viewers) and viewer input to the runs. Spec: B2b. It knows no auth: hub-ws.mjs
// calls runReady/uiReady after the handshake, message() for every later message and end() once per peer (through drop).
// The hub stamps identities and routes. The run stays authoritative for leases, input checks and snapshot content. The hub
// keeps, per tab, only the last relayed state and privacy epoch `ep`, and never forwards a frame or event of a tab that is
// blocked, closed or at another `ep` (rule d). Malformed or over-cap run text closes that run (fail closed).
import { parseUiInput, parseTakeSize, isEp, TAB_ID } from './relay-input.mjs';

const KIB = 1024, MIB = 1 << 20, U32 = 0xfffffffe, MAX_ID = 999999998; // conn and viewer ids are r<n>/v<n>, n up to 9 digits
export const RELAY_OPTS = {
  helloMs: 3000, syncMs: 5000, syncSlots: 8, blockDrainMs: 2000, flushMs: 100, frameHigh: 256 * KIB, userMax: MIB, textMax: 8 * MIB + 64 * KIB,
  runBytes: 16 * MIB, hubBytes: 64 * MIB, inputRate: 1000, uiMsgRate: 2000, uiByteRate: MIB, tombstones: 4096, cleanupMsgs: 64, cleanupBytes: 64 * KIB, retiredBatches: 2, snapMax: 4 * MIB,
};
const STATS = ['framesIn', 'framesOut', 'framesSkipped', 'framesDropped', 'framesBudget', 'pendingBytes', 'privacyDrops', 'staleReplies', 'syncDrops', 'textOut', 'uiDropped', 'drainKills', 'runErrors', 'inputsForwarded', 'inputsDropped', 'inputsThrottled', 'syncs'];
const CAP = { run: KIB, base: 4 * MIB, tab: 16 * KIB, blocked: 16 * KIB, closed: KIB, event: 16 * KIB, snapshot: 4 * MIB, 'sync-end': 256, took: KIB, released: KIB, lost: KIB, bye: 256 };
const MAX_TABS = 256, MAX_EVENTS = 300, MAX_JPEG = 4 * MIB, UI_CAP = 16 * KIB, HEADER = 18;
const WHY = new Set(['end', 'lost', 'error', 'resync', 'stop']);
// The most the hub adds to a snapshot it relays: `"run":"r999999998",` takes the place of `"sid":1,` (the shortest sid).
const SNAP_STAMP = Buffer.byteLength('"run":"r999999998",') - Buffer.byteLength('"sid":1,');
const GROUP = /^g-[0-9a-f]{16}$/, COLORS = 12;
const ID = TAB_ID, VID = /^v[0-9]{1,9}$/, RID = /^r[0-9]{1,9}$/;

const isId = s => typeof s === 'string' && ID.test(s);
const plain = o => !!o && typeof o === 'object' && !Array.isArray(o);
const keysOk = (m, req, opt = []) => plain(m) && req.every(k => Object.hasOwn(m, k)) && Object.keys(m).every(k => req.includes(k) || opt.includes(k));
const rqOk = n => Number.isInteger(n) && n >= 1 && n <= 0x7fffffff;
const short = s => typeof s === 'string' && Buffer.byteLength(s) <= 256;
class Proto extends Error { constructor(code) { super('relay protocol'); this.code = code; } }
const bad = (code = 4400) => { throw new Proto(code); };

// ---- run text schemas -------------------------------------------------------------------------------------------------
function tabRec(o) {
  if (!keysOk(o, ['tabId', 'url', 'title', 'status', 'ep'], ['win', 'opener']) || !isId(o.tabId) || typeof o.url !== 'string' || typeof o.title !== 'string' || !isEp(o.ep)
    || (o.status !== 'open' && o.status !== 'blocked') || o.ep % 2 !== (o.status === 'blocked' ? 1 : 0) || (o.win !== undefined && !isId(o.win)) || (o.opener !== undefined && !isId(o.opener))) bad();
  return o;
}
const eventRow = o => { if (!keysOk(o, ['tabId', 'ep', 'ev']) || !isId(o.tabId) || !isEp(o.ep) || !plain(o.ev)) bad(); };
function lists(m) { // tabs and events of a base or snapshot
  if (!Array.isArray(m.tabs) || !Array.isArray(m.events)) bad();
  if (m.tabs.length > MAX_TABS || m.events.length > MAX_EVENTS) bad(4413);
  const ids = new Set(); for (const t of m.tabs) { tabRec(t); if (ids.has(t.tabId)) bad(); ids.add(t.tabId); }
  m.events.forEach(eventRow);
}

/** A TypeError when one maximum stamped snapshot plus one viewer's cleanup reserve cannot fit in the text room of a socket. */
export function checkRelayLimits(opts = {}) {
  const o = { ...RELAY_OPTS, ...opts };
  if (o.snapMax + SNAP_STAMP + o.cleanupBytes > o.textMax) throw new TypeError('e2ebot: hub options snapMax + snapshot stamp + cleanupBytes must fit in textMax');
}

/** @param {{ stats: object, opts?: object, drop: (c, code, why) => void, fatal?: () => void }} ctx */
export function createRelay({ stats, opts = {}, drop, fatal = () => {} }) {
  const o = { ...RELAY_OPTS, ...opts }, T = opts._test ?? {};
  for (const k of STATS) stats[k] ??= 0;
  const now = () => T.now?.() ?? performance.now();
  const buffered = c => T.buffered?.(c.ws, c.id) ?? c.ws.bufferedAmount;
  const runs = new Map(), viewers = new Map(), slots = new Map(), queue = [];
  let vSeq = 0, sidSeq = 0, active = 0, down = false, pumping = false, again = false;

  // The one terminal handler of a failed write (a throw, a callback error): the peer is dead and its relay state goes now. Idempotent.
  const fail = c => drop(c, 1011, 'lost');
  const send = (c, data, cb) => { // `failSend` (tests): 'throw' makes send throw, 'cb' makes its callback fail
    const done = err => { if (err) fail(c); cb?.(err); };
    try {
      if (typeof data === 'string') T.trace?.('send ' + c.id + ' ' + data);
      const f = T.failSend?.(c.ws, data, c.id); if (f === 'throw') throw new Error('send');
      c.ws.send(data, f ? err => done(err ?? new Error('send')) : done);
    } catch { done(new Error('send')); }
  };
  // A send whose callback matters. `holdSend` (tests) keeps the callback from firing; the test releases it through `held`.
  const sendCb = (c, data, cb) => { const held = T.holdSend?.(c.ws, data, c.id); send(c, data, err => { if (!held) cb(err); else (T.held ??= []).push(() => cb(err)); }); };
  const bucket = (cap, rate) => ({ cap, rate, tokens: cap, at: now() });
  function spend(b, n) {
    const t = now(); b.tokens = Math.min(b.cap, b.tokens + (t - b.at) * b.rate / 1000); b.at = t;
    if (b.tokens < n) return false;
    b.tokens -= n; return true;
  }

  // ---- to the dashboards ----
  // Text is never skipped: a viewer that cannot take it is ended. `drain`: blocked/closed must be written within blockDrainMs.
  // A failed write ends the viewer (send), so a marker is never counted as delivered. `done` runs once the write finished well.
  // While a sync of this viewer is outstanding, the room of one maximum stamped snapshot stays reserved: other text must leave it free.
  function uiText(v, s, drain, done, snap) {
    const c = v.c;
    if (c.dead || v.gone) return false;
    if (buffered(c) + Buffer.byteLength(s) + (!snap && v.syncing?.state === 'sent' ? snapFull : 0) > o.textMax) { stats.uiDropped++; drop(c, 4408, 'backlog'); return false; }
    stats.textOut++;
    if (!drain && !done) { send(c, s); return true; }
    let t; if (drain) { t = setTimeout(() => { v.timers.delete(t); stats.drainKills++; drop(c, 4408, 'drain'); }, o.blockDrainMs); t.unref(); v.timers.add(t); }
    sendCb(c, s, err => { if (t) { clearTimeout(t); v.timers.delete(t); } if (!err) done?.(); });
    return true;
  }
  // A send can end this viewer or the run itself (reentrant): the links are checked again before every send.
  const fan = (r, s, drain) => { for (const l of [...r.links.values()]) { if (r.gone) return; if (l.live && r.links.get(l.v) === l) uiText(l.v, s, drain); } };
  const info = r => ({ run: r.id, runId: r.runId, label: r.label, interactive: r.interactive, color: r.color, group: r.group });
  // One color per group (one test): the lowest index no live group uses; all in use: the number of live groups modulo the palette.
  const groups = new Map(); // group key -> { color, n }
  function joinGroup(r, id) {
    const key = id === undefined ? 'c:' + r.id : 'g:' + id; // a hello without a group (an older run) is its own group
    let g = groups.get(key);
    if (!g) {
      const used = new Set([...groups.values()].map(x => x.color));
      let color = 0; while (color < COLORS && used.has(color)) color++;
      g = { color: color < COLORS ? color : groups.size % COLORS, n: 0 }; groups.set(key, g);
    }
    g.n++; r.gkey = key; r.color = g.color; r.group = id ?? r.id;
  }
  function leaveGroup(r) {
    const key = r.gkey, g = key && groups.get(key); r.gkey = null; if (!g) return;
    if (--g.n <= 0) groups.delete(key);
  }

  // ---- pending frames ----
  function pendDel(l, tabId) {
    const e = l.pend.get(tabId); if (!e) return;
    l.pend.delete(tabId); l.r.pb -= e.n; stats.pendingBytes -= e.n;
  }
  const purge = (r, tabId) => { for (const l of r.links.values()) pendDel(l, tabId); };
  const room = (c, n) => { const b = buffered(c); return n > o.frameHigh ? b === 0 : b + n <= o.frameHigh; }; // a big frame only on an empty socket
  function out(l, tabId, e) { send(l.v.c, e.buf); stats.framesOut++; l.sent.set(tabId, e.fid); }
  function offer(l, tabId, e) {
    if (l.v.c.dead) return;
    if (room(l.v.c, e.n)) { pendDel(l, tabId); return out(l, tabId, e); }
    if (e.n > o.frameHigh) { stats.framesSkipped++; return; } // a big frame waits for nothing: the next one is sent on an empty socket
    const had = l.pend.has(tabId); pendDel(l, tabId); // the older entry never stays stale
    if (l.r.pb + e.n > o.runBytes || stats.pendingBytes + e.n > o.hubBytes) { stats.framesBudget++; return; }
    if (had) stats.framesSkipped++;
    l.pend.set(tabId, e); l.r.pb += e.n; stats.pendingBytes += e.n;
  }
  function flush() {
    for (const v of [...viewers.values()]) for (const l of [...v.links.values()]) {
      for (const [tabId, e] of [...l.pend]) {
        if (v.c.dead || v.gone || l.r.gone) break;
        const t = l.r.tabs.get(tabId);
        if (!t || t.blocked || t.ep !== e.ep) { pendDel(l, tabId); stats.privacyDrops++; continue; }
        if (e.fid <= (l.sent.get(tabId) ?? 0)) { pendDel(l, tabId); stats.framesDropped++; continue; }
        if (room(v.c, e.n)) { pendDel(l, tabId); out(l, tabId, e); }
      }
    }
    if (queue.length) pump(); // a dashboard whose last snapshot drained opens its gate
  }
  const flusher = setInterval(flush, o.flushMs); flusher.unref();
  const uiFrame = (r, ep, seq, tabId, jpeg) => {
    const rb = Buffer.from(r.id), tb = Buffer.from(tabId), h = Buffer.alloc(3 + rb.length + 8 + tb.length);
    let p = 0; h[p++] = 3; h[p++] = rb.length; p += rb.copy(h, p); h.writeUInt32BE(ep, p); h.writeUInt32BE(seq, p + 4); p += 8; h[p++] = tb.length; tb.copy(h, p);
    return Buffer.concat([h, jpeg]);
  };

  // ---- to the runs ----
  // kind: 'user' (throttleable input: dropped past userMax), 'cleanup' (release, key up, mouse up: capped per viewer in flight), 'control'.
  // A viewer's own cap is checked first. The writes of a departed viewer that are still pending stay charged on that run (`r.det`):
  // one aggregate over all departed sessions, capped like one viewer, with each session's share (`keys`) kept until its callbacks settle.
  // While a session's share fills the cap, the same session's new cleanup writes are dropped. Another session is never refused for them.
  function toRun(r, obj, kind, v) {
    const c = r.c; if (c.dead || down) return false; // once the hub is stopping nothing goes to a run but the bye of hub-ws
    const s = JSON.stringify(obj), n = Buffer.byteLength(s);
    if (kind === 'cleanup') {
      if (v.cm + 1 > o.cleanupMsgs || v.cb + n > o.cleanupBytes) { drop(v.c, 4429, 'cleanup'); return false; }
      const d = r.det.keys.get(v.key); if (d && (d.m + v.cm + 1 > o.cleanupMsgs || d.b + v.cb + n > o.cleanupBytes)) return false;
    }
    const b = buffered(c);
    if (kind === 'user') { if (b + n >= o.userMax) return false; }
    else if (b + n > o.textMax) { stats.runErrors++; drop(c, 4408, 'error'); return false; }
    if (kind !== 'cleanup') { send(c, s); return true; }
    const w = { v, r, n, det: false, done: false }; v.cm++; v.cb += n; v.pw.add(w);
    sendCb(c, s, () => settle(w));
    return true;
  }
  function settle(w) {
    if (w.done) return; w.done = true;
    if (!w.det) { w.v.cm--; w.v.cb -= w.n; w.v.pw.delete(w); return; }
    const D = w.r.det; if (w.r.gone) return;
    D.m--; D.b -= w.n; const d = D.keys.get(w.v.key); if (!d) return;
    d.m--; d.b -= w.n; if (d.m <= 0) D.keys.delete(w.v.key);
  }
  function detach(v) { // the viewer is gone: its pending cleanup writes move to the run's departed charge
    for (const w of [...v.pw]) {
      v.pw.delete(w); if (w.done || w.r.gone) continue;
      const D = w.r.det; // over the aggregate cap the write stays in flight but is not charged: never close the run for it
      if (D.m + 1 > o.cleanupMsgs || D.b + w.n > o.cleanupBytes) { w.done = true; continue; }
      w.det = true; D.m++; D.b += w.n; const d = D.keys.get(v.key) ?? { m: 0, b: 0 }; d.m++; d.b += w.n; D.keys.set(v.key, d);
    }
  }
  function sendViewers(r) {
    if (!r.hello || r.nViewers === viewers.size) return;
    r.nViewers = viewers.size; toRun(r, { t: 'viewers', n: viewers.size }, 'control');
  }

  // ---- sync slots: queued -> sent -> receiving -> retired; at most syncSlots sent/receiving hub-wide, one per viewer ----
  // A viewer takes the next sync only when its last snapshot is written and its socket has room for one maximum snapshot.
  const snapFull = o.snapMax + SNAP_STAMP; // the largest stamped snapshot (checkRelayLimits makes sure it fits in textMax)
  const snapOpen = v => !v.snapBusy && buffered(v.c) + snapFull <= o.textMax;
  const alive = s => !s.r.gone && !s.v.gone && !s.r.c.dead && !s.v.c.dead;
  function pump() {
    if (down) return;
    if (pumping) { again = true; return; }
    pumping = true;
    try {
      do {
        again = false;
        for (const s of [...queue]) {
          if (down || active >= o.syncSlots) break;
          if (s.state === 'queued' && !s.v.syncing && alive(s) && snapOpen(s.v)) start(s);
        }
      } while (again);
    } finally { pumping = false; }
  }
  function start(s) {
    if (sidSeq >= U32) return fatal();
    queue.splice(queue.indexOf(s), 1);
    s.sid = ++sidSeq; s.state = 'sent'; active++; s.v.syncing = s; slots.set(s.sid, s); stats.syncs++;
    s.timer = setTimeout(() => { // the run owes snapshot, frames and sync-end in one step
      if (s.state === 'done' || s.r.gone) return; // a dead peer: nothing to do
      if (s.orphan || s.v.gone) return retire(s);
      stats.runErrors++; drop(s.r.c, 4408, 'error');
    }, o.syncMs); s.timer.unref();
    toRun(s.r, { t: 'sync', sid: s.sid }, 'control');
  }
  function retire(s, quiet) { // quiet: a teardown retires several and pumps once, after its state is gone
    if (s.state === 'done') return;
    const was = s.state; s.state = 'done'; clearTimeout(s.timer);
    if (was === 'queued') queue.splice(queue.indexOf(s), 1);
    else { active--; slots.delete(s.sid); if (s.v.syncing === s) s.v.syncing = null; }
    s.r.slots.delete(s); s.r.orphans.delete(s); s.v.slots.delete(s);
    if (s.l.slot === s) s.l.slot = null;
    if (!quiet) pump();
  }
  function orphan(s) { // its viewer left: still charged until sync-end or deadline, output discarded
    s.orphan = true; s.v.syncing = null; s.r.orphans.add(s);
    while (s.r.orphans.size > o.retiredBatches) retire(s.r.orphans.values().next().value, true); // abandoned: its sid is forgotten
  }
  function link(r, v) {
    if (down || r.gone || v.gone) return;
    const l = { r, v, live: false, pend: new Map(), admit: new Map(), sent: new Map(), slot: null };
    const s = { l, r, v, state: 'queued', sid: 0, k2: new Set(), timer: null, orphan: false };
    l.slot = s; r.links.set(v, l); v.links.set(r, l); r.slots.add(s); v.slots.add(s); queue.push(s);
  }

  // ---- run side ----
  function runReady(c) {
    if (down) return;
    const r = { id: c.conn, c, hello: false, based: false, last: 0, tabs: new Map(), tomb: new Set(), links: new Map(), slots: new Set(), orphans: new Set(), pb: 0, nViewers: -1, gone: false, det: { m: 0, b: 0, keys: new Map() } };
    c.run = r; c.id = c.conn; runs.set(r.id, r);
    r.timer = setTimeout(() => { if (!r.based) { stats.runErrors++; drop(c, 4408, 'error'); } }, o.helloMs); r.timer.unref(); // no base in time
  }
  function endRun(r, why) {
    if (r.gone) return; r.gone = true; clearTimeout(r.timer); runs.delete(r.id); leaveGroup(r);
    for (const s of [...r.slots]) retire(s, true);
    for (const [v, l] of [...r.links]) { for (const t of [...l.pend.keys()]) pendDel(l, t); v.links.delete(r); }
    r.links.clear();
    if (r.based) {
      const msg = JSON.stringify({ t: 'run-removed', run: r.id, why: WHY.has(why) ? why : 'lost' });
      for (const v of [...viewers.values()]) if (v.seen.delete(r)) uiText(v, msg);
    }
    pump(); // after the state is gone: the freed slots go to the others
  }
  function runMessage(c, data, isBinary) {
    const r = c.run; if (!r || r.gone) return;
    try {
      if (isBinary) return runFrame(r, data);
      if (data.length > CAP.base) bad(4413);
      let m; try { m = JSON.parse(data.toString('utf8')); } catch { bad(); }
      if (!plain(m) || typeof m.t !== 'string' || !Object.hasOwn(CAP, m.t)) bad();
      if (data.length > (m.t === 'snapshot' ? o.snapMax : CAP[m.t])) bad(4413);
      if (m.t === 'bye') { if (!keysOk(m, ['t', 'reason']) || m.reason !== 'end') bad(); return drop(c, 1000, 'end'); }
      if (m.t === 'run') return runHello(r, m);
      if (!r.hello) bad();
      if (m.t === 'base') return runBase(r, m);
      if (!r.based || !Object.hasOwn(runText, m.t)) bad();
      runText[m.t](r, m);
    } catch (e) {
      if (!(e instanceof Proto)) throw e;
      if (e.code !== 4010) stats.runErrors++;
      drop(c, e.code, e.code === 4010 ? 'resync' : 'error'); // 4010: B3 reconnects with a fresh base
    }
  }
  function runHello(r, m) {
    // `group` only on a protocol-2 connection; anything else (a wrong key set, a bad id) ends the run.
    if (r.hello || !keysOk(m, ['t', 'runId', 'label', 'interactive'], r.c.proto >= 2 ? ['group'] : []) || !isId(m.runId) || typeof m.label !== 'string' || typeof m.interactive !== 'boolean') bad();
    if (m.group !== undefined && (typeof m.group !== 'string' || !GROUP.test(m.group))) bad();
    if (Buffer.byteLength(m.label) > 256) bad(4413);
    joinGroup(r, m.group);
    r.hello = true; r.runId = m.runId; r.label = m.label; r.interactive = m.interactive; sendViewers(r);
  }
  function runBase(r, m) {
    if (r.based || !keysOk(m, ['t', 'n', 'tabs', 'events']) || m.n !== 0) bad();
    lists(m);
    for (const t of m.tabs) r.tabs.set(t.tabId, { blocked: t.status === 'blocked', ep: t.ep });
    r.based = true; clearTimeout(r.timer);
    const msg = JSON.stringify({ t: 'run-added', ...info(r) });
    for (const v of [...viewers.values()]) { // a send can end the viewer or this run: both are checked again each time
      if (r.gone) break;
      if (v.gone) continue;
      v.seen.add(r); uiText(v, msg);
      if (!v.gone && !r.gone) link(r, v);
    }
    pump();
  }
  // Deltas carry n = last + 1. Table rules: a new id enters open at an even ep or blocked at an odd one, ep never goes down.
  const next = (r, m) => { if (!isEp(m.n) || m.n !== r.last + 1) bad(); };
  function publish(r, id, blocked, ep) {
    if (r.tomb.has(id)) bad();
    const cur = r.tabs.get(id);
    if (!cur) { if (r.tabs.size >= MAX_TABS) bad(4413); }
    else if (cur.blocked === blocked ? ep !== cur.ep : ep <= cur.ep) bad();
    r.tabs.set(id, { blocked, ep });
  }
  const runText = {
    tab(r, m) {
      if (!keysOk(m, ['t', 'n', 'tab'])) bad();
      next(r, m); const t = tabRec(m.tab); if (t.status !== 'open') bad();
      publish(r, t.tabId, false, t.ep); r.last = m.n; fan(r, JSON.stringify({ ...m, run: r.id }));
    },
    blocked(r, m) {
      if (!keysOk(m, ['t', 'n', 'tabId', 'url', 'ep'], ['win', 'opener']) || !isId(m.tabId) || typeof m.url !== 'string' || !isEp(m.ep) || m.ep % 2 !== 1 || (m.win !== undefined && !isId(m.win)) || (m.opener !== undefined && !isId(m.opener))) bad();
      next(r, m); publish(r, m.tabId, true, m.ep); r.last = m.n;
      purge(r, m.tabId); fan(r, JSON.stringify({ ...m, run: r.id }), true);
    },
    closed(r, m) {
      if (!keysOk(m, ['t', 'n', 'tabId']) || !isId(m.tabId)) bad();
      next(r, m); if (!r.tabs.has(m.tabId)) bad(); // never published, or already closed
      r.last = m.n; r.tabs.delete(m.tabId); r.tomb.add(m.tabId); purge(r, m.tabId);
      if (r.tomb.size > o.tombstones) bad(4010); // B3 reconnects with a fresh base
      fan(r, JSON.stringify({ ...m, run: r.id }), true);
    },
    event(r, m) {
      if (!keysOk(m, ['t', 'n', 'tabId', 'ep', 'ev']) || !isId(m.tabId) || !isEp(m.ep) || !plain(m.ev)) bad();
      next(r, m); const t = r.tabs.get(m.tabId); if (!t) bad(); // unpublished or closed id
      r.last = m.n;
      if (t.blocked || t.ep !== m.ep) { stats.privacyDrops++; return; } // a send-time race on the run's side
      fan(r, JSON.stringify({ ...m, run: r.id }));
    },
    snapshot(r, m) {
      if (!keysOk(m, ['t', 'sid', 'n', 'tabs', 'events']) || !isEp(m.sid) || !isEp(m.n)) bad();
      lists(m);
      const msg = JSON.stringify({ t: 'snapshot', run: r.id, n: m.n, tabs: m.tabs, events: m.events });
      if (Buffer.byteLength(msg) > snapFull) bad(4413); // re-serializing grew it past the stamped maximum (for example 1e20): fail closed
      const s = slots.get(m.sid);
      if (!s || s.r !== r || s.state !== 'sent') { stats.syncDrops++; return; }
      if (m.n !== r.last) bad();
      s.state = 'receiving';
      if (s.orphan || s.v.gone) return;
      s.l.live = true; s.v.snapBusy = true; // the gate opens when this write is done
      uiText(s.v, msg, false, () => { s.v.snapBusy = false; pump(); }, true);
    },
    'sync-end'(r, m) {
      if (!keysOk(m, ['t', 'sid']) || !isEp(m.sid)) bad();
      const s = slots.get(m.sid);
      if (!s || s.r !== r) { stats.syncDrops++; return; }
      if (s.state === 'sent') bad(); // sync-end without a snapshot
      retire(s);
    },
    took: (r, m) => reply(r, m, 'take-reply', ['t', 'viewer', 'rq', 'tabId', 'ok'], ['lease', 'why']),
    released: (r, m) => reply(r, m, 'release-reply', ['t', 'viewer', 'rq', 'tabId', 'lease', 'ok'], ['why']),
    lost: (r, m) => reply(r, m, 'lost', ['t', 'viewer', 'tabId', 'lease', 'why'], []),
  };
  // took/released/lost: only to the named viewer, only while it is live for this run and the tab is open. Never fatal.
  function reply(r, m, t, req, opt) {
    if (!keysOk(m, req, opt) || typeof m.viewer !== 'string' || !VID.test(m.viewer) || !isId(m.tabId) || (m.rq !== undefined && !rqOk(m.rq)) || (m.lease !== undefined && !isEp(m.lease))
      || (m.ok !== undefined && typeof m.ok !== 'boolean') || (typeof m.why === 'string' ? !short(m.why) : m.why !== undefined && t !== 'lost') || (t === 'lost' && typeof m.why !== 'string')) bad();
    const v = viewers.get(m.viewer), tab = r.tabs.get(m.tabId), l = v && r.links.get(v);
    if (!tab || tab.blocked || !l?.live) { stats.staleReplies++; return; }
    const { viewer, ...rest } = m;
    uiText(v, JSON.stringify({ ...rest, t, run: r.id }));
    return viewer;
  }
  function runFrame(r, d) { // [kind u8][ep u32][fid u32][seq u32][sid u32][L u8][tabId][JPEG]
    if (!r.based || d.length < HEADER + 2) bad();
    const kind = d[0], ep = d.readUInt32BE(1), fid = d.readUInt32BE(5), seq = d.readUInt32BE(9), sid = d.readUInt32BE(13), L = d[17];
    if ((kind !== 1 && kind !== 2) || ep > U32 || fid < 1 || fid > U32 || sid > U32 || (kind === 1) !== (sid === 0) || L < 1 || L > 64 || d.length < HEADER + L + 1) bad();
    const tabId = d.toString('latin1', HEADER, HEADER + L);
    if (!ID.test(tabId)) bad();
    const jpeg = d.subarray(HEADER + L);
    if (jpeg.length > MAX_JPEG) { stats.framesDropped++; return; }
    stats.framesIn++;
    let targets;
    if (kind === 1) targets = [...r.links.values()].filter(l => l.live);
    else {
      const s = slots.get(sid);
      if (!s || s.r !== r || s.state !== 'receiving' || s.k2.has(tabId)) { stats.syncDrops++; return; }
      if (s.orphan || s.v.gone) return; // output nobody waits for: nothing is recorded
      const t2 = r.tabs.get(tabId); // only a tab of the table at this ep is recorded, and at most one id per tab of a batch
      if (!t2 || t2.blocked || t2.ep !== ep) { stats.privacyDrops++; return; }
      if (s.k2.size >= MAX_TABS) { stats.syncDrops++; return; }
      s.k2.add(tabId); targets = [s.l];
    }
    const t = r.tabs.get(tabId);
    if (!t || t.blocked || t.ep !== ep) { stats.privacyDrops++; return; }
    let buf;
    for (const l of targets) { // a send can end a viewer and the run (reentrant): recheck before every offer
      if (r.gone) return;
      if (l.v.c.dead || l.v.gone || r.links.get(l.v) !== l) continue;
      if (fid <= (l.admit.get(tabId) ?? 0)) { stats.framesDropped++; continue; } // freshness: older than what this viewer already has
      l.admit.set(tabId, fid);
      buf ??= uiFrame(r, ep, seq, tabId, jpeg);
      offer(l, tabId, { buf, n: buf.length, ep, fid });
    }
  }

  // ---- viewer side ----
  function uiReady(c) {
    if (down) return;
    if (vSeq >= MAX_ID) return fatal();
    const v = { id: 'v' + (++vSeq), c, links: new Map(), seen: new Set(), slots: new Set(), timers: new Set(), rq: 0, syncing: null, cm: 0, cb: 0, pw: new Set(), key: c.sess ?? c, snapBusy: false, gone: false,
      msgB: bucket(o.uiMsgRate, o.uiMsgRate), byteB: bucket(o.uiByteRate, o.uiByteRate), inB: bucket(o.inputRate, o.inputRate) };
    c.viewer = v; c.id = v.id; viewers.set(v.id, v);
    const list = [...runs.values()].filter(r => r.based);
    uiText(v, JSON.stringify({ t: 'runs', list: list.map(info) }));
    for (const r of list) { if (v.gone) break; if (r.gone) continue; v.seen.add(r); link(r, v); }
    for (const r of [...runs.values()]) sendViewers(r);
    pump();
  }
  function endViewer(v) {
    if (v.gone) return; v.gone = true; viewers.delete(v.id);
    for (const t of v.timers) clearTimeout(t);
    v.timers.clear();
    for (const s of [...v.slots]) { if (s.state === 'queued') retire(s, true); else orphan(s); }
    detach(v);
    const ls = [...v.links];
    for (const [r, l] of ls) { for (const t of [...l.pend.keys()]) pendDel(l, t); r.links.delete(v); v.links.delete(r); }
    pump(); // its state is gone: the others may use what it held
    for (const [r] of ls) if (!r.gone) toRun(r, { t: 'leave', viewer: v.id }, 'control'); // may end that run: checked each time
    for (const r of [...runs.values()]) sendViewers(r);
  }
  function uiMessage(c, data, isBinary) {
    const v = c.viewer; if (!v || v.gone) return;
    if (isBinary) return drop(c, 4400, 'binary');
    if (!spend(v.msgB, 1) || !spend(v.byteB, data.length)) return drop(c, 4429, 'rate');
    if (data.length > UI_CAP) return drop(c, 4413, 'cap');
    let m; try { m = JSON.parse(data.toString('utf8')); } catch { return drop(c, 4400, 'json'); }
    const f = plain(m) && typeof m.t === 'string' && Object.hasOwn(uiText_, m.t) ? uiText_[m.t] : null; // own keys only
    if (!f || !f(v, m)) stats.inputsDropped++;
  }
  // Each handler returns true when it handled the message (forwarded, answered, or dropped on purpose and counted elsewhere).
  const target = (v, m) => { const r = typeof m.run === 'string' ? runs.get(m.run) : undefined; return r && r.based ? v.links.get(r) : undefined; };
  const refuse = (v, l, t, m, why, extra) => uiText(v, JSON.stringify({ t, run: l.r.id, rq: m.rq, tabId: m.tabId, ...extra, ok: false, why }));
  const uiText_ = {
    take(v, m) {
      if (!keysOk(m, ['t', 'run', 'rq', 'tabId', 'ep'], ['w', 'h']) || typeof m.run !== 'string' || !RID.test(m.run) || !rqOk(m.rq) || m.rq <= v.rq || !isId(m.tabId) || !isEp(m.ep)) return false;
      const size = parseTakeSize(m); if (!size) return false;
      v.rq = m.rq;
      const l = target(v, m); if (!l) return false;
      if (!l.r.interactive) return false; // today's server ignores control on a run that is not interactive
      if (!l.live) return refuse(v, l, 'take-reply', m, 'sync'), true;
      if (!spend(v.inB, 1) || !toRun(l.r, { t: 'take', viewer: v.id, rq: m.rq, tabId: m.tabId, ep: m.ep, ...size }, 'user')) return refuse(v, l, 'take-reply', m, 'busy'), true;
      stats.inputsForwarded++; return true;
    },
    release(v, m) {
      if (!keysOk(m, ['t', 'run', 'rq', 'tabId', 'lease']) || typeof m.run !== 'string' || !RID.test(m.run) || !rqOk(m.rq) || m.rq <= v.rq || !isId(m.tabId) || !isEp(m.lease)) return false;
      v.rq = m.rq;
      const l = target(v, m); if (!l || !l.r.interactive) return false;
      if (!l.live) return refuse(v, l, 'release-reply', m, 'sync', { lease: m.lease }), true;
      if (toRun(l.r, { t: 'release', viewer: v.id, rq: m.rq, tabId: m.tabId, lease: m.lease }, 'cleanup', v)) stats.inputsForwarded++;
      return true;
    },
    input(v, m) {
      if (!keysOk(m, ['t', 'run', 'lease', 'm'], ['ep']) || !isEp(m.lease) || (m.ep !== undefined && !isEp(m.ep))) return false;
      const l = target(v, m); if (!l || !l.r.interactive || !l.live) return false;
      const i = parseUiInput(m.m, m.ep); if (!i) return false;
      const up = (i.kind === 'key' || i.kind === 'mouse') && i.action === 'up'; // cleanup: never throttled
      if (!up && (!spend(v.inB, 1) || !toRun(l.r, { t: 'input', viewer: v.id, lease: m.lease, i }, 'user'))) return stats.inputsThrottled++, true;
      if (up && !toRun(l.r, { t: 'input', viewer: v.id, lease: m.lease, i }, 'cleanup', v)) return true;
      stats.inputsForwarded++; return true;
    },
  };

  return {
    runReady, uiReady,
    message: (c, data, isBinary) => { if (!down) (c.role === 'run' ? runMessage : uiMessage)(c, data, isBinary); },
    /** The one place a peer's state goes away; idempotent. */
    end(c, why) { if (c.role === 'run') { if (c.run) endRun(c.run, why); } else if (c.viewer) endViewer(c.viewer); },
    trace: s => T.trace?.(s),
    /** The hub is stopping: every run ends with "stop" (run-removed goes to the viewers), nothing is relayed afterwards. */
    stop() { down = true; clearInterval(flusher); for (const r of [...runs.values()]) endRun(r, 'stop'); }, // down first: no sync starts while the runs end
    // Test hooks, filled in on the `_test` object the test passed.
    _hooks() {
      if (!opts._test) return;
      opts._test.seedN = (conn, n) => { runs.get(conn).last = n; };
      opts._test.seedSid = n => { sidSeq = n; };
      opts._test.seedViewer = n => { vSeq = n; };
      opts._test.detCharged = conn => runs.get(conn).det.m;
      opts._test.slots = () => ({ active, slots: slots.size, queue: queue.length, k2: Math.max(0, ...[...slots.values()].map(s => s.k2.size)) });
      opts._test.inject = (viewer, run, tabId, f) => {
        const l = runs.get(run).links.get(viewers.get(viewer)), buf = uiFrame(runs.get(run), f.ep, f.seq ?? 0, tabId, f.jpeg);
        pendDel(l, tabId); l.pend.set(tabId, { buf, n: buf.length, ep: f.ep, fid: f.fid }); l.r.pb += buf.length; stats.pendingBytes += buf.length;
      };
    },
  };
}
