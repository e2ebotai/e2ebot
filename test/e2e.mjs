// Headless end-to-end check of the e2ebot CLI + dashboard (never opens the person's browser). Usage: node test/e2e.mjs [<repo dir>]   (temp files: $E2E_SCRATCH or a new dir in the OS temp dir)
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawn, execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(process.argv[2] || path.join(HERE, '..'));
const { chromium } = createRequire(path.join(HERE, '..', 'package.json'))('playwright-core');
const SCRATCH = process.env.E2E_SCRATCH || fs.mkdtempSync(path.join(os.tmpdir(), 'e2ebot-e2e-'));
fs.mkdirSync(SCRATCH, { recursive: true });
const RUN = path.join(SCRATCH, 'run-' + Date.now()); fs.mkdirSync(RUN);
const sleep = ms => new Promise(r => setTimeout(r, ms));
let failures = 0;
const check = (name, ok, detail = '') => { if (!ok) failures++; console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  -- ' + detail : ''}`); return ok; };

async function waitFor(fn, ms = 15000, step = 200) {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) { try { const last = await fn(); if (last) return last; } catch {} await sleep(step); }
  return false;
}

// ---- servers ----
const servers = [];
const listen = srv => new Promise(r => { servers.push(srv); srv.listen(0, '127.0.0.1', () => r(srv.address().port)); });
const SITE = path.join(REPO, 'site');
const types = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css' };
const csp = fs.readFileSync(path.join(SITE, '_headers'), 'utf8').match(/Content-Security-Policy: (.*)/)[1];
const sitePort = await listen(http.createServer((q, r) => {
  const p = q.url.split('?')[0]; const f = path.join(SITE, p === '/' ? 'index.html' : path.basename(p));
  if (!fs.existsSync(f)) return r.writeHead(404).end();
  r.writeHead(200, { 'content-type': types[path.extname(f)] || 'application/octet-stream', 'content-security-policy': csp }).end(fs.readFileSync(f));
}));
const html = (title, body, script = '') => `<!doctype html><meta charset=utf-8><title>${title}</title><body>${body}${script}`;
const PAGES = {
  '/home': html('Home', '<h1>Home</h1><div id=clock></div><button id=b>press</button>',
    `<script>setInterval(()=>clock.textContent=new Date().toISOString(),150);b.onclick=()=>console.log('clicked-b');
if(location.search.includes('auto'))setInterval(()=>b.click(),1000)</script>`),
  '/login': html('Login', '<h1>Login</h1><input type=text placeholder=user><input type=password>', `<script>console.log('secret-login-log')</script>`),
  '/opener': html('Opener', '<a id=l href=/pop target=_blank onclick="window.open(\'/pop\',\'_blank\');return false" style="position:fixed;left:0;top:0;width:50vw;height:20vh;font-size:40px;background:#ddf">open popup</a>'),
  '/pop': html('Popup', '<input id=i autofocus oninput="document.title=\'val:\'+this.value" style="position:fixed;left:0;top:0;width:50vw;height:15vh;font-size:40px"><button id=c onclick="window.close()" style="position:fixed;left:0;top:30vh;width:50vw;height:15vh;font-size:40px">close me</button>'),
  '/static': html('Static', '<h1>Static</h1><p>Nothing here ever changes.</p>'),
  '/slow': html('Slow', '<h1>Slow</h1><div id=clock></div>', `<script>setInterval(()=>clock.textContent=Date.now(),150)</script>`),
};
const pagesPort = await listen(http.createServer((q, r) => {
  const p = q.url.split('?')[0];
  if (!PAGES[p]) return r.writeHead(404).end('nf');
  r.writeHead(200, { 'content-type': 'text/html' }).end(PAGES[p]);
}));
const P = p => `http://127.0.0.1:${pagesPort}${p}`;
const SITE_ORIGIN = `http://127.0.0.1:${sitePort}`;

