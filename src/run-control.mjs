// Remote input control of a run in hub mode: leases, the barrier, dispatch checks. It holds the input rules too (parseInput,
// issuedInEpoch), which live-server.mjs re-exports until the legacy path goes away. It knows no sockets: hub-client.mjs
// passes the replies and the tab facts as callbacks. An owner is an opaque holder here: { conn, viewer } in hub mode.

/**
 * Was `seq` issued in the current block epoch? `last` is the newest seq sent, `start` the first of the epoch (u32 arithmetic,
 * as the seq counter itself wraps). 0 is never issued (the counter skips it).
 * Accepted limit: an epoch longer than 2^31 frames (about 2 years at 30 fps) is not handled.
 */
export const issuedInEpoch = (seq, last, start) => seq >= 1 && ((last - start) >>> 0) < 0x80000000 && ((last - seq) >>> 0) <= ((last - start) >>> 0);

const MIN_VIEW = [320, 240], MAX_VIEW = [2560, 1600]; // device pixels of the controlled card's picture
const MOUSE_ACTIONS = new Set(['move', 'down', 'up']);
const BUTTONS = new Set(['left', 'middle', 'right', 'none']);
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

const nodeKind = ev => ev.kind === 'mouse' ? (ev.action === 'down' ? 'click' : null) : ev.kind === 'text' ? 'text' : ev.kind === 'reload' ? 'reload' : ev.kind === 'key' && ev.action === 'down' && ev.key.length > 1 ? 'key' : null;
const bounded = (p, ms) => { let t; return Promise.race([Promise.resolve(p).catch(() => false), new Promise(r => { t = setTimeout(() => r(false), ms); t.unref?.(); })]).finally(() => clearTimeout(t)); };

/**
 * @param {{ st: ReturnType<typeof import('./run-state.mjs').createRunState>, interactive: boolean, stats: object,
 *   conn: () => object | null, fact: (tabId: string) => { published: boolean, blocked: boolean, ep: number } | null,
 *   reply: (conn: object, m: object) => void, event: (tabId: string, ev: object) => void, record: (o: object) => void,
 *   present: (conn: object, viewer: string) => boolean, nextLease: (conn: object) => number }} o
 */
