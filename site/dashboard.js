// e2e.bot dashboard: connects to the local live server and shows one card per headless tab.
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
  take: 'Assumir controle', release: 'Devolver ao bot', refused: 'link de controle já usado: só visualização', controlling: 'você está no controle', kb: 'Teclado da aba controlada',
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
  take: 'Take control', release: 'Give back to the bot', refused: 'control link already used: view only', controlling: 'you are in control', kb: 'Keyboard of the controlled tab',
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

const cards = new Map(); let runId = null, delay = 250, fails = 0, everOpen = false, timer = null, ws = null;

function setState(s) {
  document.body.dataset.state = s; $('status').textContent = T[s];
  $('connecting-text').textContent = s === 'live' ? T.liveText : T.connectingText;
}
function layout() {
  const n = cards.size; document.body.classList.toggle('has-cards', n > 0);
  const cols = n <= 1 ? 1 : n <= 4 ? 2 : n <= 9 ? 3 : 4;
  const g = $('grid').style; g.setProperty('--cols', cols); g.setProperty('--rows', Math.max(1, Math.ceil(n / cols)));
  $('count').textContent = n ? n + ' ' + (n === 1 ? T.tab : T.tabs) : '';
}

function card(tabId) {
  let c = cards.get(tabId); if (c) return c;
  const el = document.createElement('div'); el.className = 'card noframe';
  const bar = document.createElement('div'); bar.className = 'bar';
  const h = document.createElement('h2'); const btn = document.createElement('button'); btn.type = 'button'; btn.className = 'take'; bar.append(h, btn);
  const cv = document.createElement('canvas'); const ph = document.createElement('div'); ph.className = 'ph';
  const kb = document.createElement('textarea'); kb.className = 'kb'; kb.setAttribute('aria-label', T.kb); kb.autocomplete = 'off'; kb.spellcheck = false;
  const log = document.createElement('div'); log.className = 'log'; el.append(bar, cv, ph, kb, log); $('grid').append(el);
  c = { el, h, btn, cv, ph, kb, log, tabId, url: '', status: 'open', n: 0, next: null, decoding: false, gen: 0, seq: null, owned: false, down: new Set(), keys: new Map() };
  cards.set(tabId, c); wireInput(c); head(c); layout(); return c;
}
const head = c => {
  c.h.textContent = c.tabId + ' · ' + (T.st[c.status] || c.status) + (c.url ? ' · ' + c.url : ''); c.h.title = c.url;
  if (c.status === 'blocked') { c.next = null; c.gen++; c.el.classList.add('noframe'); c.cv.width = 0; }
  c.el.classList.toggle('blocked', c.status === 'blocked'); c.el.classList.toggle('closed', c.status === 'closed');
  c.ph.textContent = c.status === 'blocked' ? T.blocked : T.waitingFrame;
  if (c.status !== 'open' && c.owned) lose(c);
  ctlUi(c);
};
function tabUpdate(t) { const c = card(t.tabId); if (c.status === 'closed') return; c.url = t.url || ''; c.status = t.status; head(c); }
function closeCard(tabId) {
  const c = cards.get(tabId); if (!c || c.status === 'closed') return;
  c.status = 'closed'; c.next = null; c.gen++; head(c);
  setTimeout(() => { if (cards.get(tabId) === c) { cards.delete(tabId); c.el.remove(); layout(); } }, CLOSED_CARD_MS);
}
const clock = ts => { const d = new Date(ts); return Number.isFinite(d.getTime()) ? d.toISOString().slice(11, 23) : '--:--:--.---'; };
function addEvent(tabId, ev) {
  if (!ev || typeof ev !== 'object') return;
  const c = card(tabId); if (c.status === 'closed') return;
  const { type, docId, seq, ts, url, ...rest } = ev;
  const line = document.createElement('div'); line.textContent = clock(ts) + ' ' + type + ' ' + JSON.stringify(rest);
  const atBottom = c.log.scrollHeight - c.log.scrollTop - c.log.clientHeight < 20;
  c.log.append(line); while (c.log.childElementCount > 50) c.log.firstChild.remove(); if (atBottom) c.log.scrollTop = c.log.scrollHeight;
}
function reset() { for (const c of cards.values()) c.el.remove(); cards.clear(); layout(); ctlLayout(); }
// Runner gone (Ctrl-C, crash, permission revoked): drop its tabs so the empty state shows, as after a reload.
function endRun() { reset(); runId = null; control = false; $('run').textContent = ''; }
function onFrame(buf) {
  if (buf.byteLength < 3) return;
  const dv = new DataView(buf); const kind = dv.getUint8(0), n = dv.getUint16(1);
  const extra = kind === 2 ? 4 : kind === 1 ? 0 : -1; if (extra < 0 || 3 + n + extra > buf.byteLength) return;
  const tabId = new TextDecoder().decode(new Uint8Array(buf, 3, n));
  const c = card(tabId); if (c.status === 'blocked' || c.status === 'closed') return;
  // One decode at a time per card; frames that arrive meanwhile replace each other (only the newest is drawn).
  c.next = new Uint8Array(buf, 3 + n + extra); c.nextSeq = extra ? dv.getUint32(3 + n) : null;
  if (!c.decoding) drain(c);
}
async function drain(c) {
  c.decoding = true;
  while (c.next) {
    const jpeg = c.next, seq = c.nextSeq, gen = c.gen; c.next = null;
    let bmp; try { bmp = await createImageBitmap(new Blob([jpeg], { type: 'image/jpeg' })); } catch { continue; }
    if (gen !== c.gen || c.status !== 'open' || cards.get(c.tabId) !== c) { bmp.close(); continue; }
    c.cv.width = bmp.width; c.cv.height = bmp.height; c.cv.getContext('2d').drawImage(bmp, 0, 0); bmp.close(); c.n++; c.seq = seq; c.el.classList.remove('noframe');
  }
  c.decoding = false;
}