// ---- processes ----
const started = new Set();
function descendants(pid) {
  const out = execFileSync('ps', ['-axo', 'pid=,ppid=']).toString().trim().split('\n').map(l => l.trim().split(/\s+/).map(Number));
  const kids = new Set([pid]); let grew = true;
  while (grew) { grew = false; for (const [p, pp] of out) if (kids.has(pp) && !kids.has(p)) { kids.add(p); grew = true; } }
  kids.delete(pid); return [...kids];
}
const alive = pid => { try { process.kill(pid, 0); return true; } catch { return false; } };

// An older checkout has bin/e2e.bot.mjs and reads E2E_BOT_*: set both name families.
const BIN = ['bin/e2ebot.mjs', 'bin/e2e.bot.mjs'].find(f => fs.existsSync(path.join(REPO, f)));
const bothEnv = e => Object.fromEntries(Object.entries(e).flatMap(([k, v]) => [[k, v], [k.replace(/^E2EBOT/, 'E2E_BOT'), v]]));
function cli(args, { env = {}, label } = {}) {
  const proc = spawn('node', [path.join(REPO, BIN), ...args], {
    env: { PATH: process.env.PATH, HOME: process.env.HOME, ...bothEnv({ E2EBOT_ORIGINS: SITE_ORIGIN, E2EBOT_OPEN: '0', ...env }) }, stdio: ['ignore', 'pipe', 'pipe'],
  });
  started.add(proc);
  const h = { proc, out: '', label, exit: null };
  h.exited = new Promise(r => proc.on('exit', (code, sig) => { h.exit = { code, sig }; r(h.exit); }));
  proc.stdout.on('data', d => { h.out += d; }); proc.stderr.on('data', d => { h.out += d; });
  h.port = waitFor(() => { const m = h.out.match(/live view on ws:\/\/127\.0\.0.1:(\d+)\/live/); return m && +m[1]; }, 60000, 100);
  return h;
}
async function stop(h, sig = 'SIGINT') {
  if (h.exit) return h.exit;
  const kids = descendants(h.proc.pid);
  h.proc.kill(sig);
  const r = await Promise.race([h.exited, sleep(15000).then(() => null)]);
  if (!r) { h.proc.kill('SIGKILL'); await h.exited; }
  await sleep(500);
  h.leftover = kids.filter(alive);
  return r;
}

