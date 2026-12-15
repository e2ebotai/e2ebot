// Per-run state of the live server: tabs, the event ring, the last frame of each tab, the block state, the snapshot, the
// input queues and the JSONL log. It knows nothing about sockets: the server passes hooks for what touches viewers.
import fs from 'node:fs';

const MAX_LOG_BACKLOG = 4 * 1024 * 1024; // JSONL lines are dropped (and counted) while the disk is this far behind
const MAX_EVENTS = 300;
const MAX_EVENT_BYTES = 4096;
const MAX_FIELD = 2048;
const MAX_INPUT_QUEUE = 256; // per tab; overflow drops the queue and releases held buttons and keys
const INPUT_TIMEOUT = 2000; // ms a single dispatch may take before the queue moves on
const FRAME_METAS = 64; // geometry of the last frames sent per tab, looked up by the seq an input names

/**
 * @param {{ runId: string, label: string, logFile?: string, interactive: boolean, stats: Record<string, number>,
 *   hooks: { closed: () => boolean, send: (text: string) => void, sendFrame: (tabId: string, msg: Buffer) => void,
 *   dropPending: (tabId: string) => void, releaseOwner: (tabId: string) => void } }} o
 */
export function createRunState({ runId, label, logFile, interactive, stats, hooks }) {
  let nextTab = 1, nextWin = 1, logStream = null, logBroken = false, logDropped = 0, logClosed = false;
  const tabs = new Map(); const gone = new Set(); const events = [];
  const handlers = new Map(); // tabId -> input handler (attach.mjs)
  const queues = new Map(); // tabId -> { q, busy }

  // JSONL log: tab, event, blocked and closed messages (not snapshots, not frames), one JSON object per line.
  const disableLog = msg => { logBroken = true; console.error('[e2ebot] log file disabled: ' + msg); try { logStream?.destroy(); } catch {} logStream = null; };
  const log = t => {
    if (!logFile || logBroken || logClosed) return;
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
        } catch (e) { fs.closeSync(fd); throw new Error(`${logFile} cannot be made private (0600): ${e.message}`, { cause: e }); }
        logStream.on('error', e => disableLog(e.message));
      } catch (e) { return disableLog(e.message); }
    }
    if (logStream.writableLength > MAX_LOG_BACKLOG) {
      if (!logDropped++) console.error('[e2ebot] log file is falling behind: dropping lines');
      stats.logLinesDropped++; return;
    }
    logStream.write(t + '\n');
  };
  // Frame message: [1][u16 len][tabId][jpeg], or in interactive mode [2][u16 len][tabId][u32 seq][jpeg] (the seq an
  // input names to say which frame the person saw).
  const header = (tabId, seq) => {
    const id = Buffer.from(tabId); const n = seq === undefined ? 0 : 4; const h = Buffer.alloc(3 + id.length + n);
    h[0] = n ? 2 : 1; h.writeUInt16BE(id.length, 1); id.copy(h, 3); if (n) h.writeUInt32BE(seq >>> 0, 3 + id.length); return h;
  };
  const bcastText = (t, meta) => { log(t); hooks.send(t, meta); };
  const bcast = o => bcastText(JSON.stringify(o));
  // win and opener are ids only (never URLs); opener only when known.
  const where = t => ({ ...(t.win ? { win: t.win } : {}), ...(t.opener ? { opener: t.opener } : {}) });
  const tabInfo = t => ({ tabId: t.tabId, url: t.url, title: t.title, status: t.status, ...where(t) });
  const blockedMsg = t => ({ type: 'blocked', tabId: t.tabId, url: t.url, ...where(t) });
  const tab = id => { let t = tabs.get(id); if (!t) tabs.set(id, t = { tabId: id, url: '', title: '', status: 'open', frame: null }); return t; };
  const isBlocked = id => tabs.get(id)?.status === 'blocked';
  const str = v => String(v ?? '').slice(0, MAX_FIELD);

  function enqueue(tabId, item) {
    const fn = handlers.get(tabId); if (!fn) return;
    let q = queues.get(tabId); if (!q) queues.set(tabId, q = { q: [], busy: false });
    const last = q.q[q.q.length - 1];
    if (item.kind === 'mouse' && item.action === 'move' && last?.kind === 'mouse' && last.action === 'move') q.q[q.q.length - 1] = item; // newest move wins
    else if (q.q.length >= MAX_INPUT_QUEUE) {
      stats.inputsDropped += q.q.length; q.q.length = 0;
      if (hooks.overflow) hooks.overflow(tabId); else q.q.push({ kind: 'release', tabId }); // hub mode: a revoke with its barrier, never a bare reset
    }
    else q.q.push(item);
    if (!q.busy) pump(tabId, q);
  }
  async function pump(tabId, q) {
    q.busy = true;
    try {
      while (q.q.length) {
        const item = q.q.shift(); const fn = handlers.get(tabId); if (!fn) { q.q.length = 0; break; }
        if (item.alive && !item.alive()) { stats.inputsDropped++; continue; } // its lease died while it waited
        let t; await Promise.race([Promise.resolve().then(() => fn(item)).catch(() => {}), new Promise(r => { t = setTimeout(r, INPUT_TIMEOUT); t.unref?.(); })]);
        clearTimeout(t); stats.inputs++;
      }
    } finally { q.busy = false; }
  }

  return {
    tabs, gone, queues, log, bcastText, isBlocked, enqueue,
    /** The rows of the event ring that belong to a live tab: { tabId, t (JSON text), meta }. */
    eventRows: () => events.filter(e => tabs.has(e.tabId)),
    /** Runs an item on the tab's input handler at once (not queued): the cleanup round, the session preparation. */
    call: (tabId, item) => { const fn = handlers.get(tabId); return fn ? Promise.resolve().then(() => fn(item)) : Promise.resolve(undefined); },
    /** Binds the tab's current input handler now: the returned call still reaches it after the handler was removed (a barrier that waits for another). */
    capture: tabId => { const fn = handlers.get(tabId); return item => (fn ? Promise.resolve().then(() => fn(item)) : Promise.resolve(undefined)); },
    /** What the input handler says about itself ({ unavailable, buttons }), or undefined. */
    peek: tabId => handlers.get(tabId)?.state?.(),
    /** Connection loss: last frames, view maps and geometry epochs of the old connection go. */
    clearFrames() { for (const t of tabs.values()) { t.frame = null; t.views?.clear(); t.lastView = null; t.epochStartSeq = ((t.seq ?? 0) + 1) >>> 0 || 1; } },
    /** The snapshot message for a new viewer. Events are stored already serialised: it is assembled from those strings. */
    snapshot() {
      const evs = events.filter(e => tabs.has(e.tabId)).map(e => e.t);
      return `{"type":"snapshot","runId":${JSON.stringify(runId)},"label":${JSON.stringify(label)},"tabs":${JSON.stringify([...tabs.values()].map(tabInfo))},"events":[${evs.join(',')}]}`;
    },
    /** Last frames of the tabs that are not blocked. */
    lastFrames() { const out = []; for (const t of tabs.values()) if (t.frame && t.status !== 'blocked') out.push([t.tabId, t.frame]); return out; },
    hasHandler: tabId => handlers.has(tabId),
    newTabId: () => 'tab' + nextTab++,
    newWinId: () => 'win' + nextWin++,
    open(tabId, { win, opener } = {}) {
      if (hooks.closed() || gone.has(tabId)) return;
      const t = tab(tabId);
      t.win = typeof win === 'string' && win ? win.slice(0, 64) : undefined;
      t.opener = typeof opener === 'string' && opener ? opener.slice(0, 64) : undefined;
    },
    update(tabId, patch = {}) {
      if (hooks.closed() || gone.has(tabId) || isBlocked(tabId)) return;
      const t = tab(tabId);
      if (patch.url !== undefined) t.url = str(patch.url);
      if (patch.title !== undefined) t.title = str(patch.title);
      bcast({ type: 'tab', tab: tabInfo(t) });
    },
    event(tabId, ev, meta) {
      if (hooks.closed() || gone.has(tabId) || isBlocked(tabId)) return;
      let t; try { t = JSON.stringify({ type: 'event', tabId, ev }); } catch { return; }
      if (typeof t !== 'string' || t.length > MAX_EVENT_BYTES) return;
      tab(tabId); events.push({ tabId, t, meta }); if (events.length > MAX_EVENTS) events.shift();
      bcastText(t, meta);
    },
    block(tabId, on, url) {
      if (hooks.closed() || gone.has(tabId)) return;
      const t = tab(tabId);
      if ((t.status === 'blocked') === !!on) {
        if (on && url === null) url = t.openUrl ?? '';
        if (on && typeof url === 'string' && str(url) !== t.url) { t.url = str(url); bcast(blockedMsg(t)); }
        return;
      }
      t.status = on ? 'blocked' : 'open'; t.epochStartSeq = ((t.seq ?? 0) + 1) >>> 0 || 1; // frames from before this block or unblock are another epoch
      if (on) { t.frame = null; t.views?.clear(); t.lastView = null; hooks.dropPending(tabId); t.openUrl = t.url; hooks.releaseOwner(tabId); }
      if (typeof url === 'string') t.url = str(url); else if (!on) t.url = t.openUrl ?? t.url;
      bcast(on ? blockedMsg(t) : { type: 'tab', tab: tabInfo(t) });
    },
    frame(tabId, buf, view) {
      if (hooks.closed() || gone.has(tabId)) return 0;
      const t = tab(tabId); if (t.status === 'blocked') return 0;
      let seq;
      if (interactive) {
        seq = t.seq = ((t.seq ?? 0) + 1) >>> 0 || 1; (t.views ||= new Map()).set(seq, view || null); if (view) t.lastView = view;
        if (t.views.size > FRAME_METAS) t.views.delete(t.views.keys().next().value);
      }
      const msg = Buffer.concat([header(tabId, seq), buf]); t.frame = msg;
      hooks.sendFrame(tabId, msg, buf, seq ?? 0);
      return seq ?? 0;
    },
    onInput(tabId, fn) {
      handlers.set(tabId, fn);
      return () => {
        if (handlers.get(tabId) !== fn) return;
        const barrier = hooks.releaseOwner(tabId); // the barrier it starts holds this handler and does the one cleanup
        handlers.delete(tabId); queues.delete(tabId);
        if (!barrier) Promise.resolve().then(() => fn({ kind: 'release', tabId })).catch(() => {}); // no barrier (legacy server): release here
      };
    },
    closeTab(tabId) {
      if (hooks.closed() || gone.has(tabId)) return;
      hooks.releaseOwner(tabId);
      gone.add(tabId); tabs.delete(tabId); hooks.dropPending(tabId);
      bcast({ type: 'closed', tabId });
    },
    /** Flushes and closes the log file: waits for 'close' up to 2 s, then destroys the stream. Later lines are never written. */
    async closeLog() {
      logClosed = true;
      const s = logStream; logStream = null;
      if (!s || s.destroyed) return;
      let t; await new Promise(r => { t = setTimeout(r, 2000); t.unref?.(); s.once('close', r); s.once('error', () => {}); try { s.end(); } catch { r(); } });
      clearTimeout(t); if (!s.destroyed) s.destroy();
    },
  };
}