// ---- remote input -------------------------------------------------------------------------------------------------
const send = o => { if (ws && ws.readyState === WebSocket.OPEN && control) ws.send(JSON.stringify(o)); };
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
  for (const c of cards.values()) ctlUi(c);
}
const owned = () => [...cards.values()].find(c => c.owned);
function ctlUi(c) {
  c.btn.hidden = !control || c.status !== 'open';
  c.btn.textContent = c.owned ? T.release : T.take; c.btn.classList.toggle('on', c.owned);
}
function ctlLayout() { const o = owned(); document.body.classList.toggle('has-ctl', !!o); }
function own(c) {
  for (const o of cards.values()) if (o !== c && o.owned) { send({ type: 'release', tabId: o.tabId }); lose(o); }
  c.owned = true; c.el.classList.add('ctl'); ctlUi(c); ctlLayout(); c.kb.focus({ preventScroll: true });
}
// Control ended (released, taken elsewhere, blocked, closed, run over): the runner lets go of held keys and buttons.
function lose(c) { c.owned = false; c.down.clear(); c.keys.clear(); c.el.classList.remove('ctl'); ctlUi(c); ctlLayout(); }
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
function wireInput(c) {
  const { cv, kb, btn } = c;
  btn.addEventListener('click', () => { if (c.owned) { send({ type: 'release', tabId: c.tabId }); lose(c); } else send({ type: 'take', tabId: c.tabId }); });
  let move = null, raf = 0;
  cv.addEventListener('pointerdown', e => { if (c.owned) cv.setPointerCapture(e.pointerId); });
  cv.addEventListener('mousedown', e => {
    if (!c.owned) return; e.preventDefault(); kb.focus({ preventScroll: true }); // keep keyboard focus in the card
    const p = at(c, e, false), b = BTN[e.button]; if (!p || !b) return;
    c.down.add(b); send({ type: 'mouse', tabId: c.tabId, action: 'down', button: b, clicks: Math.min(3, Math.max(1, e.detail || 1)), ...p });
  });
  cv.addEventListener('mousemove', e => {
    if (!c.owned) return; const p = at(c, e, c.down.size > 0); if (!p) return;
    move = p; if (!raf) raf = requestAnimationFrame(() => { raf = 0; if (move && c.owned) send({ type: 'mouse', tabId: c.tabId, action: 'move', button: 'none', ...move }); move = null; });
  });
  cv.addEventListener('mouseup', e => {
    const b = BTN[e.button]; if (!c.owned || !c.down.delete(b)) return;
    const p = at(c, e, true); if (p) send({ type: 'mouse', tabId: c.tabId, action: 'up', button: b, clicks: Math.min(3, Math.max(1, e.detail || 1)), ...p });
  });
  cv.addEventListener('contextmenu', e => { if (c.owned) e.preventDefault(); });
  cv.addEventListener('wheel', e => {
    if (!c.owned) return; e.preventDefault(); const p = at(c, e, false); if (!p) return;
    const u = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? cv.getBoundingClientRect().height : 1;
    send({ type: 'wheel', tabId: c.tabId, dx: e.deltaX * u, dy: e.deltaY * u, ...p });
  }, { passive: false });
  // Keys go as keys (Enter, Space, Backspace, shortcuts, letters: the page sees keydown/keypress/keyup); composed text
  // (dead keys, IME) and paste go as text.
  kb.addEventListener('keydown', e => {
    if (!c.owned || e.isComposing || e.keyCode === 229 || SKIP_KEYS.has(e.key)) return;
    if ((e.ctrlKey || e.metaKey) && !e.getModifierState('AltGraph') && /^v$/i.test(e.key)) return; // the paste event sends the text
    if (e.key.length === 1 && e.getModifierState('AltGraph')) { e.preventDefault(); send({ type: 'text', tabId: c.tabId, text: e.key }); return; }
    e.preventDefault();
    // Held by physical key: Shift+1 goes down as "!" but may come up as "1" once Shift is released first.
    const code = e.code || e.key; if (c.keys.has(code) && c.keys.get(code) !== e.key) send({ type: 'key', tabId: c.tabId, action: 'up', key: c.keys.get(code) });
    c.keys.set(code, e.key); send({ type: 'key', tabId: c.tabId, action: 'down', key: e.key });
  });
  kb.addEventListener('keyup', e => {
    if (!c.owned) return;
    // macOS fires no keyup for keys pressed while Meta is down: release them with Meta.
    if (e.key === 'Meta') for (const [code, k] of c.keys) if (k !== 'Meta') { c.keys.delete(code); send({ type: 'key', tabId: c.tabId, action: 'up', key: k }); }
    // Released by physical key, with the value it went down with (Shift+a down as "A", up as "a").
    const code = e.code || e.key, k = c.keys.get(code);
    if (k !== undefined) { c.keys.delete(code); send({ type: 'key', tabId: c.tabId, action: 'up', key: k }); }
  });
  kb.addEventListener('compositionend', e => { if (c.owned && e.data) send({ type: 'text', tabId: c.tabId, text: e.data.slice(0, 4096) }); kb.value = ''; });
  kb.addEventListener('input', e => { if (e.isComposing) return; if (c.owned && kb.value) send({ type: 'text', tabId: c.tabId, text: kb.value.slice(0, 4096) }); kb.value = ''; });
  kb.addEventListener('paste', e => { e.preventDefault(); const t = e.clipboardData?.getData('text/plain') || ''; if (c.owned && t) send({ type: 'text', tabId: c.tabId, text: t.slice(0, 4096) }); });
  kb.addEventListener('blur', () => { for (const k of c.keys.values()) send({ type: 'key', tabId: c.tabId, action: 'up', key: k }); c.keys.clear(); });
}