// ---- dashboard ----
let dashBrowser; const stopped = new Set();
async function openDash(livePort, step, h, { hash = '', viewport } = {}) {
  const ctx = await dashBrowser.newContext(viewport ? { viewport } : {}); const issues = [];
  // Count the frames each card draws (data-n on its canvas).
  await ctx.addInitScript(() => { const d = CanvasRenderingContext2D.prototype.drawImage;
    CanvasRenderingContext2D.prototype.drawImage = function (...a) { this.canvas.dataset.n = (+this.canvas.dataset.n || 0) + 1; return d.apply(this, a); }; });
  const page = await ctx.newPage();
  const note = s => { if (!stopped.has(ctx) && !h.exit) issues.push(`[${step}] ${s}`); }; // after the CLI stops, errors are expected
  page.on('console', m => { if (['error', 'warning'].includes(m.type())) note(`console.${m.type()}: ${m.text()}`); });
  page.on('pageerror', e => note('pageerror: ' + e.message));
  page.on('requestfailed', r => note(`requestfailed: ${r.url()} ${r.failure()?.errorText}`));
  page.on('response', r => { if (r.status() >= 400) note(`http ${r.status()}: ${r.url()}`); });
  await page.goto(`${SITE_ORIGIN}/?port=${livePort}${hash}`);
  const ok = await waitFor(() => page.evaluate(() => document.body.dataset.state === 'live'), 15000);
  return { ctx, page, issues, connected: ok };
}
// One entry per tab. The dashboard shows one .card per window with a .strip of button.tab, one canvas and one .log per tab
// (only the active tab's is visible) and one h2 (the active tab's). Each tab is activated in turn so its h2 can be read, then the
// original active tab is restored. A dashboard without a strip (master) has one card per tab: the card is the tab.
const snap = page => page.evaluate(() => {
  const out = [];
  document.querySelectorAll('.card').forEach((c, wi) => {
    const tabs = [...c.querySelectorAll('.strip button.tab')], cvs = [...c.querySelectorAll('canvas')], logs = [...c.querySelectorAll('.log')];
    const h2 = c.querySelector('h2'), act = tabs.find(t => t.classList.contains('active'));
    const tab = (i, tb) => { const cv = cvs[i]; return {
      win: wi, tabs: tabs.length, strip: !!tb, head: h2.textContent, w: cv.width, h: cv.height, n: +cv.dataset.n || 0,
      cls: (tb ? tb.className + ' ' : '') + cv.className + ' ' + (tb ? '' : c.className),
      hidden: cv.classList.contains('hidden'), canvasActive: cv.classList.contains('active'), logHidden: logs[i].classList.contains('hidden'),
      tabActive: !tb || tb.classList.contains('active'), log: [...logs[i].querySelectorAll('div')].map(d => d.textContent),
    }; };
    if (!tabs.length) { out.push(tab(0, null)); return; }
    const shown = tabs.map((t, i) => tab(i, t)); // as displayed, before any click
    tabs.forEach((t, i) => { t.click(); shown[i].head = h2.textContent; });
    act?.click(); out.push(...shown);
  });
  return out;
});
// Structure of the dashboard (new layout): windows, tab counts, exactly one shown tab/canvas/log per window and h2 of the shown tab.
const structure = page => page.evaluate(() => [...document.querySelectorAll('.card')].map(c => {
  const tabs = [...c.querySelectorAll('.strip button.tab')], cvs = [...c.querySelectorAll('canvas')], logs = [...c.querySelectorAll('.log')];
  const i = tabs.findIndex(t => t.classList.contains('active'));
  return { tabs: tabs.length, canvases: cvs.length, logs: logs.length, h2s: c.querySelectorAll('h2').length,
    activeTabs: tabs.filter(t => t.classList.contains('active')).length, shownCanvases: cvs.filter(v => !v.classList.contains('hidden')).length,
    activeCanvases: cvs.filter(v => v.classList.contains('active')).length, shownLogs: logs.filter(v => !v.classList.contains('hidden')).length,
    sameIndex: i >= 0 && !cvs[i].classList.contains('hidden') && !logs[i].classList.contains('hidden'), head: c.querySelector('h2').textContent };
}));
const painted = c => !/\bnoframe\b/.test(c.cls) && c.w > 0 && c.h > 0 && !c.cls.includes('closed');
const byUrl = (cards, s) => cards.filter(c => c.head.includes(s));
function report(step, issues) { console.log(issues.length ? issues.map(i => '  ISSUE ' + i).join('\n') : `  (dashboard clean in step ${step})`); }


// New layout only (a strip is present): one card per window, one canvas/log per tab, exactly one of each shown, h2 follows it.
async function checkStructure(step, page, nTabs, nCards) {
  const st = await structure(page);
  if (!st.length || !st[0].tabs) return skipNew(step);
  check(`${step}: ${nCards} window card(s), one h2 each`, st.length === nCards && st.every(c => c.h2s === 1), JSON.stringify(st.map(c => c.h2s)));
  check(`${step}: ${nTabs} tabs, one canvas and one log per tab`, st.reduce((a, c) => a + c.tabs, 0) === nTabs && st.every(c => c.canvases === c.tabs && c.logs === c.tabs), JSON.stringify(st));
  check(`${step}: exactly one tab, canvas (class active) and log shown per window, h2 of the shown tab`, st.every(c => c.activeTabs === 1 && c.shownCanvases === 1 && c.activeCanvases === 1 && c.shownLogs === 1 && c.sameIndex && c.head.length > 0), JSON.stringify(st));
}
const skipNew = step => console.log(`n/a   ${step}: structure (this dashboard has no tab strip)`);

