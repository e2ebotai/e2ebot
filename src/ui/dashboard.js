// e2ebot dashboard: connects to the local live server and shows one row per browser window, one live tile per tab.
// Three pages: /local (every run of this machine, via the runs index, view only), /?port=<n> (one run, from its own live
// server) and the bare / (home: never streams a run; it only tells, through the runs index, whether runs exist).
// The hub serves this page with <meta name="e2ebot-mode" content="hub">. In hub mode the legacy bootstrap below runs inert: no
// ports, no #control=, no runs index, no permission query (the hub transport is the section "hub mode" near the end).
const HUB = document.querySelector('meta[name="e2ebot-mode"]')?.content === 'hub';
const RUNS = !HUB && /^\/local(\.html)?\/?$/.test(location.pathname);
const qp = HUB ? null : new URLSearchParams(location.search).get('port');
const HOME = !HUB && !RUNS && qp === null;
const DEF_PORT = 3223; // runs index (/local)
const okPort = v => /^\d{1,5}$/.test(v) && +v >= 1 && +v <= 65535;
// Home and single-run page: the runs index to ask (?index=<n>, default 3223). Bad value: no banner (home: an error).
const IDX_Q = HUB ? null : new URLSearchParams(location.search).get('index');
const IDX_PORT = HUB || RUNS ? null : IDX_Q === null ? 3223 : okPort(IDX_Q) ? +IDX_Q : null;
const BAD_PORT = (qp !== null && !okPort(qp)) || (HOME && IDX_PORT === null); // shown as an error, never guessed
const PORT = qp !== null && !BAD_PORT ? +qp : RUNS ? DEF_PORT : null; // home: no run port
// Home: a peek socket (not counted as a viewer of the index, see peekIndex).
const URL_WS = RUNS ? `ws://127.0.0.1:${PORT}/runs` : HOME ? `ws://127.0.0.1:${IDX_PORT}/runs?peek=1` : `ws://127.0.0.1:${PORT}/live`;
// Command shown in the "no bot running" state.
const RUN_CMD = RUNS ? 'npx e2ebot watch' + (PORT === DEF_PORT ? '' : ' --port ' + PORT) : 'npx e2ebot demo' + (PORT === null ? '' : ' --port ' + PORT);
const MAX_RUNS = 64;
const CLOSED_CARD_MS = 4000; // a closed tab's card stays (dimmed) this long, then goes away

// Remote input (runner started with --interactive). The runner's control link carries a single-use claim in the
// fragment (#control=<runId>.<token>): it is read once, removed from the address bar and kept in sessionStorage per
// port; the first hello trades it for a session token (kept the same way) that reconnects reuse. Never in a frame.
const KEY_CLAIM = 'e2ebot.claim.' + PORT, KEY_SESSION = 'e2ebot.session.' + PORT;
const store = { get: k => { try { return sessionStorage.getItem(k); } catch { return null; } }, set: (k, v) => { try { sessionStorage.setItem(k, v); } catch {} }, del: k => { try { sessionStorage.removeItem(k); } catch {} } };
{
  const m = HUB || RUNS ? null : /^#control=([^&]+)$/.exec(location.hash);
  // Home has no run to control: the claim is only removed from the address bar.
  if (m) { if (!HOME) try { store.set(KEY_CLAIM, decodeURIComponent(m[1])); } catch {} history.replaceState(null, '', location.pathname + location.search); }
}
const TOP = window.top === window; // framed by another page: never take control (clickjacking)

