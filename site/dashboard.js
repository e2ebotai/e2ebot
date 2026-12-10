// e2e.bot dashboard: connects to the local live server and shows one card per browser window (its tabs in a strip).
const qp = new URLSearchParams(location.search).get('port');
const BAD_PORT = qp !== null && !(/^\d{1,5}$/.test(qp) && +qp >= 1 && +qp <= 65535); // shown as an error, never guessed
const PORT = qp !== null && !BAD_PORT ? +qp : 8787;
const URL_WS = `ws://127.0.0.1:${PORT}/live`;
// Command shown in the "no bot running" state.
const RUN_CMD = 'npx e2e.bot demo' + (PORT === 8787 ? '' : ' --port ' + PORT);
const CLOSED_CARD_MS = 4000; // a closed tab's card stays (dimmed) this long, then goes away

// Remote input (runner started with --interactive). The runner's control link carries a single-use claim in the
// fragment (#control=<runId>.<token>): it is read once, removed from the address bar and kept in sessionStorage per
// port; the first hello trades it for a session token (kept the same way) that reconnects reuse. Never in a frame.
const KEY_CLAIM = 'e2e.bot.claim.' + PORT, KEY_SESSION = 'e2e.bot.session.' + PORT;
const store = { get: k => { try { return sessionStorage.getItem(k); } catch { return null; } }, set: (k, v) => { try { sessionStorage.setItem(k, v); } catch {} }, del: k => { try { sessionStorage.removeItem(k); } catch {} } };
{
  const m = /^#control=([^&]+)$/.exec(location.hash);
  if (m) { try { store.set(KEY_CLAIM, decodeURIComponent(m[1])); } catch {} history.replaceState(null, '', location.pathname + location.search); }
}
const TOP = window.top === window; // framed by another page: never take control (clickjacking)
let control = false, helloKey = null;

const PT = (navigator.languages?.[0] || navigator.language || '').toLowerCase().startsWith('pt');
const T = PT ? {
  badport: 'Porta inválida', ok: '✓ Conectado',
  connecting: 'Conectando ao bot', live: 'Bot conectado', prompt: 'Aguardando permissão do Chrome', denied: 'Acesso bloqueado pelo Chrome', idle: 'Nenhum bot rodando', unknown: 'Sem conexão com o bot',
  connectingText: 'Conectando ao bot…', liveText: 'Bot conectado. Aguardando a primeira aba…', tab: 'aba', tabs: 'abas', waitingFrame: 'aguardando primeiro frame…', blocked: 'bloqueado',
  st: { open: 'aberta', blocked: 'bloqueada', closed: 'fechada' }, copy: 'Copiar', copied: 'Copiado', copyFail: 'Selecione e copie',
  take: 'Assumir controle', reload: 'Recarregar', strip: 'Abas', release: 'Devolver ao bot', refused: 'link de controle já usado: só visualização', controlling: 'você está no controle', kb: 'Teclado da aba controlada',
  html: {
    promptTitle: 'Autorize o acesso ao bot',
    promptText: 'O Chrome está perguntando se <b>e2e.bot</b> pode falar com apps deste computador. É assim que a página recebe as telas do bot de testes, que roda só na sua máquina.',
    promptStep: 'Clique em <b>Allow</b> (Permitir) no aviso abaixo da barra de endereço.',
    promptHelp: 'Não vê o aviso? Clique no ícone {tune} à esquerda de <b>e2e.bot</b> na barra de endereço e ligue <b>Apps on device</b>.',
    deniedTitle: 'Acesso ao bot bloqueado',
    deniedText: 'O Chrome está bloqueando o acesso de <b>e2e.bot</b> aos apps deste computador, então a página não recebe as telas do bot.',
    deniedStep1: 'Clique no ícone {tune} à esquerda de <b>e2e.bot</b> na barra de endereço.',
    deniedStep2: 'Ligue <b>Apps on device</b>.',
    deniedStep3: 'Pronto: a página conecta sozinha. Se não conectar, <button type="button" class="link" id="reload">recarregue a página</button>.',
    idleTitle: 'Nenhum bot rodando',
    idleText: 'A permissão está OK, mas não há bot de testes rodando neste computador. Inicie uma execução no terminal:',
    idleWait: '<span class="dot"></span>Esperando o bot em 127.0.0.1:<span class="port"></span>. Esta página conecta sozinha quando ele iniciar.',
    unknownTitle: 'Sem conexão com o bot',
    unknownText: 'Este navegador não informa a permissão de rede local. Use o Chrome, ou confira se o bot está rodando:',
    badPortTitle: 'Porta inválida',
    badPortText: 'A <b>porta</b> no endereço desta página deve ser um número de 1 a 65535. Use o link do dashboard que o bot mostra.',
  },
} : {
  badport: 'Invalid port', ok: '✓ Connected',
  connecting: 'Connecting to the bot', live: 'Bot connected', prompt: 'Waiting for Chrome permission', denied: 'Access blocked by Chrome', idle: 'No bot running', unknown: 'No connection to the bot',
  connectingText: 'Connecting to the bot…', liveText: 'Bot connected. Waiting for the first tab…', tab: 'tab', tabs: 'tabs', waitingFrame: 'waiting for the first frame…', blocked: 'blocked',
  st: { open: 'open', blocked: 'blocked', closed: 'closed' }, copy: 'Copy', copied: 'Copied', copyFail: 'Select and copy',
  take: 'Take control', reload: 'Reload', strip: 'Tabs', release: 'Give back to the bot', refused: 'control link already used: view only', controlling: 'you are in control', kb: 'Keyboard of the controlled tab',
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
  document.querySelectorAll('.port').forEach(el => { el.textContent = PORT; });
  document.querySelectorAll('.copy').forEach(el => { el.textContent = T.copy; });
}