// ---- scenarios ----
async function scenarioDemo() {
  console.log('\n== a. demo');
  const h = cli(['demo', '--port', '0', '--no-open']); const port = await h.port;
  if (!check('a demo: live port printed', !!port, port || h.out.slice(-300))) { await stop(h); return; }
  const d = await openDash(port, 'demo', h);
  check('a demo: dashboard connected', d.connected);
  const got = await waitFor(async () => { const s = await snap(d.page); return s.length >= 3 && s.some(painted) && s.some(c => c.log.length > 3) && s; }, 25000);
  const s = got || await snap(d.page);
  check('a demo: tabs shown (>=3)', s.length >= 3, `${s.length} tabs`);
  await checkStructure('a demo', d.page, s.length, new Set(s.map(c => c.win)).size);
  check('a demo: frames painted (non-zero canvas)', s.some(painted), s.map(c => `${c.w}x${c.h}`).join(' '));
  check('a demo: events shown', s.some(c => c.log.length > 3), s.map(c => c.log.length).join(','));
  await sleep(12000);
  const s2 = await snap(d.page);
  const blocked = s2.filter(c => c.cls.includes('blocked'));
  check('a demo: login tab blocked (no frame, no login content)', blocked.length >= 1 && blocked.every(c => c.w === 0 && !c.log.some(l => /demo-user/.test(l))), blocked.map(c => c.head).join('|'));
  check('a demo: blocked header has no secret', !blocked.some(c => /demo-user/.test(c.head + c.log.join())));
  stopped.add(d.ctx);
  const ex = await stop(h);
  check('a demo: SIGINT exits 130 and no leftover process', ex?.code === 130 && !h.leftover.length, JSON.stringify(ex) + ' leftover=' + h.leftover);
  report('demo', d.issues); await d.ctx.close();
  return d.issues;
}

async function scenarioOpen() {
  console.log('\n== b. open --block /login');
  const h = cli(['open', '--port', '0', '--no-open', '--block', '/login', P('/home?auto'), P('/login?token=abc123')]); const port = await h.port;
  if (!check('b open: live port printed', !!port, h.out.slice(-300))) { await stop(h); return []; }
  const d = await openDash(port, 'open', h);
  check('b open: dashboard connected', d.connected);
  const ok = await waitFor(async () => { const s = await snap(d.page); const hm = byUrl(s, '/home'); return s.length === 2 && hm.length && painted(hm[0]) && hm[0].log.some(l => /clicked-b/.test(l)) && s; }, 25000);
  const s = ok || await snap(d.page);
  const home = byUrl(s, '/home')[0], login = s.find(c => c.cls.includes('blocked'));
  check('b open: 2 tabs', s.length === 2, s.map(c => c.head).join(' | '));
  await checkStructure('b open', d.page, 2, s[0]?.strip ? 1 : 2);
  check('b open: normal card has frames', !!home && painted(home), home && `${home.w}x${home.h}`);
  check('b open: click event in dashboard', !!home && home.log.some(l => / click /.test(l)), home?.log.slice(0, 3).join(' / '));
  check('b open: console event in dashboard', !!home && home.log.some(l => /console\.log.*clicked-b/.test(l)));
  check('b open: login card blocked, origin + rule only', !!login && /127\.0\.0\.1:\d+\/login/.test(login.head) && !/token|abc123|secret/.test(login.head), login?.head);
  check('b open: login card no frame', !!login && login.w === 0 && login.cls.includes('noframe'), login && `w=${login.w}`);
  check('b open: login card has no events from the login page', !!login && !login.log.some(l => /secret-login-log|abc123/.test(l)), `${login?.log.length} pre-block events: ` + login?.log.map(l => l.split(' ')[1]).join(','));
  stopped.add(d.ctx);
  const ex = await stop(h);
  check('b open: SIGINT exits 130, no leftover process', ex?.code === 130 && !h.leftover.length, JSON.stringify(ex) + ' leftover=' + h.leftover);
  report('open', d.issues); await d.ctx.close();
  // A static page emits no screencast frames by itself: the fallback must keep it alive. Wait for its header to show /static and for its
  // `load` event, settle, then the counter must advance in two separate 3 s windows (fallback fires ~1/s), canvas <= 900x700.
  const h2 = cli(['open', '--port', '0', '--no-open', P('/static')]); let d2;
  try {
    const port2 = await h2.port;
    if (check('b static: live port printed', !!port2, h2.out.slice(-300))) {
      d2 = await openDash(port2, 'static', h2);
      // The card whose h2 shows /static (one card per tab on master, one per window with a strip on the new dashboard).
      const cur = () => d2.page.evaluate(() => { const c = [...document.querySelectorAll('.card')].find(c => c.querySelector('h2')?.textContent.includes('/static')); const cv = c?.querySelector('canvas.active, canvas:not(.hidden)') || c?.querySelector('canvas');
        return cv && { n: +cv.dataset.n || 0, w: cv.width, h: cv.height, loaded: [...c.querySelectorAll('.log div')].some(d => /\bload\b/.test(d.textContent)) }; });
      const ready = await waitFor(async () => { const f = await cur(); return f && f.loaded && f.w > 0 && f.n > 0; }, 20000);
      await sleep(1500);
      const f0 = ready && await cur();
      const f1 = f0 && await waitFor(async () => { const f = await cur(); return f.n > f0.n && f; }, 3000);
      const f2 = f1 && await waitFor(async () => { const f = await cur(); return f.n > f1.n && f; }, 3000);
      const fl = f2 || f1 || f0 || await cur();
      check('b static: static tab keeps getting frames (two 3 s windows), canvas <= 900x700', !!f2 && fl.w <= 900 && fl.h <= 700, `ready=${!!ready} n0=${f0?.n} n1=${f1?.n} n2=${f2?.n} ${fl?.w}x${fl?.h}`);
    }
  } finally {
    if (d2) stopped.add(d2.ctx);
    const ex2 = await stop(h2);
    check('b static: SIGINT exits 130, no leftover process', ex2?.code === 130 && !h2.leftover.length, JSON.stringify(ex2) + ' leftover=' + h2.leftover);
    if (d2) { report('static', d2.issues); await d2.ctx.close().catch(() => {}); d.issues.push(...d2.issues); }
  }
  return d.issues;
}