const PT = !HUB && (navigator.languages?.[0] || navigator.language || '').toLowerCase().startsWith('pt');
const T = PT ? {
  badport: 'Porta inválida', ok: '✓ Conectado',
  connecting: 'Conectando ao bot', live: 'Bot conectado', prompt: 'Aguardando permissão do Chrome', denied: 'Acesso bloqueado pelo Chrome', idle: 'Nenhum bot rodando', unknown: 'Sem conexão com o bot',
  connectingText: 'Conectando ao bot…', liveText: 'Bot conectado. Aguardando a primeira aba…', tab: 'aba', tabs: 'abas', waitingFrame: 'aguardando primeiro frame…', blocked: 'bloqueado',
  st: { open: 'aberta', blocked: 'bloqueada', closed: 'fechada' }, copy: 'Copiar', copied: 'Copiado', copyFail: 'Selecione e copie',
  take: 'Assumir controle', reload: 'Recarregar', tabsLabel: 'Abas', release: 'Devolver ao bot', refused: 'link de controle já usado: só visualização', controlling: 'você está no controle', kb: 'Teclado da aba controlada', noControl: 'Inicie a execução com --interactive para assumir o controle', viewOnly: 'Abra o dashboard próprio desta execução para assumir o controle', none: 'Nenhum teste rodando', run: 'execução', runs: 'execuções',
  localText: n => `Há testes rodando neste computador (${n} ${n === 1 ? 'execução' : 'execuções'}).`, localLink: 'Abrir as execuções locais',
  html: {
    promptTitle: 'Autorize o acesso ao bot',
    promptText: 'O Chrome está perguntando se <b>e2ebot.ai</b> pode falar com apps deste computador. É assim que a página recebe as telas do bot de testes, que roda só na sua máquina.',
    promptStep: 'Clique em <b>Allow</b> (Permitir) no aviso abaixo da barra de endereço.',
    promptHelp: 'Não vê o aviso? Clique no ícone {tune} à esquerda de <b>e2ebot.ai</b> na barra de endereço e ligue <b>Apps on device</b>.',
    deniedTitle: 'Acesso ao bot bloqueado',
    deniedText: 'O Chrome está bloqueando o acesso de <b>e2ebot.ai</b> aos apps deste computador, então a página não recebe as telas do bot.',
    deniedStep1: 'Clique no ícone {tune} à esquerda de <b>e2ebot.ai</b> na barra de endereço.',
    deniedStep2: 'Ligue <b>Apps on device</b>.',
    deniedStep3: 'Pronto: a página conecta sozinha. Se não conectar, <button type="button" class="link" id="reload">recarregue a página</button>.',
    idleTitle: 'Nenhum bot rodando', startTitle: 'Inicie um bot',
    idleText: 'A permissão está OK, mas não há bot de testes rodando neste computador. Inicie uma execução no terminal:',
    idleWait: '<span class="dot"></span>Esperando o bot em 127.0.0.1:<span class="port"></span>. Esta página conecta sozinha quando ele iniciar.',
    homeWait: '<span class="dot"></span>Esperando execuções no índice local em 127.0.0.1:<span class="port"></span>. Um aviso aparece aqui quando uma começar.',
    unknownTitle: 'Sem conexão com o bot',
    unknownText: 'Este navegador não informa a permissão de rede local. Use o Chrome, ou confira se o bot está rodando:',
    rIdleTitle: 'Índice de execuções ausente',
    rIdleText: 'A permissão está OK, mas o índice de execuções não está rodando neste computador. Inicie-o no terminal:',
    rIdleWait: '<span class="dot"></span>Esperando o índice de execuções em 127.0.0.1:<span class="port"></span>. Esta página conecta sozinha quando ele iniciar.',
    noneTitle: 'Nenhum teste rodando',
    noneText: 'Nenhum teste rodando agora. Esta página mostra os testes quando eles começarem.',
    badPortTitle: 'Porta inválida',
    badPortText: 'A <b>porta</b> no endereço desta página deve ser um número de 1 a 65535. Use o link do dashboard que o bot mostra.',
  },
} : {
  badport: 'Invalid port', ok: '✓ Connected',
  connecting: 'Connecting to the bot', live: 'Bot connected', prompt: 'Waiting for Chrome permission', denied: 'Access blocked by Chrome', idle: 'No bot running', unknown: 'No connection to the bot',
  connectingText: 'Connecting to the bot…', liveText: 'Bot connected. Waiting for the first tab…', tab: 'tab', tabs: 'tabs', waitingFrame: 'waiting for the first frame…', blocked: 'blocked',
  st: { open: 'open', blocked: 'blocked', closed: 'closed' }, copy: 'Copy', copied: 'Copied', copyFail: 'Select and copy',
  'hub-noauth': 'Not connected', 'hub-auth': 'View expired', 'hub-replaced': 'Open in another tab', 'hub-stopped': 'Stopped', 'hub-lost': 'Connection lost', 'hub-none': 'No test runs', // hub mode (English only)
  take: 'Take control', reload: 'Reload', tabsLabel: 'Tabs', release: 'Give back to the bot', refused: 'control link already used: view only', controlling: 'you are in control', kb: 'Keyboard of the controlled tab', noControl: 'Start the run with --interactive to take control', viewOnly: "Open this run's own dashboard to take control", none: 'No test runs', run: 'run', runs: 'runs',
  localText: n => `Tests are running on this computer (${n} ${n === 1 ? 'run' : 'runs'}).`, localLink: 'Open local runs',
  html: null, // index.html is in English
};

const $ = id => document.getElementById(id);
function translate() {
  document.documentElement.lang = PT ? 'pt' : 'en';
  if (T.html) {
    const tune = document.querySelector('.kbd.tune')?.outerHTML || '';
    // Static strings from this file only (never data from the socket).
    document.querySelectorAll('[data-i18n]').forEach(el => { const h = T.html[el.dataset.i18n]; if (h) el.innerHTML = h.replace('{tune}', tune); });
  }
  document.querySelectorAll('.bw-page[data-ok]').forEach(el => { el.dataset.ok = T.ok; });
  document.querySelectorAll('.port').forEach(el => { el.textContent = HOME ? IDX_PORT : PORT; });
  document.body.classList.toggle('home', HOME);
  document.querySelectorAll('.copy').forEach(el => { el.textContent = T.copy; });
}

// A window (one BrowserContext) is one row: a bar, a tile per tab side by side (title line and live canvas), the active
// tab's event log. Every tab keeps its own canvas, frame state and log. Input always targets the active tab's tile.
// Everything per connection lives in a conn: { kind, port, url, runId, label, ws, wins, cards, early, section, ... }.
// wins: winKey -> window, cards: tabId -> tab, early: tabId -> what arrived before its tab. Single mode: one conn whose
// section is #grid. Runs mode: one conn per listed run (own section with a header) plus the index conn (no rows).
const conns = new Map(); let main = null; // main: the conn the legacy page state depends on (single: the run; runs: the index)
function mkConn(kind, port, runId, label, section) {
  const c = { kind, port, url: kind === 'index' ? URL_WS : `ws://127.0.0.1:${port}/live`, runId, label, ws: null, wins: new Map(), cards: new Map(), early: new Map(), section,
    delay: 250, fails: 0, everOpen: false, timer: null, booting: false, control: false, refused: false, helloKey: null, ready: false, hs: null, hsFails: 0, live: false, closed: false, bad: false };
  if (kind === 'run') {
    const hdr = el('div', 'rh', section); c.lab = el('b', 'rl', hdr); c.rid = el('span', 'rid', hdr); c.cnt = el('span', 'rn', hdr);
    c.lab.textContent = label; c.rid.textContent = runId; section.hidden = true;
  }
  return c;
}

