// e2ebot dashboard: the page the hub serves. One /ui socket to the hub; one section per run, one row per browser window,
// one live tile per tab. English only. The hub transport is the section "hub mode" near the end.
const CLOSED_CARD_MS = 4000; // a closed tab's card stays (dimmed) this long, then goes away

// Session storage holds the hub session token only (never a frame).
const store = { get: k => { try { return sessionStorage.getItem(k); } catch { return null; } }, set: (k, v) => { try { sessionStorage.setItem(k, v); } catch {} }, del: k => { try { sessionStorage.removeItem(k); } catch {} } };

const T = {
  connecting: 'Connecting to the bot', live: 'Bot connected',
  connectingText: 'Connecting to the bot…', liveText: 'Bot connected. Waiting for the first tab…', tab: 'tab', tabs: 'tabs', waitingFrame: 'waiting for the first frame…', blocked: 'blocked',
  st: { open: 'open', blocked: 'blocked', closed: 'closed' },
  'hub-noauth': 'Not connected', 'hub-auth': 'View expired', 'hub-replaced': 'Open in another tab', 'hub-stopped': 'Stopped', 'hub-lost': 'Connection lost', 'hub-none': 'No test runs',
  take: 'Take control', logs: 'Logs', pinB: 'Pin browser', unpinB: 'Unpin browser', pinT: 'Pin tab', unpinT: 'Unpin tab', reload: 'Reload', tabsLabel: 'Tabs', release: 'Give back to the bot', kb: 'Keyboard of the controlled tab', noControl: 'Start the run with --interactive to take control',
};

const $ = id => document.getElementById(id);

// A window (one BrowserContext) is one row: a bar, a tile per tab side by side (title line and live canvas), the active
// tab's event log. Every tab keeps its own canvas, frame state and log. Input always targets the active tab's tile.
// Everything per run lives in a conn: { runId, label, wins, cards, early, section, ... } (see addRun).
// wins: winKey -> window, cards: tabId -> tab, early: tabId -> what arrived before its tab.
const conns = new Map();
function mkConn(runId, label, section) {
  const c = { runId, label, wins: new Map(), cards: new Map(), early: new Map(), section, booting: false, control: false };
  const hdr = el('div', 'rh', section); c.lab = el('b', 'rl', hdr); c.rid = el('span', 'rid', hdr); c.cnt = el('span', 'rn', hdr);
  c.lab.textContent = label; c.rid.textContent = runId; section.hidden = true;
  return c;
}