async function scenarioRun() {
  console.log('\n== c. run script');
  const script = path.join(RUN, 'script.mjs');
  fs.writeFileSync(script, `export default async ({ context, page, args }) => {
  await page.goto(${JSON.stringify(P('/home'))});
  await new Promise(r => setTimeout(r, 2500)); // let the dashboard connect
  await page.click('#b'); await page.waitForTimeout(500);
  await page.evaluate(() => console.log('script-log-1'));
  await page.waitForTimeout(500);
  await page.goto(${JSON.stringify(P('/slow'))}); await page.waitForTimeout(1500);
  console.log('script args', JSON.stringify(args));
  await new Promise(r => setTimeout(r, 4000));
};`);
  const h = cli(['run', '--port', '0', '--no-open', script, 'x', '--no-open']); const port = await h.port;
  if (!check('c run: live port printed', !!port, h.out.slice(-300))) { await stop(h); return []; }
  const d = await openDash(port, 'run', h);
  check('c run: dashboard connected', d.connected);
  let last = [];
  const ok = await waitFor(async () => { const s = await snap(d.page); if (s.length) last = s; const lg = s[0]?.log || []; const i = lg.findIndex(l => /script-log-1/.test(l)); return i >= 0 && lg.slice(i).some(l => /node:navigated/.test(l)) && s; }, 30000);
  const s = ok || last;
  const log = s[0]?.log || [];
  const idx = re => log.findIndex(l => re.test(l));
  const iClick = idx(/ click /), iLog = idx(/script-log-1/), iNav = log.findIndex((l, i) => i > iLog && /node:navigated/.test(l));
  check('c run: click, console.log, navigation present', iClick >= 0 && iLog >= 0 && iNav >= 0, `idx click=${iClick} log=${iLog} nav=${iNav}`);
  check('c run: events in order', iClick < iLog && iLog < iNav, log.slice(-12).join(' / '));
  check('c run: frames painted', s.some(painted));
  await checkStructure('c run', d.page, 1, 1);
  const ex = await Promise.race([h.exited.then(x => (stopped.add(d.ctx), x)), sleep(30000).then(() => null)]);
  check('c run: exits by itself with 0', ex?.code === 0, JSON.stringify(ex) + (ex ? '' : ' (still running)') + ' ' + h.out.slice(-200));
  if (!ex) await stop(h);
  check('c run: script args untouched', /script args \["x","--no-open"\]/.test(h.out), h.out.slice(-200));
  report('run', d.issues); await d.ctx.close(); return d.issues;
}