function setState(s) {
  document.body.dataset.state = s; $('status').textContent = T[s];
  $('connecting-text').textContent = s === 'live' ? T.liveText : T.connectingText;
}
function layout() {
  let n = 0, any = false;
  for (const c of conns.values()) {
    n += c.cards.size; any ||= HUB || (RUNS ? c.live : c.wins.size > 0);
    if (c.cnt) c.cnt.textContent = c.cards.size + ' ' + (c.cards.size === 1 ? T.tab : T.tabs);
  }
  document.body.classList.toggle('has-cards', any);
  $('count').textContent = n ? n + ' ' + (n === 1 ? T.tab : T.tabs) : '';
  if (RUNS) { const r = conns.size; $('run').textContent = r ? r + ' ' + (r === 1 ? T.run : T.runs) : ''; }
}
const allWins = () => [...conns.values()].flatMap(c => [...c.wins.values()]);
const el = (tag, cls, p) => { const e = document.createElement(tag); if (cls) e.className = cls; if (p) p.append(e); return e; };
const hostOf = u => { try { return new URL(u).hostname; } catch { return ''; } };

function winOf(conn, key) {
  let w = conn.wins.get(key); if (w) return w;
  const row = el('div', 'row'), bar = el('div', 'bar', row), wl = el('span', 'wl', bar);
  const rb = el('button', 'reload', bar), h = el('h2', '', bar), btn = el('button', 'take', bar);
  wl.textContent = key.startsWith('tab:') ? '' : key;
  rb.type = btn.type = 'button'; rb.textContent = '↻'; rb.title = T.reload; rb.setAttribute('aria-label', T.reload); rb.hidden = true;
  const tiles = el('div', 'tiles', row), kb = el('textarea', 'kb', row), logs = el('div', 'logs', row);
  tiles.setAttribute('role', 'tablist'); tiles.setAttribute('aria-label', T.tabsLabel);
  conn.section.append(row);
  w = { conn, key, el: row, tiles, h, rb, btn, kb, logs, tabs: [], active: null, ctl: false, owned: null, comp: null, rel: new Map(), down: new Set(), keys: new Map(), vt: 0, vs: '' };
  // Observes the picture area of every tile (the one that changes size on take, give back and resize is the active one).
  w.ro = new ResizeObserver(() => { clearTimeout(w.vt); w.vt = setTimeout(() => sendView(w), 300); });
  conn.wins.set(key, w); wireInput(w); layout(); return w;
}
// info: the tab or blocked message (win, opener). A tab without a window (older runner) is a window of its own.
function card(conn, tabId, info) {
  let c = conn.cards.get(tabId); if (c) return c;
  const w = winOf(conn, typeof info.win === 'string' && info.win ? info.win : 'tab:' + tabId);
  const tile = el('div', 'tile', w.tiles), th = el('div', 'thead', tile), fav = el('span', 'fav', th), ttl = el('span', 'ttl', th);
  tile.setAttribute('role', 'tab'); tile.tabIndex = 0;
  const view = el('div', 'view', tile), cv = el('canvas', 'noframe', view), ph = el('div', 'ph', view), log = el('div', 'log hidden', w.logs);
  c = { w, tabId, tile, fav, ttl, view, cv, ph, log, url: '', title: '', status: 'open', opener: typeof info.opener === 'string' ? info.opener : null, n: 0, next: null, nextSeq: null, decoding: false, gen: 0, seq: null };
  conn.cards.set(tabId, c); w.tabs.push(c); w.ro.observe(view); wireCanvas(w, c);
  tile.addEventListener('click', () => { if (c.status !== 'closed') activate(w, c); });
  tile.addEventListener('keydown', e => { if (e.target === tile && (e.key === 'Enter' || e.key === ' ') && c.status !== 'closed') { e.preventDefault(); activate(w, c); } });
  head(c); if (!w.active || !conn.booting) activate(w, c); // a new tab takes focus, as in Chrome (a snapshot focuses the first)
  const e = conn.early.get(tabId); conn.early.delete(tabId);
  if (e) { e.evs.forEach(ev => addEvent(conn, tabId, ev)); if (e.frame) onFrame(conn, e.frame); }
  layout(); return c;
}
function headWin(w) {
  const c = w.active;
  w.h.textContent = c ? c.tabId + ' · ' + (T.st[c.status] || c.status) + (c.url ? ' · ' + c.url : '') : ''; w.h.title = c ? c.url : '';
  w.el.classList.toggle('blocked', c?.status === 'blocked'); w.el.classList.toggle('closed', c?.status === 'closed');
}
const head = c => {
  const w = c.w, host = hostOf(c.url), blocked = c.status === 'blocked';
  c.fav.textContent = host ? host[0].toUpperCase() : '·';
  c.ttl.textContent = blocked ? (HUB ? c.url || T.blocked : (host || c.tabId) + ' · ' + T.blocked) : c.status === 'closed' && c.lbl ? c.lbl : c.title || host || c.tabId; c.tile.title = c.ttl.textContent;
  c.tile.classList.toggle('blocked', blocked); c.tile.classList.toggle('closed', c.status === 'closed');
  c.tile.setAttribute('aria-disabled', c.status === 'closed'); c.tile.tabIndex = c.status === 'closed' ? -1 : 0;
  if (blocked) { c.next = null; c.gen++; c.cv.classList.add('noframe'); c.cv.width = 0; }
  c.ph.textContent = blocked ? T.blocked : T.waitingFrame;
  if (c.status !== 'open' && w.owned === c) lose(w);
  if (w.active === c) headWin(w);
  ctlUi(w);
};
// Scrolls the row sideways (only) so that c's tile is inside it; the page never scrolls.
function showTile(w, c) {
  const r = w.tiles.getBoundingClientRect(), t = c?.tile.getBoundingClientRect(); if (!t || !t.width) return;
  if (t.left < r.left) w.tiles.scrollLeft -= r.left - t.left; else if (t.right > r.right) w.tiles.scrollLeft += t.right - r.right;
}
// Makes c the shown tab. Control follows it: held keys go up and the old tab is released before the new one is taken.
function activate(w, c) {
  if (w.active === c) return;
  if (HUB) hubSwitch(w); else if (w.owned) letGo(w);
  resetKb(w); w.active = c;
  for (const t of w.tabs) {
    const on = t === c; t.cv.classList.toggle('active', on); t.log.classList.toggle('hidden', !on);
    t.tile.classList.toggle('active', on); t.tile.setAttribute('aria-selected', on);
  }
  showTile(w, c); // a new active tab must be visible in its row
  headWin(w); if (!HUB && w.ctl) retake(w); ctlUi(w);
}
function tabUpdate(conn, t) {
  if (!t || typeof t.tabId !== 'string' || !TAB_STATUS.has(t.status)) return;
  const c = card(conn, t.tabId, t); if (c.status === 'closed') return;
  const was = c.status; c.url = t.url || ''; c.title = typeof t.title === 'string' ? t.title : ''; c.status = t.status; head(c);
  if (was === 'blocked' && c.status === 'open' && c.w.ctl && c.w.active === c && !c.w.owned) retake(c.w); // unblocked: control resumes
}
// Where the focus goes when c goes away: its opener if still open, else the tab to its right, else to its left.
function successor(w, c) {
  const live = t => t !== c && t.status !== 'closed', i = w.tabs.indexOf(c);
  return w.tabs.find(t => live(t) && t.tabId === c.opener) || w.tabs.slice(i + 1).find(live) || w.tabs.slice(0, i).reverse().find(live);
}
function closeCard(conn, tabId) {
  const c = conn.cards.get(tabId); if (!c || c.status === 'closed') return;
  const w = c.w; if (HUB && c.status === 'blocked') c.lbl = c.url; c.status = 'closed'; c.next = null; c.gen++; head(c);
  if (w.active === c) { const n = successor(w, c); if (n) activate(w, n); }
  setTimeout(() => {
    if (conn.cards.get(tabId) !== c) return;
    const n = w.active === c ? successor(w, c) : null;
    conn.cards.delete(tabId); w.tabs.splice(w.tabs.indexOf(c), 1); w.ro.unobserve(c.view); c.tile.remove(); c.log.remove();
    if (w.active === c) { w.active = null; if (n) activate(w, n); else headWin(w); }
    if (!w.tabs.length) { clearTimeout(w.vt); w.ro.disconnect(); w.el.remove(); conn.wins.delete(w.key); ctlLayout(); }
    layout();
  }, CLOSED_CARD_MS);
}
const clock = ts => { const d = new Date(ts); return Number.isFinite(d.getTime()) ? d.toISOString().slice(11, 23) : '--:--:--.---'; };
// Something for a tab whose tab message has not arrived yet waits for it (bounded).
function earlyOf(conn, tabId) { let e = conn.early.get(tabId); if (!e && conn.early.size < 64) conn.early.set(tabId, e = { evs: [], frame: null }); return e; }
function addEvent(conn, tabId, ev) {
  if (!ev || typeof ev !== 'object') return;
  const c = conn.cards.get(tabId); if (!c) { const e = earlyOf(conn, tabId); if (e && e.evs.length < 50) e.evs.push(ev); return; }
  if (c.status === 'closed') return;
  // Safe coercion: only a string or number is shown (never a value whose toString or valueOf could run), else the field is dropped.
  const { type, docId, seq, ts, url, ...rest } = ev;
  let text; try { text = clock(typeof ts === 'number' || typeof ts === 'string' ? ts : undefined) + ' ' + (typeof type === 'string' || typeof type === 'number' ? type : '?') + ' ' + JSON.stringify(rest); } catch { return; }
  logLine(c, text);
}
function logLine(c, text) { // one line of a tab's log (the last 50 stay)
  const line = document.createElement('div'); line.textContent = text;
  const atBottom = c.log.scrollHeight - c.log.scrollTop - c.log.clientHeight < 20;
  c.log.append(line); while (c.log.childElementCount > 50) c.log.firstChild.remove(); if (atBottom) c.log.scrollTop = c.log.scrollHeight;
}
function reset(conn) {
  for (const w of conn.wins.values()) { clearTimeout(w.vt); w.ro.disconnect(); w.el.remove(); }
  conn.wins.clear(); conn.cards.clear(); conn.early.clear(); layout(); ctlLayout();
}
// Runner gone (Ctrl-C, crash, permission revoked): drop its tabs so the empty state shows, as after a reload.
function endRun(conn) {
  reset(conn); conn.control = false; conn.refused = false; conn.live = false;
  if (RUNS) { conn.section.hidden = true; layout(); } else { conn.runId = null; $('run').textContent = ''; showLocal(); }
}
function onFrame(conn, buf) {
  if (buf.byteLength < 3) return;
  const dv = new DataView(buf); const kind = dv.getUint8(0), n = dv.getUint16(1);
  const extra = kind === 2 ? 4 : kind === 1 ? 0 : -1; if (extra < 0 || 3 + n + extra > buf.byteLength) return;
  const tabId = new TextDecoder().decode(new Uint8Array(buf, 3, n));
  const c = conn.cards.get(tabId); if (!c) { const e = earlyOf(conn, tabId); if (e) e.frame = buf; return; }
  if (c.status === 'blocked' || c.status === 'closed') return;
  // One decode at a time per tab; frames that arrive meanwhile replace each other (only the newest is drawn).
  c.next = new Uint8Array(buf, 3 + n + extra); c.nextSeq = extra ? dv.getUint32(3 + n) : null;
  if (!c.decoding) drain(c);
}
async function drain(c) {
  c.decoding = true;
  while (c.next) {
    const jpeg = c.next, seq = c.nextSeq, gen = c.gen, ep = c.nextEp; c.next = null;
    let bmp; try { bmp = await createImageBitmap(new Blob([jpeg], { type: 'image/jpeg' })); } catch { continue; }
    if (HUB ? !current(c, ep) : gen !== c.gen || c.status !== 'open' || c.w.conn.cards.get(c.tabId) !== c) { bmp.close(); continue; }
    c.cv.width = bmp.width; c.cv.height = bmp.height; c.cv.getContext('2d').drawImage(bmp, 0, 0); bmp.close(); c.n++; c.seq = seq; c.cv.classList.remove('noframe');
  }
  c.decoding = false;
}