// A window (one BrowserContext) is one card: tab strip, toolbar, the active tab's picture, its event log. Every tab
// keeps its own canvas, frame state and log; only the active one is shown. Input always targets the active tab.
const wins = new Map(), cards = new Map(), early = new Map(); // winKey -> window, tabId -> tab, tabId -> what arrived before its tab
let runId = null, delay = 250, fails = 0, everOpen = false, timer = null, ws = null, booting = false;

function setState(s) {
  document.body.dataset.state = s; $('status').textContent = T[s];
  $('connecting-text').textContent = s === 'live' ? T.liveText : T.connectingText;
}
function layout() {
  const n = wins.size; document.body.classList.toggle('has-cards', n > 0);
  const cols = n <= 1 ? 1 : n <= 4 ? 2 : n <= 9 ? 3 : 4;
  const g = $('grid').style; g.setProperty('--cols', cols); g.setProperty('--rows', Math.max(1, Math.ceil(n / cols)));
  $('count').textContent = cards.size ? cards.size + ' ' + (cards.size === 1 ? T.tab : T.tabs) : '';
}
const el = (tag, cls, p) => { const e = document.createElement(tag); if (cls) e.className = cls; if (p) p.append(e); return e; };
const hostOf = u => { try { return new URL(u).hostname; } catch { return ''; } };