// Interactive: --interactive, the control link the runner prints (its dashboard origin swapped for the local one).
// Only a dashboard with a tab strip and a runner with --interactive have it (master: n/a).
const hasInteractive = () => fs.readFileSync(path.join(SITE, 'dashboard.js'), 'utf8').includes("'strip'") && fs.readFileSync(path.join(REPO, BIN), 'utf8').includes('--interactive');
const jsonl = f => fs.existsSync(f) ? fs.readFileSync(f, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l)) : [];
const inputs = (f, kind, tabId) => jsonl(f).filter(e => e.type === 'event' && e.ev.type === 'node:input' && e.ev.kind === kind && (!tabId || e.tabId === tabId));
async function scenarioInteractive() {
  console.log('\n== d. interactive (take control, popup follow, typing, reload, give back)');
  if (!hasInteractive()) { console.log('n/a   d interactive: this checkout has no --interactive / tab strip'); return []; }
  const logFile = path.join(RUN, 'interactive.jsonl');
  const h = cli(['open', '--interactive', '--port', '0', '--no-open', P('/opener')], { env: { E2EBOT_LOG: logFile } }); const port = await h.port;
  if (!check('d interactive: live port printed', !!port, h.out.slice(-300))) { await stop(h); return []; }
  const link = await waitFor(() => (h.out.match(/control link[^\n]*?(http:\/\/127\.0\.0\.1:\d+\/\?port=\d+(#control=\S+))/) || [])[2], 15000, 100);
  if (!check('d interactive: control link printed', !!link, h.out.slice(-300))) { await stop(h); return []; }
  const d = await openDash(port, 'interactive', h, { hash: link, viewport: { width: 1300, height: 900 } }); const page = d.page;
  check('d interactive: dashboard connected', d.connected);
  await waitFor(() => page.evaluate(() => !!document.querySelector('canvas.active:not(.noframe)')), 20000);
  const tabsOf = () => page.$$eval('.strip button.tab', ts => ts.map(t => t.textContent + (t.classList.contains('active') ? '*' : '')));
  const frac = async (fx, fy) => { const b = await page.evaluate(() => { const c = document.querySelector('canvas.active'), r = c.getBoundingClientRect(); return { l: r.left, t: r.top, w: r.width, h: r.height, W: c.width, H: c.height }; });
    const k = Math.min(b.w / b.W, b.h / b.H), dw = b.W * k; await page.mouse.click(b.l + (b.w - dw) / 2 + fx * dw, b.t + fy * b.H * k); };
  await page.click('.take'); await sleep(1500);
  const take0 = inputs(logFile, 'take');
  // the log's node:input event has no w/h: the size shows in the frames the runner then sends
  check('d interactive: take logged and the controlled canvas is wider than 900 px', take0.length === 1 && (await page.evaluate(() => document.querySelector('canvas.active').width)) > 900, JSON.stringify(take0.map(t => t.ev)));
  const first = take0[0]?.tabId;
  await frac(0.1, 0.05);
  check('d interactive: popup opened and active, control followed it', await waitFor(async () => { const t = await tabsOf(); const k = inputs(logFile, 'take'); return t.length === 2 && /\*$/.test(t[1]) && k.length === 2 && k[1].tabId !== first; }, 8000), (await tabsOf()).join('|'));
  const pop = inputs(logFile, 'take')[1]?.tabId;
  // typing is checked in the runner's log: `input` events per tab (values are dropped without --values: counts are enough)
  const typed = t => jsonl(logFile).filter(e => e.type === 'event' && e.tabId === t && e.ev.type === 'input').length;
  await sleep(800); await frac(0.1, 0.05); await sleep(300);
  const popIn0 = typed(pop), openerIn0 = typed(first);
  await page.keyboard.type('hello');
  check('d interactive: text typed on the popup arrived (input events on the popup, 5 characters)', await waitFor(() => typed(pop) - popIn0 >= 5, 8000), `popup +${typed(pop) - popIn0}`);
  await sleep(500);
  check('d interactive: nothing typed reached the opener (no input events on it)', typed(first) === openerIn0, `opener +${typed(first) - openerIn0}`);
  await frac(0.1, 0.35); // close me
  check('d interactive: popup closed, opener active again and controlled', await waitFor(async () => { const t = await tabsOf(); const k = inputs(logFile, 'take'); return /\*$/.test(t[0] || '') && k.length === 3 && k[2].tabId === first; }, 8000), (await tabsOf()).join('|') + ' ' + inputs(logFile, 'take').length);
  const before = (await tabsOf()).join('|'), takes = inputs(logFile, 'take').length;
  const disabled = await page.evaluate(() => { const t = [...document.querySelectorAll('.strip button.tab.closed')]; t.forEach(b => b.click()); return t.map(b => b.disabled && b.getAttribute('aria-disabled') === 'true'); });
  await sleep(600);
  check('d interactive: clicking the closed tab (grace period) does nothing', disabled.length === 1 && disabled[0] && (await tabsOf()).join('|') === before && inputs(logFile, 'take').length === takes, `${disabled} ${before}`);
  const docs = () => jsonl(logFile).filter(e => e.type === 'event' && e.tabId === first && e.ev.type === 'doc-start').length, n0 = docs();
  await page.click('.reload');
  check('d interactive: reload -> node:input reload and a new doc-start', await waitFor(() => inputs(logFile, 'reload', first).length === 1 && docs() > n0, 8000), `reloads=${inputs(logFile, 'reload', first).length} docs ${n0}->${docs()}`);
  await page.click('.take'); await sleep(500);
  check('d interactive: give back restores the layout', await page.evaluate(() => !document.body.classList.contains('has-ctl') && /Take control/.test(document.querySelector('.take').textContent) && document.querySelector('.reload').hidden));
  check('d interactive: popup tab was never controlled after it closed', !!pop && inputs(logFile, 'take', pop).length === 1);
  stopped.add(d.ctx); await stop(h); report('interactive', d.issues); await d.ctx.close(); return d.issues;
}

// ---- main ----
console.log(`e2ebot end-to-end: ${REPO} (HEAD ${execFileSync('git', ['-C', REPO, 'rev-parse', '--short', 'HEAD']).toString().trim()})`);
const all = [];
try {
  dashBrowser = await chromium.launch({ headless: true });
  for (const sc of [scenarioDemo, scenarioOpen, scenarioRun, scenarioInteractive]) {
    try { all.push(...((await sc()) || [])); } catch (e) { check(sc.name + ' crashed', false, e.stack.split('\n').slice(0, 3).join(' ')); }
  }
} finally {
  for (const p of started) if (p.exitCode === null && p.signalCode === null) p.kill('SIGKILL');
  await dashBrowser?.close().catch(() => {}); for (const s of servers) { s.closeAllConnections?.(); s.close(); }
}
// Any dashboard console error/warning, pageerror, failed request or HTTP >= 400 fails the run, except these (expected noise):
const ALLOWED = [
  // none: the dashboard connects to a live server that is up while it is watched, and issues after the CLI stops are not recorded.
];
const bad = all.filter(i => !ALLOWED.some(re => re.test(i)));
console.log(`\nDashboard console/network issues total: ${all.length} (${bad.length} unexpected)`); for (const i of all) console.log('  ' + i);
check('no unexpected dashboard console errors, page errors or failed requests', bad.length === 0, bad.slice(0, 3).join(' | '));
console.log(failures ? `\n${failures} FAIL` : '\nall PASS'); process.exit(failures ? 1 : 0);