function connect() {
  clearTimeout(timer); timer = null;
  if (ws && ws.readyState <= WebSocket.OPEN) return; // one socket at a time
  let opened = false; const sock = ws = new WebSocket(URL_WS); sock.binaryType = 'arraybuffer';
  sock.onopen = () => { opened = true; everOpen = true; fails = 0; delay = 250; setState('live'); };
  sock.onmessage = e => {
    if (typeof e.data !== 'string') return void onFrame(e.data);
    let m; try { m = JSON.parse(e.data); } catch { return; }
    if (m.type === 'snapshot') { reset(); control = false; runId = m.runId; $('run').textContent = runId || ''; (m.tabs || []).forEach(tabUpdate); (m.events || []).forEach(x => addEvent(x.tabId, x.ev)); hello(sock); }
    else if (m.type === 'control') onControl(m);
    else if (m.type === 'owner') { const c = cards.get(m.tabId); if (c) { if (m.mine === true && c.status === 'open') own(c); else if (c.owned) lose(c); } }
    else if (m.type === 'tab') tabUpdate(m.tab);
    else if (m.type === 'event') addEvent(m.tabId, m.ev);
    else if (m.type === 'blocked') { const c = card(m.tabId); if (c.status !== 'closed') { if (typeof m.url === 'string') c.url = m.url; c.status = 'blocked'; head(c); } }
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