function winOf(key) {
  let w = wins.get(key); if (w) return w;
  const card = el('div', 'card'), strip = el('div', 'strip', card), bar = el('div', 'bar', card);
  strip.setAttribute('role', 'tablist'); strip.setAttribute('aria-label', T.strip);
  const rb = el('button', 'reload', bar), h = el('h2', '', bar), btn = el('button', 'take', bar);
  rb.type = btn.type = 'button'; rb.textContent = '↻'; rb.title = T.reload; rb.setAttribute('aria-label', T.reload); rb.hidden = true;
  const view = el('div', 'view', card), kb = el('textarea', 'kb', card), logs = el('div', 'logs', card);
  $('grid').append(card);
  w = { key, el: card, strip, h, rb, btn, view, kb, logs, tabs: [], active: null, ctl: false, owned: null, comp: null, rel: new Map(), down: new Set(), keys: new Map(), vt: 0, vs: '' };
  w.ro = new ResizeObserver(() => { clearTimeout(w.vt); w.vt = setTimeout(() => sendView(w), 300); }); w.ro.observe(view);
  wins.set(key, w); wireInput(w); layout(); return w;
}
// info: the tab or blocked message (win, opener). A tab without a window (older runner) is a window of its own.
function card(tabId, info) {
  let c = cards.get(tabId); if (c) return c;
  const w = winOf(typeof info.win === 'string' && info.win ? info.win : 'tab:' + tabId);
  const tabEl = el('button', 'tab', w.strip), fav = el('span', 'fav', tabEl), ttl = el('span', 'ttl', tabEl);
  tabEl.type = 'button'; tabEl.setAttribute('role', 'tab');
  const cv = el('canvas', 'noframe hidden', w.view), ph = el('div', 'ph hidden', w.view), log = el('div', 'log hidden', w.logs);
  c = { w, tabId, tabEl, fav, ttl, cv, ph, log, url: '', title: '', status: 'open', opener: typeof info.opener === 'string' ? info.opener : null, n: 0, next: null, nextSeq: null, decoding: false, gen: 0, seq: null };
  cards.set(tabId, c); w.tabs.push(c); wireCanvas(w, c); tabEl.addEventListener('click', () => { if (c.status !== 'closed') activate(w, c); });
  head(c); if (!w.active || !booting) activate(w, c); // a new tab takes focus, as in Chrome (a snapshot focuses the first)
  const e = early.get(tabId); early.delete(tabId);
  if (e) { e.evs.forEach(ev => addEvent(tabId, ev)); if (e.frame) onFrame(e.frame); }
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
  c.ttl.textContent = blocked ? (host || c.tabId) + ' · ' + T.blocked : c.title || host || c.tabId; c.tabEl.title = c.ttl.textContent;
  c.tabEl.classList.toggle('blocked', blocked); c.tabEl.classList.toggle('closed', c.status === 'closed');
  c.tabEl.disabled = c.status === 'closed'; c.tabEl.setAttribute('aria-disabled', c.status === 'closed');
  if (blocked) { c.next = null; c.gen++; c.cv.classList.add('noframe'); c.cv.width = 0; }
  c.ph.textContent = blocked ? T.blocked : T.waitingFrame;
  if (c.status !== 'open' && w.owned === c) lose(w);
  if (w.active === c) headWin(w);
  ctlUi(w);
};
// Makes c the shown tab. Control follows it: held keys go up and the old tab is released before the new one is taken.
function activate(w, c) {
  if (w.active === c) return;
  if (w.owned) letGo(w);
  resetKb(w); w.active = c;
  for (const t of w.tabs) {
    const on = t === c; t.cv.classList.toggle('active', on); t.cv.classList.toggle('hidden', !on); t.ph.classList.toggle('hidden', !on); t.log.classList.toggle('hidden', !on);
    t.tabEl.classList.toggle('active', on); t.tabEl.setAttribute('aria-selected', on);
  }
  headWin(w); if (w.ctl) retake(w); ctlUi(w);
}
function tabUpdate(t) {
  if (!t || typeof t.tabId !== 'string') return;
  const c = card(t.tabId, t); if (c.status === 'closed') return;
  const was = c.status; c.url = t.url || ''; c.title = typeof t.title === 'string' ? t.title : ''; c.status = t.status; head(c);
  if (was === 'blocked' && c.status === 'open' && c.w.ctl && c.w.active === c && !c.w.owned) retake(c.w); // unblocked: control resumes
}
// Where the focus goes when c goes away: its opener if still open, else the tab to its right, else to its left.
function successor(w, c) {
  const live = t => t !== c && t.status !== 'closed', i = w.tabs.indexOf(c);
  return w.tabs.find(t => live(t) && t.tabId === c.opener) || w.tabs.slice(i + 1).find(live) || w.tabs.slice(0, i).reverse().find(live);
}
function closeCard(tabId) {
  const c = cards.get(tabId); if (!c || c.status === 'closed') return;
  const w = c.w; c.status = 'closed'; c.next = null; c.gen++; head(c);
  if (w.active === c) { const n = successor(w, c); if (n) activate(w, n); }
  setTimeout(() => {
    if (cards.get(tabId) !== c) return;
    const n = w.active === c ? successor(w, c) : null;
    cards.delete(tabId); w.tabs.splice(w.tabs.indexOf(c), 1); c.tabEl.remove(); c.cv.remove(); c.ph.remove(); c.log.remove();
    if (w.active === c) { w.active = null; if (n) activate(w, n); else headWin(w); }
    if (!w.tabs.length) { clearTimeout(w.vt); w.ro.disconnect(); w.el.remove(); wins.delete(w.key); ctlLayout(); }
    layout();
  }, CLOSED_CARD_MS);
}
const clock = ts => { const d = new Date(ts); return Number.isFinite(d.getTime()) ? d.toISOString().slice(11, 23) : '--:--:--.---'; };
// Something for a tab whose tab message has not arrived yet waits for it (bounded).
function earlyOf(tabId) { let e = early.get(tabId); if (!e && early.size < 64) early.set(tabId, e = { evs: [], frame: null }); return e; }
function addEvent(tabId, ev) {
  if (!ev || typeof ev !== 'object') return;
  const c = cards.get(tabId); if (!c) { const e = earlyOf(tabId); if (e && e.evs.length < 50) e.evs.push(ev); return; }
  if (c.status === 'closed') return;
  const { type, docId, seq, ts, url, ...rest } = ev;
  const line = document.createElement('div'); line.textContent = clock(ts) + ' ' + type + ' ' + JSON.stringify(rest);
  const atBottom = c.log.scrollHeight - c.log.scrollTop - c.log.clientHeight < 20;
  c.log.append(line); while (c.log.childElementCount > 50) c.log.firstChild.remove(); if (atBottom) c.log.scrollTop = c.log.scrollHeight;
}
function reset() {
  for (const w of wins.values()) { clearTimeout(w.vt); w.ro.disconnect(); w.el.remove(); }
  wins.clear(); cards.clear(); early.clear(); layout(); ctlLayout();
}
// Runner gone (Ctrl-C, crash, permission revoked): drop its tabs so the empty state shows, as after a reload.
function endRun() { reset(); runId = null; control = false; $('run').textContent = ''; }
function onFrame(buf) {
  if (buf.byteLength < 3) return;
  const dv = new DataView(buf); const kind = dv.getUint8(0), n = dv.getUint16(1);
  const extra = kind === 2 ? 4 : kind === 1 ? 0 : -1; if (extra < 0 || 3 + n + extra > buf.byteLength) return;
  const tabId = new TextDecoder().decode(new Uint8Array(buf, 3, n));
  const c = cards.get(tabId); if (!c) { const e = earlyOf(tabId); if (e) e.frame = buf; return; }
  if (c.status === 'blocked' || c.status === 'closed') return;
  // One decode at a time per tab; frames that arrive meanwhile replace each other (only the newest is drawn).
  c.next = new Uint8Array(buf, 3 + n + extra); c.nextSeq = extra ? dv.getUint32(3 + n) : null;
  if (!c.decoding) drain(c);
}
async function drain(c) {
  c.decoding = true;
  while (c.next) {
    const jpeg = c.next, seq = c.nextSeq, gen = c.gen; c.next = null;
    let bmp; try { bmp = await createImageBitmap(new Blob([jpeg], { type: 'image/jpeg' })); } catch { continue; }
    if (gen !== c.gen || c.status !== 'open' || cards.get(c.tabId) !== c) { bmp.close(); continue; }
    c.cv.width = bmp.width; c.cv.height = bmp.height; c.cv.getContext('2d').drawImage(bmp, 0, 0); bmp.close(); c.n++; c.seq = seq; c.cv.classList.remove('noframe');
  }
  c.decoding = false;
}