export function createControl({ st, interactive, stats, conn, fact, reply, event, record, present, nextLease, down = () => false }) {
  const tabsCtl = new Map(); // tabId -> { owner, lease, conn, barrier, creating }
  const ctl = tabId => { let c = tabsCtl.get(tabId); if (!c) tabsCtl.set(tabId, c = { owner: null, lease: 0, conn: null, barrier: null, creating: false }); return c; };
  const live = (c, cn, viewer, lease) => !down() && !!c.owner && c.conn === cn && c.owner === viewer && c.lease === lease && conn() === cn;
  const pendingPrepares = new Set(); // take() calls waiting for a session: a close sweeps leases only after they settled
  // The audit line of a revoked lease goes to the JSONL log even when the connection is gone (the wire filter lives in hub-client).
  const auditRelease = tabId => { if (st.tabs.has(tabId) && !st.isBlocked?.(tabId)) event(tabId, { type: 'node:input', ts: Date.now(), kind: 'release' }); };
  const nodeEvent = (tabId, kind) => { const f = fact(tabId); if (f && !f.blocked && st.tabs.has(tabId)) event(tabId, { type: 'node:input', ts: Date.now(), kind }); };

  // The cleanup round of a tab runs as its barrier; a new one waits for the running one. Resolves true when the tab is clean.
  function startBarrier(tabId) {
    const c = ctl(tabId), q = st.queues.get(tabId); if (q) q.q.length = 0;
    const prev = c.barrier;
    const call = st.capture ? st.capture(tabId) : item => st.call(tabId, item); // the handler is bound now: it is the cleanup target until this barrier ends
    const run = () => call({ kind: 'release', tabId }).then(r => r !== false, () => false);
    const b = prev ? prev.catch(() => {}).then(run) : run();
    c.barrier = b; b.catch(() => {}).finally(() => { if (c.barrier === b) c.barrier = null; });
    return b;
  }
  /** The lease of `tabId` is dead at once; the owner is told; one cleanup round starts as the barrier. */
  function revoke(tabId, why) {
    const c = tabsCtl.get(tabId);
    if (c?.owner) {
      const cn = c.conn, viewer = c.owner, lease = c.lease;
      c.owner = null; c.conn = null;
      if (cn && conn() === cn) reply(cn, { t: 'lost', viewer, tabId, lease, why });
      auditRelease(tabId);
    }
    return c?.owner === null || st.hasHandler(tabId) ? startBarrier(tabId) : Promise.resolve(true);
  }
  const why = (tabId, ep) => {
    const f = fact(tabId);
    if (!interactive) return 'interactive';
    if (!f || !f.published || !st.tabs.has(tabId) || st.gone.has(tabId)) return 'tab';
    if (f.blocked) return 'blocked';
    if (st.peek(tabId)?.unavailable || !st.hasHandler(tabId)) return 'unavailable';
    if (ep !== undefined && ep !== f.ep) return 'ep';
    return null;
  };

  /** `take {viewer, rq, tabId, ep, w?, h?}` of the current connection. */
  async function take(cn, m) {
    const { viewer, rq, tabId } = m, c = ctl(tabId);
    const no = w => reply(cn, { t: 'took', viewer, rq, tabId, ok: false, why: w });
    if (down()) return no('tab'); // closing: no new grant
    const w0 = why(tabId, m.ep); if (w0) return no(w0);
    if (c.owner && c.conn === cn && c.owner === viewer) return reply(cn, { t: 'took', viewer, rq, tabId, ok: true, lease: c.lease }); // already the holder
    if (c.owner) { revoke(tabId, 'taken'); return no('busy'); } // takeover: busy at once, the barrier runs on its own
    if (c.barrier || c.creating) return no('busy');
    c.creating = true;
    let res; const pr = st.call(tabId, { kind: 'prepare', tabId }).catch(() => 'unavailable'); pendingPrepares.add(pr);
    try { res = await pr; } finally { c.creating = false; pendingPrepares.delete(pr); }
    // Checked again after the session was created: the tab, the viewer and the connection must still be there.
    if (conn() !== cn || !present(cn, viewer)) return;
    if (down()) return no('tab');
    const w1 = res === 'ok' ? why(tabId, m.ep) : res === 'unavailable' ? 'unavailable' : 'tab';
    if (w1) return no(w1);
    if (c.owner || c.barrier) return no('busy');
    const lease = nextLease(cn); if (!lease) return;
    c.owner = viewer; c.conn = cn; c.lease = lease;
    record({ type: 'control', ts: Date.now(), viewer, lease }); nodeEvent(tabId, 'take');
    reply(cn, { t: 'took', viewer, rq, tabId, ok: true, lease });
    if (m.w) st.enqueue(tabId, { kind: 'view', tabId, w: m.w, h: m.h, alive: () => live(c, cn, viewer, lease) });
  }
  /** `release {viewer, rq, tabId, lease}`. */
  async function release(cn, m) {
    const { viewer, rq, tabId, lease } = m, c = tabsCtl.get(tabId);
    const no = w => reply(cn, { t: 'released', viewer, rq, tabId, lease, ok: false, why: w });
    const f = fact(tabId);
    if (!interactive) return no('interactive');
    if (!f || !f.published || !st.tabs.has(tabId)) return no('tab');
    if (f.blocked) return no('blocked');
    if (!c || !live(c, cn, viewer, lease)) return no('lease');
    const ep0 = f.ep;
    c.owner = null; c.conn = null; nodeEvent(tabId, 'release');
    const clean = await startBarrier(tabId);
    if (conn() !== cn) return;
    const f2 = fact(tabId); // crossing a close or a block is told, with the same precedence as a take: tab, then blocked
    if (!f2 || !f2.published || !st.tabs.has(tabId)) return no('tab');
    if (f2.blocked || f2.ep !== ep0) return no('blocked');
    reply(cn, clean ? { t: 'released', viewer, rq, tabId, lease, ok: true } : { t: 'released', viewer, rq, tabId, lease, ok: false, why: 'unavailable' });
  }
  /** `input {viewer, lease, i}` (i already passed checkRelayInput). */
  function input(cn, m) {
    const { viewer, lease, i } = m, { tabId } = i, c = tabsCtl.get(tabId);
    const f = fact(tabId);
    if (!c || !live(c, cn, viewer, lease) || !f || !f.published || f.blocked || !st.tabs.has(tabId) || st.gone.has(tabId)) { stats.inputsDropped++; return; }
    const ep = f.ep;
    if ((i.kind === 'mouse' || i.kind === 'wheel') && i.ep !== ep) { stats.inputsDropped++; return; } // aimed at another privacy epoch
    const { ep: _ep, ...ev } = i;
    if (ev.seq !== undefined) {
      const tb = st.tabs.get(tabId);
      let view = ev.seq >= 1 ? tb.views?.get(ev.seq) : undefined;
      // A mouse release of a button still down in this lease whose frame left the cache still goes through, with the latest geometry.
      if (view === undefined && ev.kind === 'mouse' && ev.action === 'up' && ev.seq >= 1 && st.peek(tabId)?.buttons?.has(ev.button) && issuedInEpoch(ev.seq, tb.seq ?? 0, tb.epochStartSeq ?? 1)) view = tb.lastView;
      if (!view) { stats.inputsDropped++; return; }
      ev.view = view;
    }
    const k = nodeKind(ev); if (k) nodeEvent(tabId, k);
    ev.alive = () => live(c, cn, viewer, lease) && fact(tabId)?.ep === ep;
    st.enqueue(tabId, ev);
  }
  return {
    take, release, input, revoke,
    /** `leave {viewer}`: ends every lease the viewer holds. */
    revokeViewer(cn, viewer) { for (const [tabId, c] of tabsCtl) if (c.conn === cn && c.owner === viewer) revoke(tabId, 'leave'); },
    /** Connection loss or close: every lease dies; resolves when the cleanup rounds ended. The first sweep and the wait for a pending prepare share `ms`; the sweep after that prepare gets its own `ms`, so it is never cut off by the caller. */
    async revokeAll(why, ms = 2500) {
      const end = Date.now() + ms, left = () => Math.max(0, end - Date.now()), entry = [...pendingPrepares]; // the prepares pending at entry
      const sweep = budget => { const bs = []; for (const [tabId, c] of tabsCtl) if (c.owner || c.barrier || st.hasHandler(tabId)) bs.push(revoke(tabId, why)); return bounded(Promise.all(bs).then(() => true), budget); };
      let ok = await sweep(ms);
      if (entry.length) { // a take that was preparing when the close began: sweep once it settled, even if it settled during the first sweep
        await bounded(Promise.allSettled(entry), left());
        ok = (await sweep(left())) && ok;
      }
      return ok ? 'done' : 'timeout';
    },
    ownerOf: tabId => tabsCtl.get(tabId)?.owner ?? null,
    barrierOf: tabId => tabsCtl.get(tabId)?.barrier ?? null,
    forget: tabId => tabsCtl.delete(tabId),
  };
}