// ---- remote input -------------------------------------------------------------------------------------------------
// Control is per window (w.ctl, what the person asked for); w.owned is the tab the runner confirmed, always the active one.
const send = (w, o) => { if (HUB) return hubInput(w, o); const c = w.conn; if (c.ws && c.ws.readyState === WebSocket.OPEN && c.control) { c.ws.send(JSON.stringify(o)); return true; } return false; }; // true when sent
// Sends the stored session token, or else the claim, but only for the run this page is looking at.
function hello(conn, sock) {
  const runId = conn.runId; if (RUNS || !TOP || typeof runId !== 'string') return; // runs mode is view only
  const pick = k => { const v = store.get(k); if (!v) return null; const i = v.lastIndexOf('.'); if (v.slice(0, i) === runId) return v.slice(i + 1); store.del(k); return null; };
  const s = pick(KEY_SESSION), cl = s ? null : pick(KEY_CLAIM); const tok = s || cl; if (!tok) return;
  conn.helloKey = s ? KEY_SESSION : KEY_CLAIM; sock.send(JSON.stringify({ type: 'hello', control: tok }));
}
function onControl(conn, m) {
  if (RUNS) return;
  if (m.on === true) {
    conn.control = true; conn.refused = false;
    if (typeof m.session === 'string') { store.set(KEY_SESSION, conn.runId + '.' + m.session); store.del(KEY_CLAIM); }
  } else { conn.control = false; conn.refused = true; if (conn.helloKey) store.del(conn.helloKey); $('run').textContent = (conn.runId || '') + ' · ' + T.refused; }
  for (const w of conn.wins.values()) ctlUi(w);
}
// The tab input may go to: owned, still the active one and open.
const tgt = w => { const c = w.owned; return c && c === w.active && c.status === 'open' && (!HUB || (hub.held?.card === c && current(c, hub.held.ep))) ? c : null; };
function ctlUi(w) {
  const c = w.active, b = w.btn, cn = w.conn;
  b.textContent = w.ctl ? T.release : T.take; b.classList.toggle('on', w.ctl);
  if (cn.control) { b.disabled = false; b.title = ''; b.removeAttribute('aria-description'); b.hidden = !w.ctl && c?.status !== 'open'; }
  else { // no control: say why (the run was not started with --interactive, or its link was already used)
    const why = RUNS ? T.viewOnly : cn.refused ? T.refused : T.noControl; b.hidden = false; b.disabled = true; b.title = why; b.setAttribute('aria-description', why);
  }
  w.rb.hidden = !w.ctl; w.rb.disabled = !tgt(w);
}
// The controlled window's active tile fills the area under the header; everything else is hidden (CSS, by these classes).
function ctlLayout() {
  const big = w => w.ctl && (!HUB || hub.held?.card.w === w); // hub: a pending take keeps the other runs reachable
  const ws = allWins(), any = ws.some(big), tiles = [];
  for (const w of ws) if (big(w) && !w.el.classList.contains('ctl')) w.sl = w.tiles.scrollLeft; // the hidden tiles shrink the row: keep its scroll for give back
  for (const w of ws) { if (!big(w) && w.el.classList.contains('ctl') && w.sl !== undefined) tiles.push(w); w.el.classList.toggle('ctl', !!big(w)); }
  document.body.classList.toggle('has-ctl', any);
  for (const w of tiles) { w.tiles.scrollLeft = w.sl; w.sl = undefined; showTile(w, w.active); } // control may have followed a popup // after the layout is back (the row is shown again)
}
// Device pixels of the active tile's picture area, clamped as the runner does.
function size(w) {
  const r = (w.active?.view || w.el).getBoundingClientRect(), d = window.devicePixelRatio || 1, cl = (v, a, b) => Math.min(b, Math.max(a, Math.round(v)));
  return { w: cl(r.width * d, 320, 2560), h: cl(r.height * d, 240, 1600) };
}
function retake(w) {
  const c = w.active; if (!c || c.status !== 'open') return;
  const v = size(w); w.vs = v.w + 'x' + v.h; send(w, { type: 'take', tabId: c.tabId, ...v }); w.kb.focus({ preventScroll: true });
}
function sendView(w) {
  const c = tgt(w); if (!c) return;
  const v = size(w), s = v.w + 'x' + v.h; if (s === w.vs) return; w.vs = s; send(w, { type: 'view', tabId: c.tabId, ...v });
}
// The runner answers every release with exactly one mine:false: count it only when it was really sent.
function relTab(w, c) { if (send(w, { type: 'release', tabId: c.tabId })) w.rel.set(c.tabId, (w.rel.get(c.tabId) || 0) + 1); }
// Control moves away from the owned tab (or ends): held keys go up, then the runner lets go of held buttons.
function letGo(w) {
  const c = w.owned; if (c) { for (const k of w.keys.values()) send(w, { type: 'key', tabId: c.tabId, action: 'up', key: k }); relTab(w, c); }
  lose(w);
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
function giveBack(w) { letGo(w); w.ctl = false; ctlUi(w); ctlLayout(); }
function takeWin(w) {
  for (const o of w.conn.wins.values()) if (o !== w && o.ctl) giveBack(o); // one controlled window at a time
  w.ctl = true; ctlUi(w); ctlLayout(); retake(w); // the big layout first: the size sent is the expanded tile's
}
function onOwner(conn, m) {
  const c = conn.cards.get(m.tabId); if (!c) return; const w = c.w;
  if (m.mine === true) {
    if (w.ctl && w.active === c && c.status === 'open') { w.owned = c; ctlUi(w); w.kb.focus({ preventScroll: true }); }
    else relTab(w, c); // control moved on while the take was in flight
    return;
  }
  const n = w.rel.get(c.tabId) || 0; if (n) { w.rel.set(c.tabId, n - 1); return; } // answer to our own release
  if (w.owned === c) lose(w); // taken elsewhere, blocked or closed
  ctlUi(w); ctlLayout();
  // Refused or taken elsewhere: back to view only. Later, so that a close or block (its message follows) keeps control.
  setTimeout(() => { if (w.ctl && !w.owned && w.active === c && c.status === 'open' && conn.cards.get(c.tabId) === c) { w.ctl = false; ctlUi(w); ctlLayout(); } }, 250);
}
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
const TEXT_MAX = HUB ? Infinity : 4096; // hub mode splits long text in chunks instead (hubInput)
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
    const p = at(c, e, true); if (p) send(w, { type: 'mouse', tabId: c.tabId, action: 'up', button: b, clicks: Math.min(3, Math.max(1, e.detail || 1)), ...p }); else if (HUB) hubGive(); // no geometry: give back
  });
  cv.addEventListener('pointercancel', () => { if (HUB && w.down.size) hubGive(); });
  cv.addEventListener('contextmenu', e => { if (on()) e.preventDefault(); });
  cv.addEventListener('wheel', e => {
    if (!on()) return; e.preventDefault(); const p = at(c, e, false); if (!p) return;
    const u = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? cv.getBoundingClientRect().height : 1;
    const m = { type: 'wheel', tabId: c.tabId, dx: e.deltaX * u, dy: e.deltaY * u, ...p };
    if (!HUB) return void send(w, m);
    if (wheel) { wheel.dx += m.dx; wheel.dy += m.dy; Object.assign(wheel, { x: m.x, y: m.y, seq: m.seq }); } else wheel = m; // one message per frame
    if (!raf2) raf2 = requestAnimationFrame(() => { raf2 = 0; if (wheel && on()) send(w, wheel); wheel = null; });
  }, { passive: false });
}
function wireInput(w) {
  const { btn, rb } = w;
  btn.addEventListener('click', () => { if (HUB) hubToggle(w); else if (w.ctl) giveBack(w); else takeWin(w); });
  rb.addEventListener('click', () => { const c = tgt(w); if (c) send(w, { type: 'reload', tabId: c.tabId }); });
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
    if (mine && e.data) send(w, { type: 'text', tabId: c.tabId, text: e.data.slice(0, TEXT_MAX) }); kb.value = '';
  });
  kb.addEventListener('input', e => { if (e.isComposing) return; if (!cur()) { kb.value = ''; return; } const c = tgt(w); if (c && kb.value) send(w, { type: 'text', tabId: c.tabId, text: kb.value.slice(0, TEXT_MAX) }); kb.value = ''; });
  kb.addEventListener('paste', e => { e.preventDefault(); const t = e.clipboardData?.getData('text/plain') || '', c = cur() && tgt(w); if (c && t) send(w, { type: 'text', tabId: c.tabId, text: t.slice(0, TEXT_MAX) }); });
  kb.addEventListener('blur', () => { if (!cur()) return; if (HUB && w.down.size) hubGive(); const c = tgt(w); if (c) for (const k of w.keys.values()) send(w, { type: 'key', tabId: c.tabId, action: 'up', key: k }); w.keys.clear(); });
}