// ---- remote input -------------------------------------------------------------------------------------------------
// Control is per window (w.ctl, what the person asked for); w.owned is the tab the runner confirmed, always the active one.
const send = o => { if (ws && ws.readyState === WebSocket.OPEN && control) { ws.send(JSON.stringify(o)); return true; } return false; }; // true when sent
// Sends the stored session token, or else the claim, but only for the run this page is looking at.
function hello(sock) {
  if (!TOP || typeof runId !== 'string') return;
  const pick = k => { const v = store.get(k); if (!v) return null; const i = v.lastIndexOf('.'); if (v.slice(0, i) === runId) return v.slice(i + 1); store.del(k); return null; };
  const s = pick(KEY_SESSION), cl = s ? null : pick(KEY_CLAIM); const tok = s || cl; if (!tok) return;
  helloKey = s ? KEY_SESSION : KEY_CLAIM; sock.send(JSON.stringify({ type: 'hello', control: tok }));
}
function onControl(m) {
  if (m.on === true) {
    control = true;
    if (typeof m.session === 'string') { store.set(KEY_SESSION, runId + '.' + m.session); store.del(KEY_CLAIM); }
  } else { control = false; if (helloKey) store.del(helloKey); $('run').textContent = (runId || '') + ' · ' + T.refused; }
  for (const w of wins.values()) ctlUi(w);
}
// The tab input may go to: owned, still the active one and open.
const tgt = w => { const c = w.owned; return c && c === w.active && c.status === 'open' ? c : null; };
function ctlUi(w) {
  const c = w.active;
  w.btn.hidden = !control || (!w.ctl && c?.status !== 'open');
  w.btn.textContent = w.ctl ? T.release : T.take; w.btn.classList.toggle('on', w.ctl);
  w.rb.hidden = !w.ctl; w.rb.disabled = !tgt(w);
}
function ctlLayout() {
  let any = false; for (const w of wins.values()) { w.el.classList.toggle('ctl', w.ctl); any ||= w.ctl; }
  document.body.classList.toggle('has-ctl', any);
}
// Device pixels of the picture area, clamped as the runner does.
function size(w) {
  const r = w.view.getBoundingClientRect(), d = window.devicePixelRatio || 1, cl = (v, a, b) => Math.min(b, Math.max(a, Math.round(v)));
  return { w: cl(r.width * d, 320, 2560), h: cl(r.height * d, 240, 1600) };
}
function retake(w) {
  const c = w.active; if (!c || c.status !== 'open') return;
  const v = size(w); w.vs = v.w + 'x' + v.h; send({ type: 'take', tabId: c.tabId, ...v }); w.kb.focus({ preventScroll: true });
}
function sendView(w) {
  const c = tgt(w); if (!c) return;
  const v = size(w), s = v.w + 'x' + v.h; if (s === w.vs) return; w.vs = s; send({ type: 'view', tabId: c.tabId, ...v });
}
// The runner answers every release with exactly one mine:false: count it only when it was really sent.
function relTab(w, c) { if (send({ type: 'release', tabId: c.tabId })) w.rel.set(c.tabId, (w.rel.get(c.tabId) || 0) + 1); }
// Control moves away from the owned tab (or ends): held keys go up, then the runner lets go of held buttons.
function letGo(w) {
  const c = w.owned; if (c) { for (const k of w.keys.values()) send({ type: 'key', tabId: c.tabId, action: 'up', key: k }); relTab(w, c); }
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
  for (const o of wins.values()) if (o !== w && o.ctl) giveBack(o); // one controlled window at a time
  w.ctl = true; retake(w); ctlUi(w); ctlLayout();
}
function onOwner(m) {
  const c = cards.get(m.tabId); if (!c) return; const w = c.w;
  if (m.mine === true) {
    if (w.ctl && w.active === c && c.status === 'open') { w.owned = c; ctlUi(w); w.kb.focus({ preventScroll: true }); }
    else relTab(w, c); // control moved on while the take was in flight
    return;
  }
  const n = w.rel.get(c.tabId) || 0; if (n) { w.rel.set(c.tabId, n - 1); return; } // answer to our own release
  if (w.owned === c) lose(w); // taken elsewhere, blocked or closed
  ctlUi(w); ctlLayout();
  // Refused or taken elsewhere: back to view only. Later, so that a close or block (its message follows) keeps control.
  setTimeout(() => { if (w.ctl && !w.owned && w.active === c && c.status === 'open' && cards.get(c.tabId) === c) { w.ctl = false; ctlUi(w); ctlLayout(); } }, 250);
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
const SKIP_KEYS = new Set(['Dead', 'Process', 'Unidentified', 'AltGraph']);
function wireCanvas(w, c) {
  const { cv } = c, on = () => tgt(w) === c;
  let move = null, raf = 0;
  cv.addEventListener('pointerdown', e => { if (on()) cv.setPointerCapture(e.pointerId); });
  cv.addEventListener('mousedown', e => {
    if (!on()) return; e.preventDefault(); w.kb.focus({ preventScroll: true }); // keep keyboard focus in the card
    const p = at(c, e, false), b = BTN[e.button]; if (!p || !b) return;
    w.down.add(b); send({ type: 'mouse', tabId: c.tabId, action: 'down', button: b, clicks: Math.min(3, Math.max(1, e.detail || 1)), ...p });
  });
  cv.addEventListener('mousemove', e => {
    if (!on()) return; const p = at(c, e, w.down.size > 0); if (!p) return;
    move = p; if (!raf) raf = requestAnimationFrame(() => { raf = 0; if (move && on()) send({ type: 'mouse', tabId: c.tabId, action: 'move', button: 'none', ...move }); move = null; });
  });
  cv.addEventListener('mouseup', e => {
    const b = BTN[e.button]; if (!on() || !w.down.delete(b)) return;
    const p = at(c, e, true); if (p) send({ type: 'mouse', tabId: c.tabId, action: 'up', button: b, clicks: Math.min(3, Math.max(1, e.detail || 1)), ...p });
  });
  cv.addEventListener('contextmenu', e => { if (on()) e.preventDefault(); });
  cv.addEventListener('wheel', e => {
    if (!on()) return; e.preventDefault(); const p = at(c, e, false); if (!p) return;
    const u = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? cv.getBoundingClientRect().height : 1;
    send({ type: 'wheel', tabId: c.tabId, dx: e.deltaX * u, dy: e.deltaY * u, ...p });
  }, { passive: false });
}
function wireInput(w) {
  const { btn, rb } = w;
  btn.addEventListener('click', () => { if (w.ctl) giveBack(w); else takeWin(w); });
  rb.addEventListener('click', () => { const c = tgt(w); if (c) send({ type: 'reload', tabId: c.tabId }); });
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
    if (e.key.length === 1 && e.getModifierState('AltGraph')) { e.preventDefault(); send({ type: 'text', tabId: c.tabId, text: e.key }); return; }
    e.preventDefault();
    // Held by physical key: Shift+1 goes down as "!" but may come up as "1" once Shift is released first.
    const code = e.code || e.key; if (w.keys.has(code) && w.keys.get(code) !== e.key) send({ type: 'key', tabId: c.tabId, action: 'up', key: w.keys.get(code) });
    w.keys.set(code, e.key); send({ type: 'key', tabId: c.tabId, action: 'down', key: e.key });
  });
  kb.addEventListener('keyup', e => {
    const c = cur() && tgt(w); if (!c) return;
    // macOS fires no keyup for keys pressed while Meta is down: release them with Meta.
    if (e.key === 'Meta') for (const [code, k] of w.keys) if (k !== 'Meta') { w.keys.delete(code); send({ type: 'key', tabId: c.tabId, action: 'up', key: k }); }
    // Released by physical key, with the value it went down with (Shift+a down as "A", up as "a").
    const code = e.code || e.key, k = w.keys.get(code);
    if (k !== undefined) { w.keys.delete(code); send({ type: 'key', tabId: c.tabId, action: 'up', key: k }); }
  });
  kb.addEventListener('compositionstart', () => { if (cur()) w.comp = tgt(w); });
  kb.addEventListener('compositionend', e => {
    if (!cur()) { kb.value = ''; return; }
    const c = tgt(w), mine = c && w.comp === c; w.comp = null;
    if (mine && e.data) send({ type: 'text', tabId: c.tabId, text: e.data.slice(0, 4096) }); kb.value = '';
  });
  kb.addEventListener('input', e => { if (e.isComposing) return; if (!cur()) { kb.value = ''; return; } const c = tgt(w); if (c && kb.value) send({ type: 'text', tabId: c.tabId, text: kb.value.slice(0, 4096) }); kb.value = ''; });
  kb.addEventListener('paste', e => { e.preventDefault(); const t = e.clipboardData?.getData('text/plain') || '', c = cur() && tgt(w); if (c && t) send({ type: 'text', tabId: c.tabId, text: t.slice(0, 4096) }); });
  kb.addEventListener('blur', () => { if (!cur()) return; const c = tgt(w); if (c) for (const k of w.keys.values()) send({ type: 'key', tabId: c.tabId, action: 'up', key: k }); w.keys.clear(); });
}