function setState(s) {
  document.body.dataset.state = s; $('status').textContent = T[s];
  $('connecting-text').textContent = s === 'live' ? T.liveText : T.connectingText;
}
function layout() {
  let n = 0, any = false;
  for (const c of conns.values()) {
    n += c.cards.size; any = true;
    if (c.cnt) c.cnt.textContent = c.cards.size + ' ' + (c.cards.size === 1 ? T.tab : T.tabs);
  }
  document.body.classList.toggle('has-cards', any); $('grid').dataset.n = $('grid').querySelectorAll('.row').length;
  if (logw && !allWins().includes(logw)) closeLogs(true); // fail closed: the window of the open modal is gone
  $('count').textContent = n ? n + ' ' + (n === 1 ? T.tab : T.tabs) : '';
}
const allWins = () => [...conns.values()].flatMap(c => [...c.wins.values()]);
const el = (tag, cls, p) => { const e = document.createElement(tag); if (cls) e.className = cls; if (p) p.append(e); return e; };
// Icon buttons: an inline SVG (Lucide-style paths) in a button named and tooltipped by one text (aria-label and data-tip).
const SVG = 'http://www.w3.org/2000/svg';
const ICONS = {
  expand: 'M15 3h6v6M9 21H3v-6M21 3l-7 7M3 21l7-7', shrink: 'M4 14h6v6M20 10h-6V4M14 10l7-7M3 21l7-7',
  pointer: 'M4 4l7.07 17 2.51-7.39L21 11.07z', back: 'M9 14L4 9l5-5M4 9h10.5a5.5 5.5 0 0 1 0 11H11', reload: 'M21 12a9 9 0 1 1-3-6.7M21 3v6h-6',
  logs: 'M8 6h13M8 12h13M8 18h13M3 6h.01M3 12h.01M3 18h.01',
  pin: 'M12 17v5M9 10.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V7a1 1 0 0 1 1-1 2 2 0 0 0 0-4H8a2 2 0 0 0 0 4 1 1 0 0 1 1 1z',
};
function icon(name) {
  const s = document.createElementNS(SVG, 'svg'), p = document.createElementNS(SVG, 'path');
  for (const [k, v] of Object.entries({ viewBox: '0 0 24 24', width: 16, height: 16, fill: 'none', stroke: 'currentColor', 'stroke-width': 2, 'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'aria-hidden': 'true' })) s.setAttribute(k, v);
  p.setAttribute('d', ICONS[name]); s.append(p); return s;
}
function setIb(b, name, label, tip = label) {
  if (b.dataset.ic !== name) { b.dataset.ic = name; b.replaceChildren(icon(name)); }
  b.setAttribute('aria-label', label); b.dataset.tip = tip;
}
function ibtn(cls, p, name, label) { const b = el('button', cls, p); b.type = 'button'; setIb(b, name, label); return b; }
const hostOf = u => { try { return new URL(u).hostname; } catch { return ''; } };

function winOf(conn, key) {
  let w = conn.wins.get(key); if (w) return w;
  const row = el('div', 'row'), bar = el('div', 'bar', row);
  if (conn.color !== null && conn.color !== undefined) { row.dataset.c = conn.color; el('span', 'gdot', bar); }
  const wl = el('span', 'wl', bar);
  const h = el('h2', '', bar), note = el('span', 'note', bar), more = el('span', 'more', bar);
  const pb = ibtn('bb ib', bar, 'expand', T.pinB);
  wl.textContent = conn.label + (key.startsWith('tab:') ? '' : ' · ' + key); wl.title = wl.textContent;
  note.setAttribute('role', 'status');
  row.tabIndex = -1;
  const tiles = el('div', 'tiles one', row), main = el('div', 'main', tiles), strip = el('div', 'strip', tiles), kb = el('textarea', 'kb', row), logs = el('div', 'logs', row);
  tiles.setAttribute('role', 'tablist'); tiles.setAttribute('aria-label', T.tabsLabel);
  conn.section.append(row);
  w = { conn, key, el: row, tiles, main, strip, wl, note, more, pb, nt: 0, noteCard: null, ss: null, h, kb, logs, tabs: [], active: null, ctl: false, owned: null, comp: null, down: new Set(), keys: new Map(), vt: 0, vs: '' };
  // Observes the picture area of every tile (the one that changes size on take, give back and resize is the active one).
  w.ro = new ResizeObserver(() => { clearTimeout(w.vt); w.vt = setTimeout(() => sendView(w), 300); });
  pb.addEventListener('click', () => setPin(pin?.w === w && !pin.tab ? null : { w, tab: null }));
  conn.wins.set(key, w); wireInput(w); layout(); barUi(w); return w;
}
// info: the tab or blocked message (win, opener). A tab without a window (older runner) is a window of its own.
function card(conn, tabId, info) {
  let c = conn.cards.get(tabId); if (c) return c;
  const w = winOf(conn, typeof info.win === 'string' && info.win ? info.win : 'tab:' + tabId);
  const tile = el('div', 'tile', w.strip), th = el('div', 'thead', tile), fav = el('span', 'fav', th), ttl = el('span', 'ttl', th), ta = el('span', 'tact', th);
  ta.title = ''; // an empty title: the tile's own title does not show over the icons
  const rl = ibtn('reload tb', ta, 'reload', T.reload), tk = ibtn('take tb', ta, 'pointer', T.take), pt = ibtn('bb tb', ta, 'pin', T.pinT), lb = ibtn('bb tb', ta, 'logs', T.logs);
  rl.hidden = true;
  tile.setAttribute('role', 'tab'); tile.tabIndex = 0;
  const view = el('div', 'view', tile), cv = el('canvas', 'noframe', view), ph = el('div', 'ph', view), log = el('div', 'log hidden', w.logs); tile.dataset.tab = log.dataset.tab = tabId;
  c = { w, tabId, tile, fav, ttl, lb, pt, rl, tk, view, cv, ph, log, url: '', title: '', status: 'open', opener: typeof info.opener === 'string' ? info.opener : null, n: 0, next: null, nextSeq: null, decoding: false, gen: 0, seq: null };
  conn.cards.set(tabId, c); w.tabs.push(c); w.ro.observe(view); wireCanvas(w, c);
  ta.addEventListener('click', e => e.stopPropagation()); // an icon acts alone, the tile is not activated
  lb.addEventListener('click', () => openLogs(c));
  tk.addEventListener('click', () => { if ((hub.want?.card ?? hub.held?.card) === c) return hubGive(); activate(w, c); if (w.active === c) hubToggle(w); }); // a thumbnail: that tab is shown first, then taken
  rl.addEventListener('click', () => { const t = tgt(w); if (t === c) send(w, { type: 'reload', tabId: c.tabId }); });
  pt.addEventListener('click', () => { // pinned: unpin; else this tab becomes the large one and is pinned
    if (pin?.tab === c) return setPin(null);
    pin = null; activate(w, c); setPin({ w, tab: c });
  });
  tile.addEventListener('click', () => { if (c.status !== 'closed') activate(w, c); });
  tile.addEventListener('keydown', e => { if (e.target === tile && (e.key === 'Enter' || e.key === ' ') && c.status !== 'closed') { e.preventDefault(); activate(w, c); } });
  head(c); if (!w.active || !conn.booting) activate(w, c); place(w); // a new tab takes focus, as in Chrome (a snapshot focuses the first)
  const e = conn.early.get(tabId); conn.early.delete(tabId);
  if (e) e.evs.forEach(ev => addEvent(conn, tabId, ev));
  layout(); barUi(w); return c;
}
function headWin(w) {
  const c = w.active;
  w.h.textContent = c ? c.tabId + ' · ' + (T.st[c.status] || c.status) + (c.url ? ' · ' + c.url : '') : ''; w.h.title = c ? c.url : '';
  w.el.classList.toggle('blocked', c?.status === 'blocked'); w.el.classList.toggle('closed', c?.status === 'closed');
}
const head = c => {
  const w = c.w, host = hostOf(c.url), blocked = c.status === 'blocked';
  c.fav.textContent = host ? host[0].toUpperCase() : '·';
  c.ttl.textContent = blocked ? c.url || T.blocked : c.status === 'closed' && c.lbl ? c.lbl : c.title || host || c.tabId; c.tile.title = c.ttl.textContent;
  c.tile.classList.toggle('blocked', blocked); c.tile.classList.toggle('closed', c.status === 'closed');
  c.tile.tabIndex = c.status === 'closed' ? -1 : 0;
  if (blocked) { c.next = null; c.gen++; c.cv.classList.add('noframe'); c.cv.width = 0; }
  c.ph.textContent = blocked ? T.blocked : T.waitingFrame; if (logc === c) logTitle();
  if (c.status !== 'open' && w.owned === c) lose(w);
  if (w.active === c) headWin(w);
  ctlUi(w);
};
// Puts the large tab in .main and the others, in tab order, in .strip. Nodes are moved, never cloned.
function place(w) {
  const a = w.active; if (a && a.tile.parentNode !== w.main) w.main.append(a.tile);
  const others = w.tabs.filter(t => t !== a);
  others.forEach((t, i) => { if (w.strip.children[i] !== t.tile) w.strip.insertBefore(t.tile, w.strip.children[i] || null); });
  w.tiles.classList.toggle('one', w.tabs.length <= 1); barUi(w);
}
// Makes c the shown tab. Control follows it: held keys go up and the old tab is released before the new one is taken.
function activate(w, c) {
  if (w.active === c || (pin?.tab && pin.w === w && pin.tab !== c)) return; // a pinned tab never moves
  hubSwitch(w);
  resetKb(w); w.active = c; if (c.ar) w.tiles.style.setProperty('--ar', c.ar);
  for (const t of w.tabs) {
    const on = t === c; t.cv.classList.toggle('active', on);
    t.tile.classList.toggle('active', on); t.tile.setAttribute('aria-selected', on);
  }
  logVis(w); place(w); headWin(w); ctlUi(w);
}
// Where the focus goes when c goes away: its opener if still open, else the tab to its right, else to its left.
function successor(w, c) {
  const live = t => t !== c && t.status !== 'closed', i = w.tabs.indexOf(c);
  return w.tabs.find(t => live(t) && t.tabId === c.opener) || w.tabs.slice(i + 1).find(live) || w.tabs.slice(0, i).reverse().find(live);
}
function closeCard(conn, tabId) {
  const c = conn.cards.get(tabId); if (!c || c.status === 'closed') return;
  const w = c.w; if (c.status === 'blocked') c.lbl = c.url; c.status = 'closed'; c.next = null; c.gen++; noteClear(w, c); if (pin?.tab === c) pin.tab = null; head(c);
  if (w.active === c) { const n = successor(w, c); if (n) activate(w, n); }
  ctlLayout();
  setTimeout(() => {
    if (conn.cards.get(tabId) !== c) return;
    const n = w.active === c ? successor(w, c) : null;
    conn.cards.delete(tabId); w.tabs.splice(w.tabs.indexOf(c), 1); w.ro.unobserve(c.view); c.tile.remove(); c.log.remove();
    if (logc === c) closeLogs(!w.tabs.length); // fail closed: the tab of the open modal is gone
    if (w.active === c) { w.active = null; if (n) activate(w, n); else headWin(w); }
    place(w);
    if (!w.tabs.length) { clearTimeout(w.vt); clearTimeout(w.nt); w.ro.disconnect(); w.el.remove(); conn.wins.delete(w.key); ctlLayout(); }
    layout();
  }, CLOSED_CARD_MS);
}
const clock = ts => { const d = new Date(ts); return Number.isFinite(d.getTime()) ? d.toISOString().slice(11, 23) : '--:--:--.---'; };
// Something for a tab whose tab message has not arrived yet waits for it (bounded).
function earlyOf(conn, tabId) { let e = conn.early.get(tabId); if (!e && conn.early.size < 64) conn.early.set(tabId, e = { evs: [] }); return e; }
function addEvent(conn, tabId, ev, live) {
  if (!ev || typeof ev !== 'object') return;
  const c = conn.cards.get(tabId); if (!c) { const e = earlyOf(conn, tabId); if (e && e.evs.length < 50) e.evs.push(ev); return; }
  if (c.status === 'closed') return;
  // Safe coercion: only a string or number is shown (never a value whose toString or valueOf could run), else the field is dropped.
  const { type, docId, seq, ts, url, ...rest } = ev;
  let text; try { text = clock(typeof ts === 'number' || typeof ts === 'string' ? ts : undefined) + ' ' + (typeof type === 'string' || typeof type === 'number' ? type : '?') + ' ' + JSON.stringify(rest); } catch { return; }
  logLine(c, text); if (live) follow(conn, c, ev);
}
// The large tab follows the runner: only these live events count.
const FOLLOW = new Set(['click', 'input', 'change', 'node:navigated', 'popstate', 'hashchange']);
function follow(conn, c, ev) {
  const t = ev.type; let to = c;
  if (t === 'doc-start' || t === 'load') { if (ev.top !== true) return; }
  else if (t === 'node:popup') { to = typeof ev.opened === 'string' ? conn.cards.get(ev.opened) : null; if (!to) return; }
  else if (typeof t !== 'string' || !FOLLOW.has(t)) return;
  const w = to.w; if (to.status !== 'open' || w.active === to || w.ctl || (pin?.tab && pin.w === w)) return;
  activate(w, to);
}
function logLine(c, text) { // one line of a tab's log (the last 50 stay)
  const line = document.createElement('div'); line.textContent = text;
  const atBottom = c.log.scrollHeight - c.log.scrollTop - c.log.clientHeight < 20;
  c.log.append(line); while (c.log.childElementCount > 50) c.log.firstChild.remove(); if (atBottom) c.log.scrollTop = c.log.scrollHeight;
}
function notice(c, text) { // a UI notice: in the log and, for 4 s, in the cell bar
  logLine(c, text); const w = c.w; clearTimeout(w.nt); w.note.textContent = text; w.noteCard = c;
  w.nt = setTimeout(() => noteClear(w), 4000);
}
function noteClear(w, c) { if (c && w.noteCard !== c) return; clearTimeout(w.nt); w.note.textContent = ''; w.noteCard = null; }
// ---- logs modal: one dialog; the browser's .logs node (its large tab's log is the visible one) moves in and back ----
let logw = null, logc = null; // the window and the tab of the open modal
function logTitle() { $('logt').textContent = ['Logs', logw.wl.textContent, logc.tabId + ' · ' + (T.st[logc.status] || logc.status) + (logc.url ? ' · ' + logc.url : '')].filter(Boolean).join(' · '); }
function logVis(w) { const s = logc?.w === w ? logc : w.active; for (const t of w.tabs) t.log.classList.toggle('hidden', t !== s); } // the modal's tab stays shown whatever the active tab is
function openLogs(c) {
  if (logw) return; const w = c.w; logw = w; logc = c; logVis(w); $('logbody').append(w.logs); logTitle(); $('logdlg').showModal();
  for (const l of w.logs.children) l.scrollTop = l.scrollHeight;
}
function closeLogs(gone) {
  const w = logw, c = logc; if (!w) return; logw = logc = null; const d = $('logdlg'); if (d.open) d.close();
  if (gone) { w.logs.replaceChildren(); w.logs.remove(); } else { w.el.append(w.logs); logVis(w); (c.lb.isConnected ? c.lb : w.el).focus(); }
}
$('logx').addEventListener('click', () => closeLogs(false));
$('logdlg').addEventListener('close', () => closeLogs(false));
$('logdlg').addEventListener('click', e => { if (e.target === $('logdlg')) closeLogs(false); });
// ---- pin: nothing, one browser (tab null) or one tab of one browser ----
let pin = null, savedGrid = 0;
function setPin(p) { pin = p; ctlLayout(); }
document.addEventListener('keydown', e => { if (e.key === 'Escape' && !e.defaultPrevented && !logw && pin && !pin.w.ctl) setPin(null); });
function barUi(w) { // pin buttons, the count of tabs out of view
  const full = w.el.classList.contains('ctl') || w.el.classList.contains('pin-tab');
  const n = w.tabs.filter(t => t !== w.active && t.status !== 'closed').length;
  w.more.textContent = full && n ? '+' + n + ' ' + (n === 1 ? T.tab : T.tabs) : '';
  const pb = pin?.w === w && !pin.tab; setIb(w.pb, pb ? 'shrink' : 'expand', pb ? T.unpinB : T.pinB); w.pb.setAttribute('aria-pressed', pb);
  for (const t of w.tabs) { const on = pin?.tab === t; setIb(t.pt, 'pin', on ? T.unpinT : T.pinT); t.pt.setAttribute('aria-pressed', on); t.pt.hidden = t.status === 'closed'; }
}
function reset(conn) {
  for (const w of conn.wins.values()) { clearTimeout(w.vt); clearTimeout(w.nt); w.ro.disconnect(); w.el.remove(); }
  conn.wins.clear(); conn.cards.clear(); conn.early.clear(); layout(); ctlLayout();
}
// The frame's aspect ratio sizes its tile (no empty band under the picture) and, for the large tab, the main column.
function aspect(c, r) {
  if (!(r > 0) || c.ar === r) return;
  c.ar = r; c.tile.style.setProperty('--ar', r);
  if (c.w.active === c) c.w.tiles.style.setProperty('--ar', r);
}
async function drain(c) {
  c.decoding = true;
  while (c.next) {
    const jpeg = c.next, seq = c.nextSeq, ep = c.nextEp; c.next = null;
    let bmp; try { bmp = await createImageBitmap(new Blob([jpeg], { type: 'image/jpeg' })); } catch { continue; }
    if (!current(c, ep)) { bmp.close(); continue; }
    c.cv.width = bmp.width; c.cv.height = bmp.height; c.cv.getContext('2d').drawImage(bmp, 0, 0); bmp.close(); c.n++; c.seq = seq; c.cv.classList.remove('noframe');
    aspect(c, c.cv.width / c.cv.height);
  }
  c.decoding = false;
}

// ---- remote input -------------------------------------------------------------------------------------------------
// Control is per window (w.ctl, what the person asked for); w.owned is the tab the runner confirmed, always the active one.
const send = (w, o) => hubInput(w, o); // true when sent
// The tab input may go to: owned, still the active one and open.
const tgt = w => { const c = w.owned; return c && c === w.active && c.status === 'open' && hub.held?.card === c && current(c, hub.held.ep) ? c : null; };
function ctlUi(w) {
  const cn = w.conn;
  for (const c of w.tabs) {
    const b = c.tk, on = w.ctl && w.active === c;
    setIb(b, on ? 'back' : 'pointer', on ? T.release : T.take); b.classList.toggle('on', on);
    if (cn.control) { b.disabled = false; b.removeAttribute('aria-description'); b.hidden = !on && c.status !== 'open'; }
    else { // no control: say why (the run was not started with --interactive), as the tooltip
      const why = T.noControl; b.hidden = c.status !== 'open'; b.disabled = true; b.dataset.tip = why; b.setAttribute('aria-description', why);
    }
    c.rl.hidden = !on; c.rl.disabled = !tgt(w);
  }
  barUi(w);
}
// A controlled or pinned window fills the grid area; everything else is hidden (CSS, by these classes). Scroll positions come back after.
function ctlLayout() {
  const big = w => w.ctl && hub.held?.card.w === w; // hub: a pending take keeps the other runs reachable
  const ws = allWins(); if (pin && !ws.includes(pin.w)) pin = null;
  const full = w => big(w) || (!ws.some(big) && pin?.w === w), any = ws.some(full), was = document.body.classList.contains('has-full'), left = [];
  if (any && !was) savedGrid = $('grid').scrollTop;
  for (const w of ws) {
    const on = w.el.classList.contains('full');
    if (full(w) && !on) w.ss = [w.strip.scrollTop, w.strip.scrollLeft];
    if (!full(w) && on && w.ss) left.push(w);
    w.el.classList.toggle('ctl', !!big(w)); w.el.classList.toggle('pin', pin?.w === w); w.el.classList.toggle('pin-tab', pin?.w === w && !!pin.tab); w.el.classList.toggle('full', !!full(w));
  }
  document.body.classList.toggle('has-ctl', ws.some(big)); document.body.classList.toggle('has-pin', !!pin); document.body.classList.toggle('has-full', any);
  for (const w of left) { w.strip.scrollTop = w.ss[0]; w.strip.scrollLeft = w.ss[1]; w.ss = null; }
  if (!any && was) $('grid').scrollTop = savedGrid;
  for (const w of ws) barUi(w);
}
// Device pixels of the active tile's picture area, clamped as the runner does.
function size(w) {
  const r = (w.active?.view || w.el).getBoundingClientRect(), d = window.devicePixelRatio || 1, cl = (v, a, b) => Math.min(b, Math.max(a, Math.round(v)));
  return { w: cl(r.width * d, 320, 2560), h: cl(r.height * d, 240, 1600) };
}
function sendView(w) {
  const c = tgt(w); if (!c) return;
  const v = size(w), s = v.w + 'x' + v.h; if (s === w.vs) return; w.vs = s; send(w, { type: 'view', tabId: c.tabId, ...v });
}
// Ownership ended (released, taken elsewhere, blocked, closed, run over): the runner lets go of held keys and buttons.
// A composition belongs to the tab that owned control when it started: on a handoff the editing target is retired. Its
// textarea is replaced by a fresh one (listeners check that their own textarea is still the window's current one), so
// whatever the old one still delivers (a late compositionend or input) is never sent to the new tab.
function resetKb(w) {
  const old = w.kb; w.comp = null; old.value = '';
  const kb = el('textarea', 'kb'); old.replaceWith(kb); w.kb = kb; wireKb(w, kb);
  old.blur();
}
function lose(w) { resetKb(w); w.owned = null; w.down.clear(); w.keys.clear(); w.vs = ''; ctlUi(w); ctlLayout(); }
// Position in the frame as fractions; the canvas draws it with object-fit: contain, object-position: top center.
function at(c, e, clamp) {
  const W = c.cv.width, H = c.cv.height, r = c.cv.getBoundingClientRect(); if (!W || !H || !r.width || !r.height || c.seq === null) return null;
  const k = Math.min(r.width / W, r.height / H), dw = W * k, dh = H * k;
  let x = (e.clientX - r.left - (r.width - dw) / 2) / dw, y = (e.clientY - r.top) / dh;
  if (clamp) { x = Math.min(1, Math.max(0, x)); y = Math.min(1, Math.max(0, y)); }
  else if (x < 0 || x > 1 || y < 0 || y > 1) return null;
  return { x, y, seq: c.seq };
}
const BTN = ['left', 'middle', 'right'];
const SKIP_KEYS = new Set(['Dead', 'Process', 'Unidentified', 'AltGraph']);
function wireCanvas(w, c) {
  const { cv } = c, on = () => tgt(w) === c;
  let move = null, raf = 0, wheel = null, raf2 = 0;
  cv.addEventListener('pointerdown', e => { if (on()) cv.setPointerCapture(e.pointerId); });
  cv.addEventListener('mousedown', e => {
    if (!on()) return; e.preventDefault(); w.kb.focus({ preventScroll: true }); // keep keyboard focus in the card
    const p = at(c, e, false), b = BTN[e.button]; if (!p || !b) return;
    w.down.add(b); send(w, { type: 'mouse', tabId: c.tabId, action: 'down', button: b, clicks: Math.min(3, Math.max(1, e.detail || 1)), ...p });
  });
  cv.addEventListener('mousemove', e => {
    if (!on()) return; const p = at(c, e, w.down.size > 0); if (!p) return;
    move = p; if (!raf) raf = requestAnimationFrame(() => { raf = 0; if (move && on()) send(w, { type: 'mouse', tabId: c.tabId, action: 'move', button: 'none', ...move }); move = null; });
  });
  cv.addEventListener('mouseup', e => {
    const b = BTN[e.button]; if (!on() || !w.down.delete(b)) return;
    const p = at(c, e, true); if (p) send(w, { type: 'mouse', tabId: c.tabId, action: 'up', button: b, clicks: Math.min(3, Math.max(1, e.detail || 1)), ...p }); else hubGive(); // no geometry: give back
  });
  cv.addEventListener('pointercancel', () => { if (w.down.size) hubGive(); });
  cv.addEventListener('contextmenu', e => { if (on()) e.preventDefault(); });
  cv.addEventListener('wheel', e => {
    if (!on()) return; e.preventDefault(); const p = at(c, e, false); if (!p) return;
    const u = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? cv.getBoundingClientRect().height : 1;
    const m = { type: 'wheel', tabId: c.tabId, dx: e.deltaX * u, dy: e.deltaY * u, ...p };
    if (wheel) { wheel.dx += m.dx; wheel.dy += m.dy; Object.assign(wheel, { x: m.x, y: m.y, seq: m.seq }); } else wheel = m; // one message per frame
    if (!raf2) raf2 = requestAnimationFrame(() => { raf2 = 0; if (wheel && on()) send(w, wheel); wheel = null; });
  }, { passive: false });
}
function wireInput(w) {
  wireKb(w, w.kb);
}
function wireKb(w, kb) {
  kb.setAttribute('aria-label', T.kb); kb.autocomplete = 'off'; kb.spellcheck = false;
  const cur = () => w.kb === kb; // a retired textarea sends nothing
  // Keys go as keys (Enter, Space, Backspace, shortcuts, letters: the page sees keydown/keypress/keyup); composed text
  // (dead keys, IME) and paste go as text.
  kb.addEventListener('keydown', e => {
    const c = cur() && tgt(w); if (!c || e.isComposing || e.keyCode === 229 || SKIP_KEYS.has(e.key)) return;
    if ((e.ctrlKey || e.metaKey) && !e.getModifierState('AltGraph') && /^v$/i.test(e.key)) return; // the paste event sends the text
    if (e.key.length === 1 && e.getModifierState('AltGraph')) { e.preventDefault(); send(w, { type: 'text', tabId: c.tabId, text: e.key }); return; }
    e.preventDefault();
    // Held by physical key: Shift+1 goes down as "!" but may come up as "1" once Shift is released first.
    const code = e.code || e.key; if (w.keys.has(code) && w.keys.get(code) !== e.key) send(w, { type: 'key', tabId: c.tabId, action: 'up', key: w.keys.get(code) });
    w.keys.set(code, e.key); send(w, { type: 'key', tabId: c.tabId, action: 'down', key: e.key });
  });
  kb.addEventListener('keyup', e => {
    const c = cur() && tgt(w); if (!c) return;
    // macOS fires no keyup for keys pressed while Meta is down: release them with Meta.
    if (e.key === 'Meta') for (const [code, k] of w.keys) if (k !== 'Meta') { w.keys.delete(code); send(w, { type: 'key', tabId: c.tabId, action: 'up', key: k }); }
    // Released by physical key, with the value it went down with (Shift+a down as "A", up as "a").
    const code = e.code || e.key, k = w.keys.get(code);
    if (k !== undefined) { w.keys.delete(code); send(w, { type: 'key', tabId: c.tabId, action: 'up', key: k }); }
  });
  kb.addEventListener('compositionstart', () => { if (cur()) w.comp = tgt(w); });
  kb.addEventListener('compositionend', e => {
    if (!cur()) { kb.value = ''; return; }
    const c = tgt(w), mine = c && w.comp === c; w.comp = null;
    if (mine && e.data) send(w, { type: 'text', tabId: c.tabId, text: e.data }); kb.value = '';
  });
  kb.addEventListener('input', e => { if (e.isComposing) return; if (!cur()) { kb.value = ''; return; } const c = tgt(w); if (c && kb.value) send(w, { type: 'text', tabId: c.tabId, text: kb.value }); kb.value = ''; });
  kb.addEventListener('paste', e => { e.preventDefault(); const t = e.clipboardData?.getData('text/plain') || '', c = cur() && tgt(w); if (c && t) send(w, { type: 'text', tabId: c.tabId, text: t }); });
  kb.addEventListener('blur', () => { if (!cur()) return; if (w.down.size) hubGive(); const c = tgt(w); if (c) for (const k of w.keys.values()) send(w, { type: 'key', tabId: c.tabId, action: 'up', key: k }); w.keys.clear(); });
}

// ---- hub mode: one /ui socket to the hub that served this page ------------------------------------------------------------
// S is one socket and all that came over it. Anything the page cannot apply (RETIRE) closes the socket and reconnects: the
// hub then ends this viewer's leases. A late or unexpected message (DROP) has no effect. current() gates every draw, event line
// and input: a card is current only for its own socket, conn, tab and privacy epoch.
const KEY_HUB = 'e2ebot.session';
const hub = { cur: null, session: null, ticket: null, want: null, held: null, dead: false, delay: 250, bt: null, failSince: null };
const isObj = v => v !== null && typeof v === 'object' && !Array.isArray(v), isStr = v => typeof v === 'string', isInt = v => Number.isInteger(v);
const Bad = () => { throw new Error('unexpected message'); };
const tm = (S, fn, ms) => { const id = setTimeout(() => { S.timers.delete(id); if (hub.cur === S) fn(); }, ms); S.timers.add(id); return id; };
const current = (c, ep) => { const cn = c.w.conn; return hub.cur === cn.S && cn.S.conns.get(cn.run) === cn && cn.cards.get(c.tabId) === c && c.status === 'open' && c.ep === ep; };
function post(S, o) { // one send function: nothing over 16 KiB
  const s = JSON.stringify(o); if (hub.cur !== S || S.ws.readyState !== WebSocket.OPEN || new TextEncoder().encode(s).length > 16384) return false;
  S.ws.send(s); return true;
}
function hubStart() {
  const m = /^#t=([A-Za-z0-9_-]{22})$/.exec(location.hash);
  if (m) { hub.ticket = m[1]; store.del(KEY_HUB); history.replaceState(null, '', location.pathname + location.search); }
  else { const v = store.get(KEY_HUB) || ''; hub.session = /^[A-Za-z0-9_-]{43}$/.test(v) ? v : null; }
  hubConnect();
}
function hubEnd(state) { hub.dead = true; clearTimeout(hub.bt); hub.bt = null; setState(state); }
function hubConnect() {
  hub.bt = null; if (hub.dead || hub.cur) return;
  const t = hub.ticket, v = t || hub.session; if (!v) return hubEnd('hub-noauth');
  hub.ticket = null; // a ticket is sent once in the life of the page
  const ws = new WebSocket(`ws://127.0.0.1:${location.port}/ui`);
  const S = { ws, gen: null, rq: 0, live: false, ready: false, req: null, conns, timers: new Set(), exp: t ? 'session' : 'ready' };
  ws.binaryType = 'arraybuffer'; hub.cur = S;
  tm(S, () => { if (!S.live) hubFail(S); }, 5000); // no runs list in time
  ws.onopen = () => { if (hub.cur === S) ws.send(JSON.stringify({ t: t ? 'ticket' : 'session', v })); };
  ws.onmessage = e => { if (hub.cur !== S) return; try { dispatch(S, e.data); } catch { hubFail(S); } };
  ws.onclose = e => { if (hub.cur !== S) return; retireSocket(S); hubAfter(S, e.code); };
  ws.onerror = () => {};
}
function retireSocket(S) {
  if (hub.cur !== S) return;
  hub.cur = null;
  for (const cn of [...S.conns.values()]) { for (const c of cn.cards.values()) c.next = null; reset(cn); cn.section.remove(); }
  S.conns.clear(); layout();
  for (const id of S.timers) clearTimeout(id);
  S.timers.clear(); S.req = null; hub.want = null; hub.held = null; ctlRefresh();
  try { S.ws.close(1000); } catch {}
}
function hubFail(S) { if (hub.cur !== S) return; retireSocket(S); hubAfter(S, null); }
function hubAfter(S, code) {
  if (code === 4401) { hub.session = null; store.del(KEY_HUB); return hubEnd('hub-auth'); }
  if (code === 4409) return hubEnd('hub-replaced');
  if (code === 4000) return hubEnd('hub-stopped');
  if (!S.ready) hub.failSince ??= Date.now();
  if (hub.failSince !== null && Date.now() - hub.failSince >= 120000) return hubEnd('hub-auth'); // gone for good
  if (!hub.session) return hubEnd('hub-noauth');
  setState('hub-lost'); hub.bt = setTimeout(hubConnect, hub.delay); hub.delay = Math.min(hub.delay * 2, 5000);
}

function dispatch(S, data) {
  if (typeof data !== 'string') { if (!S.live) Bad(); return hubFrame(S, data); }
  let m; try { m = JSON.parse(data); } catch { Bad(); }
  if (!isObj(m) || !isStr(m.t)) Bad();
  if (!S.live) { if (m.t !== S.exp) Bad(); S.exp = S.exp === 'session' ? 'ready' : S.exp === 'ready' ? 'runs' : null; }
  else if (m.t === 'session' || m.t === 'ready' || m.t === 'runs') Bad();
  const h = Object.hasOwn(MSG, m.t) ? MSG[m.t] : Bad(); h(S, m);
}
const runOf = (S, m) => { if (!isStr(m.run)) Bad(); return S.conns.get(m.run); };
function addRun(S, r) {
  if (!isObj(r) || !isStr(r.run) || !isStr(r.runId) || !isStr(r.label) || typeof r.interactive !== 'boolean' || S.conns.has(r.run)) Bad();
  // A group (one test) shares one color; an invalid color or group fails closed to the neutral look and an own group.
  const color = isInt(r.color) && r.color >= 0 && r.color < 12 ? r.color : null, group = isStr(r.group) && r.group.length <= 64 ? r.group : r.run;
  const section = el('section', 'run'), mates = [...S.conns.values()].filter(c => c.group === group && c.section.isConnected);
  if (mates.length) mates.at(-1).section.after(section); else $('grid').append(section); // right after the last run of its group
  const cn = mkConn(r.runId, r.label.slice(0, 200), section);
  Object.assign(cn, { S, run: r.run, color, group, interactive: r.interactive, control: r.interactive, synced: false, n: 0 });
  cn.section.hidden = false; S.conns.set(r.run, cn); layout();
}
function delta(S, m, fn) { // a delta of a synced run with a new n
  const cn = runOf(S, m); if (!cn || !cn.synced) return;
  if (!isInt(m.n)) Bad();
  if (m.n > cn.n) { cn.n = m.n; fn(cn); }
}
// The record of a tab (tab message, snapshot row, blocked message). A change of state or epoch scrubs the card first.
function applyRec(cn, t) {
  if (!isObj(t) || !isStr(t.tabId) || (t.status !== 'open' && t.status !== 'blocked') || !isInt(t.ep)) Bad();
  const c = card(cn, t.tabId, t); if (c.status === 'closed') return;
  if (c.status !== t.status || c.ep !== t.ep) scrub(c);
  c.status = t.status; c.ep = t.ep; c.url = isStr(t.url) ? t.url : ''; c.title = t.status === 'open' && isStr(t.title) ? t.title : ''; head(c);
}
function dispose(c) { c.next = null; c.gen++; c.cv.classList.add('noframe'); c.cv.width = 0; c.seq = null; c.ph.textContent = T.waitingFrame; }
function scrub(c) { // nothing of the old state stays: control, frame, log, title, URL and the attributes that hold them
  endControl(c); noteClear(c.w, c); dispose(c); c.log.replaceChildren(); c.title = c.url = ''; c.ttl.textContent = '';
  c.tile.removeAttribute('title'); c.tile.removeAttribute('aria-label');
  if (c.w.active === c) { c.w.h.textContent = ''; c.w.h.removeAttribute('title'); }
}
const MSG = {
  session: (S, m) => { if (!isStr(m.v)) Bad(); hub.session = m.v; store.set(KEY_HUB, m.v); },
  ready: (S, m) => { if (!isStr(m.gen)) Bad(); S.gen = m.gen; S.ready = true; hub.failSince = null; },
  runs: (S, m) => {
    if (!Array.isArray(m.list)) Bad();
    for (const r of m.list) addRun(S, r);
    S.live = true; setState(S.conns.size ? 'live' : 'hub-none'); tm(S, () => { hub.delay = 250; }, 10000); // live for 10 s: the back-off starts over
  },
  'run-added': (S, m) => { addRun(S, m); setState('live'); },
  'run-removed': (S, m) => {
    const cn = runOf(S, m); if (!cn) return;
    for (const c of [...cn.cards.values()]) { endControl(c); c.next = null; }
    reset(cn); cn.section.remove(); S.conns.delete(m.run); layout(); if (!S.conns.size) setState('hub-none');
  },
  snapshot: (S, m) => {
    const cn = runOf(S, m); if (!cn) return;
    if (cn.synced || !isInt(m.n) || !Array.isArray(m.tabs) || !Array.isArray(m.events)) Bad();
    cn.synced = true; cn.n = m.n;
    cn.booting = true; try { for (const t of m.tabs) applyRec(cn, t); } finally { cn.booting = false; }
    for (const x of m.events) { // only the rows of a card at its current epoch
      if (!isObj(x) || !isStr(x.tabId) || !isInt(x.ep)) Bad();
      const c = cn.cards.get(x.tabId); if (c && current(c, x.ep)) addEvent(cn, x.tabId, x.ev);
    }
  },
  tab: (S, m) => delta(S, m, cn => applyRec(cn, m.tab)),
  blocked: (S, m) => delta(S, m, cn => applyRec(cn, { tabId: m.tabId, status: 'blocked', ep: m.ep, url: m.url, win: m.win, opener: m.opener })),
  closed: (S, m) => delta(S, m, cn => {
    if (!isStr(m.tabId)) Bad();
    const c = cn.cards.get(m.tabId); if (!c || c.status === 'closed') return;
    endControl(c); dispose(c); closeCard(cn, m.tabId);
  }),
  event: (S, m) => delta(S, m, cn => {
    if (!isStr(m.tabId) || !isInt(m.ep)) Bad();
    const c = cn.cards.get(m.tabId); if (c && current(c, m.ep)) addEvent(cn, m.tabId, m.ev, true);
  }),
  'take-reply': (S, m) => reply(S, m, 'take'),
  'release-reply': (S, m) => reply(S, m, 'release'),
  lost: (S, m) => {
    const cn = runOf(S, m); if (!cn) return;
    if (!isStr(m.tabId) || !isStr(m.why)) Bad();
    const c = cn.cards.get(m.tabId), h = hub.held; if (!c || !h || h.card !== c || h.lease !== m.lease) return;
    hub.held = hub.want = null; if (m.why === 'taken') notice(c, 'Control taken by another view.'); step();
  },
};
const dec = new TextDecoder('utf-8', { fatal: true });
// Frame: [3][R][run][ep u32][seq u32][L][tab id][JPEG]. A bad header retires the socket; an unknown or stale target drops the frame.
function hubFrame(S, buf) {
  const dv = new DataView(buf); if (buf.byteLength < 2 || dv.getUint8(0) !== 3) Bad();
  const r = dv.getUint8(1); let q = 2; if (q + r + 9 > buf.byteLength) Bad();
  const run = dec.decode(new Uint8Array(buf, q, r)); q += r;
  const ep = dv.getUint32(q), seq = dv.getUint32(q + 4), l = dv.getUint8(q + 8); q += 9;
  if (q + l >= buf.byteLength) Bad(); // the JPEG has at least one byte
  const tab = dec.decode(new Uint8Array(buf, q, l)); q += l;
  const cn = S.conns.get(run), c = cn?.synced && cn.cards.get(tab); if (!c || !current(c, ep)) return;
  c.next = new Uint8Array(buf, q); c.nextSeq = seq > 0 ? seq : null; c.nextEp = ep; // the latest frame only
  if (!c.decoding) drain(c);
}

// ---- hub mode: control and input ----------------------------------------------------------------------------------------
// hub.want: the card the person wants to control. S.req: the one request in flight. hub.held: the one lease the page holds.
// step() is the only function that sends take and release.
function rqOf(S) { if (S.rq >= 2147483647) { hubFail(S); return 0; } return ++S.rq; }
function step() {
  const S = hub.cur;
  if (S && !S.req) {
    const h = hub.held, w = hub.want;
    if (h && h.card !== w?.card) release(S, h.card, h.lease);
    else if (w && !h) {
      const c = w.card, v = size(c.w), rq = current(c, c.ep) && c.w.conn.interactive ? rqOf(S) : 0;
      if (rq) {
        c.w.vs = v.w + 'x' + v.h; post(S, { t: 'take', run: c.w.conn.run, rq, tabId: c.tabId, ep: c.ep, ...v });
        S.req = { kind: 'take', rq, card: c, ep: c.ep, timer: tm(S, () => hubFail(S), 5000) };
      } else if (hub.cur === S) hub.want = null;
    }
  }
  ctlRefresh();
}
function release(S, card, lease) { // held keys go up first (with the lease), then the exact lease is released
  const h = hub.held;
  if (h?.card === card && h.lease === lease) { for (const k of card.w.keys.values()) hubInput(card.w, { type: 'key', tabId: card.tabId, action: 'up', key: k }); hub.held = null; }
  const rq = rqOf(S); if (!rq) return;
  post(S, { t: 'release', run: card.w.conn.run, rq, tabId: card.tabId, lease });
  S.req = { kind: 'release', rq, card, timer: tm(S, () => hubFail(S), 5000) };
}
function reply(S, m, kind) {
  if (!isStr(m.run) || !isStr(m.tabId) || !isInt(m.rq) || typeof m.ok !== 'boolean') Bad();
  const r = S.req; if (!r || r.rq !== m.rq) return; // late or not ours
  if (r.kind !== kind || m.run !== r.card.w.conn.run || m.tabId !== r.card.tabId) Bad();
  clearTimeout(r.timer); S.timers.delete(r.timer); S.req = null;
  if (kind === 'take') {
    const want = hub.want, why = isStr(m.why) ? m.why : 'unavailable';
    if (m.ok) {
      if (!isInt(m.lease)) Bad();
      if (want?.card === r.card) hub.held = { card: r.card, lease: m.lease, ep: r.ep };
      else release(S, r.card, m.lease); // a late grant: the card never enters control
    } else if (want?.card === r.card) {
      if (why === 'busy' && want.tries < 3) { want.tries++; S.req = { kind: 'wait', card: r.card, timer: tm(S, () => { S.req = null; step(); }, 200) }; return; }
      if (why === 'sync') Bad();
      hub.want = null; notice(r.card, `Control not available (${why})`);
    }
  }
  step();
}
function endControl(c) { // the run already ended the lease: nothing is sent
  const S = hub.cur;
  if (S?.req?.card === c) { clearTimeout(S.req.timer); S.timers.delete(S.req.timer); S.req = null; }
  if (hub.held?.card === c) hub.held = null;
  if (hub.want?.card === c) hub.want = null;
  step();
}
// Shows the state of the three records: which window is in control and which tab it owns.
function ctlRefresh() {
  for (const w of allWins()) {
    const ctl = hub.want?.card.w === w || hub.held?.card.w === w, own = hub.held?.card.w === w ? hub.held.card : null, lay = w.ctl !== ctl || (w.big !== !!own);
    w.ctl = ctl; w.big = !!own;
    if (w.owned && w.owned !== own) lose(w); else if (own && w.owned !== own) { w.owned = own; w.kb.focus({ preventScroll: true }); }
    ctlUi(w); if (lay) ctlLayout();
  }
}
function hubToggle(w) {
  const c = w.active;
  if (w.ctl && (hub.want?.card ?? hub.held?.card) === c) return hubGive(); if (!c || c.status !== 'open' || !c.w.conn.interactive || !hub.cur) return;
  hub.want = { card: c, tries: 0 }; ctlRefresh(); step(); // the big layout first: the size sent is the expanded tile's
}
function hubGive() { hub.want = null; step(); }
function hubSwitch(w) { if (hub.want?.card.w === w || hub.held?.card.w === w) hubGive(); } // another tile of that row is shown
// Input goes only with the held lease, while its card is current. Text is split in chunks of 2,048 UTF-16 units (code points
// stay whole), at most 32 per paste.
function hubInput(w, o) {
  const h = hub.held, c = h?.card; if (!c || c.w !== w || o.tabId !== c.tabId || !current(c, h.ep)) return false;
  const S = hub.cur, pointer = o.type === 'mouse' || o.type === 'wheel';
  const wire = m => post(S, { t: 'input', run: w.conn.run, lease: h.lease, ...(pointer ? { ep: h.ep } : {}), m });
  if (pointer && c.seq === null) return false;
  if (o.type !== 'text') return wire(o);
  const t = o.text; let i = 0, n = 0;
  while (i < t.length) {
    if (n++ === 32) { notice(c, 'Paste too large'); break; }
    let j = Math.min(i + 2048, t.length);
    if (j < t.length && (t.charCodeAt(j) & 0xfc00) === 0xdc00 && (t.charCodeAt(j - 1) & 0xfc00) === 0xd800) j--;
    wire({ ...o, text: t.slice(i, j) }); i = j;
  }
  return true;
}

setState('connecting'); hubStart();

// ---- tooltips: one bubble for every [data-tip] element: pointer hover (after a delay) and keyboard focus ----
const tip = $('tip'); let tipEl = null, tipT = 0, tipEnd = 0;
const tipRo = new ResizeObserver(() => { if (tipEl && !tipEl.getClientRects().length) hideTip(); }); // the element was removed or hidden
function hideTip() {
  clearTimeout(tipT); if (!tipEl) return; tipRo.unobserve(tipEl); tipEl = null; tip.hidden = true; tipEnd = Date.now();
}
function showTip(t) {
  if (!t.isConnected || !t.dataset.tip || !t.getClientRects().length) return hideTip();
  tipEl = t; tip.textContent = t.dataset.tip; tip.hidden = false; tipRo.observe(t);
  const r = t.getBoundingClientRect(), tw = tip.offsetWidth, th = tip.offsetHeight, m = 4;
  const x = Math.min(innerWidth - tw - m, Math.max(m, r.left + r.width / 2 - tw / 2)), below = r.bottom + 6, y = below + th > innerHeight - m ? Math.max(m, r.top - th - 6) : below;
  tip.style.left = x + 'px'; tip.style.top = y + 'px';
}
function armTip(t, delay) { hideTip(); if (t) { if (delay) tipT = setTimeout(showTip, delay, t); else showTip(t); } }
// Pointer events reach a disabled button in Chromium (checked); a hit test on the parent would be needed where they do not.
document.addEventListener('pointerover', e => {
  const t = e.target.closest?.('[data-tip]') || null; if (t === tipEl) return;
  armTip(t, tipEl || Date.now() - tipEnd < 300 ? 0 : 400);
});
document.documentElement.addEventListener('mouseleave', hideTip);
document.addEventListener('focusin', e => { const t = e.target.closest?.('[data-tip]'); if (t && t.matches(':focus-visible')) armTip(t, 0); else hideTip(); });
document.addEventListener('focusout', hideTip);
document.addEventListener('click', hideTip, true);
document.addEventListener('scroll', hideTip, true);
document.addEventListener('keydown', e => { if (e.key === 'Escape') hideTip(); }, true);