const HANDSHAKE_MS = [5000, 10000, 20000, 30000]; // a run socket must send its snapshot within this time; longer after each failed try
function connect(c) {
  clearTimeout(c.timer); c.timer = null;
  if (c.closed || (c.ws && c.ws.readyState <= WebSocket.OPEN)) return; // one socket at a time
  c.ready = false; let opened = false; const sock = c.ws = new WebSocket(c.url); sock.binaryType = 'arraybuffer';
  sock.onopen = () => { opened = true; c.everOpen = true; c.fails = 0; if (c.kind !== 'run') c.delay = 250; if (c.kind === 'main') setState('live');
    if (c.kind === 'run') c.hs = setTimeout(() => { if (c.ws === sock && !c.ready) failHandshake(c, sock); }, HANDSHAKE_MS[Math.min(c.hsFails, HANDSHAKE_MS.length - 1)]); }; // a run is live at its snapshot, the index at its first list; no valid snapshot in time: close and retry later
  sock.onmessage = e => {
    if (c.ws !== sock) return;
    if (typeof e.data !== 'string') { if (c.kind !== 'index' && c.ready) onFrame(c, e.data); return; } // nothing binary before the snapshot
    let m; try { m = JSON.parse(e.data); } catch { return; }
    if (!m || typeof m !== 'object') return;
    if (c.kind === 'index') return void onRuns(m);
    if (!c.ready && m.type !== 'snapshot') return; // nothing before the snapshot
    if (m.type === 'snapshot') onSnapshot(c, sock, m);
    else if (m.type === 'control') onControl(c, m);
    else if (m.type === 'owner') onOwner(c, m);
    else if (m.type === 'tab') tabUpdate(c, m.tab);
    else if (m.type === 'event') addEvent(c, m.tabId, m.ev);
    else if (m.type === 'blocked') { const k = card(c, m.tabId, m); if (k.status !== 'closed') { if (typeof m.url === 'string') k.url = m.url; k.status = 'blocked'; head(k); } }
    else if (m.type === 'closed') closeCard(c, m.tabId);
  };
  sock.onclose = async () => {
    if (c.ws !== sock) return; // replaced by a newer socket: it owns state and retries
    const was = c.ready; clearTimeout(c.hs); c.ready = false; c.ws = null; if (!opened) c.fails++; else if (c.kind === 'index') dropRuns(); else endRun(c);
    if (c.kind === 'run') { // the index still lists it: try again
      if (c.closed || c.bad || c.timer) return;
      if (was) { c.timer = setTimeout(() => connect(c), c.delay); c.delay = Math.min(c.delay * 2, 2000); } // it had sent a valid snapshot
      else retryRun(c); // closed or refused before any valid snapshot: same backoff as a timeout
      return;
    }
    const st = await lnaState();
    if (c.ws) return; // a new socket started while the permission was read
    showDown(st);
    if (!c.timer) { c.timer = setTimeout(() => connect(c), c.delay); c.delay = Math.min(c.delay * 2, 2000); }
  };
  sock.onerror = () => {};
}
const RETRY_MS = [2000, 5000, 10000, 30000]; // a listed run that sent no valid snapshot is tried again, slower each time
function retryRun(c) { // one backoff for every failure before a valid snapshot; only a valid snapshot resets it
  if (!c.closed && !c.bad) { clearTimeout(c.timer); c.timer = setTimeout(() => connect(c), RETRY_MS[Math.min(c.hsFails++, RETRY_MS.length - 1)]); }
}
function failHandshake(c, sock) {
  clearTimeout(c.hs); c.ready = false; c.ws = null; try { sock.close(); } catch {} endRun(c); retryRun(c);
}
const optStr = v => v === undefined || typeof v === 'string';
const TAB_STATUS = new Set(['open', 'blocked']); // what the live server puts in a tab (a closed tab has its own message)
const validTab = t => t && typeof t === 'object' && typeof t.tabId === 'string' && TAB_STATUS.has(t.status) && optStr(t.url) && optStr(t.title);
// The envelope and the tabs are strict (unique ids, known status). An event row that cannot render is skipped, not fatal.
const validSnapshot = m => (m.runId === undefined || typeof m.runId === 'string') && Array.isArray(m.tabs) && m.tabs.every(validTab)
  && new Set(m.tabs.map(t => t.tabId)).size === m.tabs.length && (m.events === undefined || Array.isArray(m.events));