function connect() {
  clearTimeout(timer); timer = null;
  if (ws && ws.readyState <= WebSocket.OPEN) return; // one socket at a time
  let opened = false; const sock = ws = new WebSocket(URL_WS); sock.binaryType = 'arraybuffer';
  sock.onopen = () => { opened = true; everOpen = true; fails = 0; delay = 250; setState('live'); };
  sock.onmessage = e => {
    if (typeof e.data !== 'string') return void onFrame(e.data);
    let m; try { m = JSON.parse(e.data); } catch { return; }
    if (m.type === 'snapshot') { reset(); control = false; runId = m.runId; $('run').textContent = runId || ''; booting = true; (m.tabs || []).forEach(tabUpdate); booting = false; (m.events || []).forEach(x => addEvent(x.tabId, x.ev)); hello(sock); }
    else if (m.type === 'control') onControl(m);
    else if (m.type === 'owner') onOwner(m);
    else if (m.type === 'tab') tabUpdate(m.tab);
    else if (m.type === 'event') addEvent(m.tabId, m.ev);
    else if (m.type === 'blocked') { const c = card(m.tabId, m); if (c.status !== 'closed') { if (typeof m.url === 'string') c.url = m.url; c.status = 'blocked'; head(c); } }
    else if (m.type === 'closed') closeCard(m.tabId);
  };
  sock.onclose = async () => {
    if (ws !== sock) return; // replaced by a newer socket: it owns state and retries
    ws = null; if (!opened) fails++; else endRun();
    const st = await lnaState();
    if (ws) return; // a new socket started while the permission was read
    showDown(st);
    if (!timer) { timer = setTimeout(connect, delay); delay = Math.min(delay * 2, 2000); }
  };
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
  const old = ws; ws = null; clearTimeout(timer); timer = null;
  if (old) { old.onclose = null; old.close(); endRun(); }
  if (state === 'granted') { delay = 250; setState('connecting'); connect(); }
  else { showDown(state); timer = setTimeout(connect, 2000); }
}
function showDown(state) {
  if (ws && ws.readyState === WebSocket.OPEN) return; // still live
  if (state === 'denied') setState('denied');
  else if (state === 'prompt') setState('prompt');
  else if (state === 'granted') setState('idle');
  else setState(!everOpen && fails >= 3 ? 'unknown' : everOpen ? 'idle' : 'connecting');
}

translate();
document.querySelectorAll('.run-cmd').forEach(el => { el.textContent = RUN_CMD; });
document.querySelectorAll('.copy').forEach(b => b.addEventListener('click', async () => {
  try { await navigator.clipboard.writeText(RUN_CMD); b.textContent = T.copied; b.classList.add('ok'); }
  catch { b.textContent = T.copyFail; }
  clearTimeout(b.t); b.t = setTimeout(() => { b.textContent = T.copy; b.classList.remove('ok'); }, 1800);
}));
$('reload').addEventListener('click', () => location.reload());

if (BAD_PORT) setState('badport');
else {
  setState('connecting');
  // Show the permission state right away (the first socket may hang while Chrome's prompt is open).
  lnaState().then(s => { if (s === 'prompt' || s === 'denied') showDown(s); });
  connect();
}