function onSnapshot(c, sock, m) {
  if (!validSnapshot(m) || (RUNS && typeof m.runId !== 'string')) { failHandshake(c, sock); return; } // invalid or no run id: try again later; checked before anything else
  if (RUNS && m.runId !== c.runId) { // a valid snapshot of another run than the index listed: show nothing, never retry
    c.bad = true; c.ws = null; clearTimeout(c.hs); sock.close(); endRun(c); return;
  }
  try {
    reset(c); c.control = false; c.refused = false;
    if (RUNS) { c.live = true; c.section.hidden = false; } else { c.runId = m.runId; $('run').textContent = c.runId || ''; showLocal(); }
    c.booting = true; try { m.tabs.forEach(t => tabUpdate(c, t)); } finally { c.booting = false; }
    (m.events || []).forEach(x => { if (x && typeof x === 'object' && typeof x.tabId === 'string') addEvent(c, x.tabId, x.ev); }); hello(c, sock); layout();
  } catch { failHandshake(c, sock); return; } // rendering threw: close and retry, never stay half-ready
  clearTimeout(c.hs); c.ready = true; c.hsFails = 0; c.delay = 250; // only a snapshot that rendered resets the backoff
}
// The runs index sent its full list: connect to the new runs, drop the ones that are gone.
// The valid runs of an index message, newest MAX_RUNS (it sends oldest first), keyed runId:port; null for another message.
function runList(m) {
  if (m.type !== 'runs' || !Array.isArray(m.runs)) return null;
  const all = new Map();
  for (const r of m.runs) {
    if (!r || typeof r !== 'object' || typeof r.runId !== 'string' || !r.runId || r.runId.length > 64 || !Number.isInteger(r.port) || r.port < 1 || r.port > 65535 || typeof r.label !== 'string') continue;
    all.set(r.runId + ':' + r.port, r);
  }
  return new Map([...all].slice(-MAX_RUNS));
}
function onRuns(m) {
  const list = runList(m); if (!list) return;
  if (HOME) { localRuns = list; showLocal(); setState('idle'); return; } // never connects to the runs: the start page, plus the banner while runs exist
  for (const [k, c] of [...conns]) if (!list.has(k)) removeConn(k, c);
  for (const [k, r] of list) {
    const label = r.label.slice(0, 200); let c = conns.get(k);
    if (!c) { c = mkConn('run', r.port, r.runId, label, el('section', 'run', $('grid'))); conns.set(k, c); connect(c); }
    else if (c.label !== label) { c.label = label; c.lab.textContent = label; }
  }
  setState(list.size ? 'live' : 'none'); layout();
}
function removeConn(k, c) {
  c.closed = true; clearTimeout(c.timer); clearTimeout(c.hs); const s = c.ws; c.ws = null; if (s) s.close();
  reset(c); c.section.remove(); conns.delete(k); layout();
}
const dropRuns = () => { for (const [k, c] of [...conns]) removeConn(k, c); if (HOME) { localRuns = null; showLocal(); } };

// ---- home and single-run page: banner for the runs of this computer ----------------------------------------------
// A peek socket (?peek=1) to the runs index: the index lists the runs but does not count it as a viewer (it neither
// keeps an idle index alive nor makes `npx e2ebot watch` think /local is open). The banner shows whenever the index
// lists a run (the one on this page included); its link opens /local (with the index port when it is not the default).
let localRuns = null; // runList() of the last index message, null while the index is not reachable
function showLocal() {
  const b = $('local'); if (!b) return;
  const all = localRuns ? [...localRuns.values()] : [];
  b.hidden = !all.length; if (HOME) document.body.classList.toggle('has-runs', !!all.length); // home: "Start a bot" under the banner
  b.querySelector('.ln').textContent = T.localText(all.length); b.querySelector('.la').textContent = T.localLink;
  b.querySelector('.la').href = '/local' + (IDX_PORT === 3223 ? '' : '?port=' + IDX_PORT);
}
function peekIndex(delay = 2000) {
  let opened = false; const sock = new WebSocket(`ws://127.0.0.1:${IDX_PORT}/runs?peek=1`);
  sock.onopen = () => { opened = true; };
  sock.onmessage = e => { if (typeof e.data !== 'string') return; let m; try { m = JSON.parse(e.data); } catch { return; } const l = m && typeof m === 'object' ? runList(m) : null; if (l) { localRuns = l; showLocal(); } };
  sock.onclose = () => { localRuns = null; showLocal(); const d = opened ? 2000 : delay; setTimeout(() => peekIndex(Math.min(d * 2, 30000)), d); }; // not running: slower and slower, up to 30 s
  sock.onerror = () => {};
}

// Chrome Local Network Access permission. Name differs across versions; first one the browser knows wins.
// A dashboard served from loopback itself (self-hosted on localhost) needs no permission, whatever Chrome reports.
const LOOPBACK_PAGE = ['127.0.0.1', 'localhost', '[::1]'].includes(location.hostname);
let lnaPerm = null, lnaQuery = null;
const effective = s => (LOOPBACK_PAGE && s === 'prompt' ? 'granted' : s);
function lnaState() { return (lnaPerm ? Promise.resolve(lnaPerm.state) : (lnaQuery ||= queryLna())).then(effective); }
async function queryLna() {
  for (const name of ['loopback-network', 'local-network-access', 'local-network']) {
    try {
      const p = await navigator.permissions.query({ name });
      lnaPerm = p;
      p.onchange = () => onPermChange(effective(p.state));
      return p.state;
    } catch {}
  }
  return 'unknown';
}
// Grant: drop a socket that may still hang on the old decision and connect now. Revoke/reset: drop the live socket.
function onPermChange(state) {
  const old = main.ws; main.ws = null; clearTimeout(main.timer); main.timer = null;
  if (old) { old.onclose = null; old.close(); if (main.kind === 'index') dropRuns(); else endRun(main); }
  if (state === 'granted') { main.delay = 250; setState('connecting'); connect(main); }
  else { showDown(state); main.timer = setTimeout(() => connect(main), 2000); }
}
function showDown(state) {
  if (main.ws && main.ws.readyState === WebSocket.OPEN) return; // still live
  if (state === 'denied') setState('denied');
  else if (state === 'prompt') setState('prompt');
  else if (state === 'granted') setState('idle');
  else setState(!main.everOpen && main.fails >= 3 ? 'unknown' : main.everOpen ? 'idle' : 'connecting');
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
  const cn = mkConn('run', location.port, r.runId, r.label.slice(0, 200), el('section', 'run', $('grid')));
  Object.assign(cn, { S, run: r.run, interactive: r.interactive, control: r.interactive, synced: false, n: 0 });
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
  endControl(c); dispose(c); c.log.replaceChildren(); c.title = c.url = ''; c.ttl.textContent = '';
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
    const c = cn.cards.get(m.tabId); if (c && current(c, m.ep)) addEvent(cn, m.tabId, m.ev);
  }),
  'take-reply': (S, m) => reply(S, m, 'take'),
  'release-reply': (S, m) => reply(S, m, 'release'),
  lost: (S, m) => {
    const cn = runOf(S, m); if (!cn) return;
    if (!isStr(m.tabId) || !isStr(m.why)) Bad();
    const c = cn.cards.get(m.tabId), h = hub.held; if (!c || !h || h.card !== c || h.lease !== m.lease) return;
    hub.held = hub.want = null; if (m.why === 'taken') logLine(c, 'Control taken by another view.'); step();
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
      hub.want = null; logLine(r.card, `Control not available (${why})`);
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
  if (w.ctl) return hubGive();
  const c = w.active; if (!c || c.status !== 'open' || !c.w.conn.interactive || !hub.cur) return;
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
    if (n++ === 32) { logLine(c, 'Paste too large'); break; }
    let j = Math.min(i + 2048, t.length);
    if (j < t.length && (t.charCodeAt(j) & 0xfc00) === 0xdc00 && (t.charCodeAt(j - 1) & 0xfc00) === 0xd800) j--;
    wire({ ...o, text: t.slice(i, j) }); i = j;
  }
  return true;
}

translate();
document.querySelectorAll('.run-cmd').forEach(el => { el.textContent = RUN_CMD; });
document.querySelectorAll('.copy').forEach(b => b.addEventListener('click', async () => {
  try { await navigator.clipboard.writeText(RUN_CMD); b.textContent = T.copied; b.classList.add('ok'); }
  catch { b.textContent = T.copyFail; }
  clearTimeout(b.t); b.t = setTimeout(() => { b.textContent = T.copy; b.classList.remove('ok'); }, 1800);
}));
$('reload').addEventListener('click', () => location.reload());

if (HUB) { setState('connecting'); hubStart(); }
else if (BAD_PORT) setState('badport');
else {
  setState('connecting');
  if (RUNS || HOME) main = mkConn('index', PORT, null, '', $('grid'));
  else { main = mkConn('main', PORT, null, '', $('grid')); conns.set('main', main); if (IDX_PORT) peekIndex(); }
  // Show the permission state right away (the first socket may hang while Chrome's prompt is open).
  lnaState().then(s => { if (s === 'prompt' || s === 'denied') showDown(s); });
  connect(main);
}
