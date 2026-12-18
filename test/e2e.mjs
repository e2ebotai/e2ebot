// Headless end-to-end check of the e2ebot CLI + dashboard (never opens the person's browser). Usage: node test/e2e.mjs [<repo dir>]   (temp files: $E2E_SCRATCH or a new dir in the OS temp dir)
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import net from 'node:net';
import { spawn, execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(process.argv.slice(2).find(a => !a.startsWith('--')) || path.join(HERE, '..'));
const { chromium } = createRequire(path.join(HERE, '..', 'package.json'))('playwright-core');
const SCRATCH = process.env.E2E_SCRATCH || fs.mkdtempSync(path.join(os.tmpdir(), 'e2ebot-e2e-'));
fs.mkdirSync(SCRATCH, { recursive: true });
const STATE_DIR = fs.mkdtempSync(path.join(SCRATCH, 'state-')); // never the real ~/.e2ebot
const RUN = path.join(SCRATCH, 'run-' + Date.now()); fs.mkdirSync(RUN);
const SHOTS = process.env.E2E_SHOTS || path.join(SCRATCH, 'shots'); fs.mkdirSync(SHOTS, { recursive: true });
const sleep = ms => new Promise(r => setTimeout(r, ms));
let failures = 0;
// The UI ticket (#t=) is a secret too: every printed line has it redacted, and the run ends with a guard.
// openHubDash records each ticket it takes from /ctl; any printed line or CLI output that holds one fails the run.
const printed = [], tickets = new Set();
const windows = t => { const w = []; for (let i = 0; i + 12 <= t.length; i++) w.push(t.slice(i, i + 12)); return w; };
const holdsTicket = text => [...tickets].some(t => windows(t).some(w => text.includes(w)));
const rawLog = console.log.bind(console);
const redact = s => { s = s.replace(/#t=\S+/g, '#t=<redacted>'); for (const t of tickets) s = s.split(t).join('<redacted>'); return s; };
console.log = (...a) => { const t = redact(a.map(x => typeof x === 'string' ? x : String(x)).join(' ')); printed.push(t); rawLog(t); };
const ALLOW_NA = process.argv.includes('--allow-na') || process.env.E2E_ALLOW_NA === '1';
const sections = []; let cur = null; // the section that check() counts into
const section = (letter, title) => { cur = { letter, title, status: 'ran', reason: '', pass: 0, fail: 0 }; sections.push(cur); console.log(`\n== ${letter}. ${title}`); };
const na = msg => { if (cur) { cur.status = 'n/a'; cur.reason = msg; } console.log(`n/a   ${msg}`); };
const check = (name, ok, detail = '') => { if (!ok) failures++; if (cur) cur[ok ? 'pass' : 'fail']++; console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  -- ' + detail : ''}`); return ok; };

async function waitFor(fn, ms = 15000, step = 200) {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) { try { const last = await fn(); if (last) return last; } catch {} await sleep(step); }
  return false;
}

// ---- servers ----
const servers = [];
const listen = srv => new Promise(r => { servers.push(srv); srv.listen(0, '127.0.0.1', () => r(srv.address().port)); });
const UI = path.join(REPO, 'src/ui'); // dashboard assets (the hub serves them)
const html = (title, body, script = '') => `<!doctype html><meta charset=utf-8><title>${title}</title><body>${body}${script}`;
const PAGES = {
  '/home': html('Home', '<h1>Home</h1><div id=clock></div><button id=b>press</button>',
    `<script>setInterval(()=>clock.textContent=new Date().toISOString(),150);b.onclick=()=>console.log('clicked-b');
if(location.search.includes('auto'))setInterval(()=>b.click(),1000)</script>`),
  '/login': html('Login', '<h1>Login</h1><input type=text placeholder=user><input type=password>', `<script>console.log('secret-login-log')</script>`),
  '/opener': html('Opener', '<a id=l href=/pop target=_blank onclick="window.open(\'/pop\',\'_blank\');return false" style="position:fixed;left:0;top:0;width:50vw;height:20vh;font-size:40px;background:#ddf">open popup</a><p style="position:fixed;left:2vw;top:30vh;width:90vw;margin:0;font:24px/1.5 sans-serif">' + 'Plain paragraph for a drag selection: the quick brown fox jumps over the lazy dog. '.repeat(30) + '</p><script>document.addEventListener("mouseup",()=>console.log("sel:"+getSelection().toString().length))</script>'),
  '/pop': html('Popup', '<input id=i autofocus oninput="document.title=\'val:\'+this.value" style="position:fixed;left:0;top:0;width:50vw;height:15vh;font-size:40px"><button id=c onclick="window.close()" style="position:fixed;left:0;top:30vh;width:50vw;height:15vh;font-size:40px">close me</button>'),
  '/static': html('Static', '<h1>Static</h1><p>Nothing here ever changes.</p>'),
  '/click': html('Click', '<button id=b onclick="console.log(\'clicked-ctl\')" style="position:fixed;left:25vw;top:50vh;width:50vw;height:30vh;font-size:40px">click me</button>'),
  '/slow': html('Slow', '<h1>Slow</h1><div id=clock></div>', `<script>setInterval(()=>clock.textContent=Date.now(),150)</script>`),
};
const pagesPort = await listen(http.createServer((q, r) => {
  const p = q.url.split('?')[0];
  if (!PAGES[p]) return r.writeHead(404).end('nf');
  r.writeHead(200, { 'content-type': 'text/html' }).end(PAGES[p]);
}));
const P = p => `http://127.0.0.1:${pagesPort}${p}`;

// ---- processes ----
const started = new Set();
function descendants(pid) {
  const out = execFileSync('ps', ['-axo', 'pid=,ppid=']).toString().trim().split('\n').map(l => l.trim().split(/\s+/).map(Number));
  const kids = new Set([pid]); let grew = true;
  while (grew) { grew = false; for (const [p, pp] of out) if (kids.has(pp) && !kids.has(p)) { kids.add(p); grew = true; } }
  kids.delete(pid); return [...kids];
}
const alive = pid => { try { process.kill(pid, 0); return true; } catch { return false; } };

const BIN = ['bin/e2ebot.mjs', 'bin/e2e.bot.mjs'].find(f => fs.existsSync(path.join(REPO, f)));
// Every run is a client of the hub of STATE_DIR (E2EBOT_HUB_PORT=0: a free port, never a hub of another project).
const handles = []; // every CLI run: its raw output is checked for tickets at the end
function cli(args, { env = {}, label } = {}) {
  const proc = spawn('node', [path.join(REPO, BIN), ...args], {
    env: { PATH: process.env.PATH, HOME: process.env.HOME, E2EBOT_OPEN: '0', E2EBOT_STATE_DIR: STATE_DIR, E2EBOT_HUB_PORT: '0', ...env }, stdio: ['ignore', 'pipe', 'pipe'],
  });
  started.add(proc);
  const h = { proc, out: '', label, exit: null }; handles.push(h);
  h.exited = new Promise(r => proc.on('exit', (code, sig) => { h.exit = { code, sig }; r(h.exit); }));
  h.closed = new Promise(r => proc.on('close', (code, sig) => r(h.exit || { code, sig }))); // 'close': stdout and stderr are fully drained
  const got = d => { h.out += d; }; proc.stdout.on('data', got); proc.stderr.on('data', got);
  h.port = waitFor(() => { const m = h.out.match(/connected to the e2ebot hub on 127\.0\.0\.1:(\d+)/); return m && +m[1]; }, 60000, 100);
  return h;
}
async function stop(h, sig = 'SIGINT') {
  if (h.exit) return h.exit;
  const kids = descendants(h.proc.pid);
  h.proc.kill(sig);
  const r = await Promise.race([h.exited, sleep(15000).then(() => null)]);
  if (!r) { h.forced = true; h.proc.kill('SIGKILL'); await h.exited; }
  await sleep(500);
  h.leftover = kids.filter(alive);
  return r;
}

// ---- dashboard ----
let dashBrowser;
// The hub's page for a scenario: connected once the run is listed ('live'). d.sent: what the page sent over its sockets.
async function dash(step, o = {}) { const d = await openHubDash(STATE_DIR, undefined, { step, ...o }); d.connected = !!await d.waitState('live'); return d; }
// The hub is detached (not the run's child): it may outlive a run's SIGINT, nothing else may.
const noLeft = h => h.leftover.every(p => hubPids(STATE_DIR).includes(p));
const takeState = page => page.evaluate(() => { const b = [...document.querySelectorAll('section.run .main button.take')]; return { enabled: b.filter(x => !x.hidden && !x.disabled).length, disabled: b.filter(x => x.disabled).length }; });
// One entry per tab. The dashboard shows one .row per window with a .tile per tab (its title line and canvas) and one .log per tab (only the
// active tab's is shown), and one h2 (the active tab's). Each tile is activated in turn so the h2 can be read, then the original active tile is restored.
// Both DOMs: the new one (.row > .tile) and master's (.card > .strip button.tab, canvas.active), so the harness gives a baseline there.
const snap = page => page.evaluate(() => {
  const byTab = (a, b) => (a.dataset.tab || '').localeCompare(b.dataset.tab || '', undefined, { numeric: true });
  const out = [];
  document.querySelectorAll('.row, .card').forEach((r, wi) => {
    const old = r.classList.contains('card'), tiles = [...r.querySelectorAll(old ? '.strip button.tab' : '.tile')].sort(byTab), cvs = old ? [...r.querySelectorAll('canvas')] : tiles.map(t => t.querySelector('canvas')), logs = old ? [...r.querySelectorAll('.log')] : tiles.map(t => [...r.querySelectorAll('.log')].find(l => l.dataset.tab === t.dataset.tab));
    const h2 = r.querySelector('h2'), act = tiles.find(t => t.classList.contains('active'));
    const tab = (i, t) => { const cv = cvs[i]; return {
      win: wi, tabs: tiles.length, strip: !!t, head: h2.textContent, w: cv.width, h: cv.height, n: +cv.dataset.n || 0,
      cls: (t ? t.className + ' ' : '') + cv.className + ' ' + (t ? '' : r.className),
      hidden: cv.classList.contains(old ? 'hidden' : 'noframe'), canvasActive: cv.classList.contains('active'), logHidden: logs[i].classList.contains('hidden'),
      tabActive: !t || t.classList.contains('active'), log: [...logs[i].querySelectorAll('div')].map(d => d.textContent),
    }; };
    if (!tiles.length) { out.push(tab(0, null)); return; }
    const shown = tiles.map((t, i) => tab(i, t)); // as displayed, before any click
    tiles.forEach((t, i) => { t.click(); shown[i].head = h2.textContent; });
    act?.click(); out.push(...shown);
  });
  return out;
});
// Structure of the dashboard: windows, tab counts, exactly one active tile/canvas and shown log per window and the h2 of the active tab.
const structure = page => page.evaluate(() => [...document.querySelectorAll('.row, .card')].map(r => {
  const byTab = (a, b) => (a.dataset.tab || '').localeCompare(b.dataset.tab || '', undefined, { numeric: true });
  const old = r.classList.contains('card'), tiles = [...r.querySelectorAll(old ? '.strip button.tab' : '.tile')].sort(byTab), cvs = old ? [...r.querySelectorAll('canvas')] : tiles.map(t => t.querySelector('canvas')), logs = old ? [...r.querySelectorAll('.log')] : tiles.map(t => [...r.querySelectorAll('.log')].find(l => l.dataset.tab === t.dataset.tab));
  const i = tiles.findIndex(t => t.classList.contains('active'));
  return { tabs: tiles.length, canvases: r.querySelectorAll('canvas').length, logs: r.querySelectorAll('.log').length, h2s: r.querySelectorAll('h2').length,
    activeTabs: tiles.filter(t => t.classList.contains('active')).length, activeCanvases: cvs.filter(v => v.classList.contains('active')).length,
    shownLogs: logs.filter(v => !v.classList.contains('hidden')).length,
    sameIndex: i >= 0 && cvs[i].classList.contains('active') && !logs[i].classList.contains('hidden'), head: r.querySelector('h2').textContent };
}));
const painted = c => !/\bnoframe\b/.test(c.cls) && c.w > 0 && c.h > 0 && !c.cls.includes('closed');
const byUrl = (cards, s) => cards.filter(c => c.head.includes(s));
function report(step, issues) { console.log(issues.length ? issues.map(i => '  ISSUE ' + i).join('\n') : `  (dashboard clean in step ${step})`); }


// One row per window, one canvas/log per tab, exactly one active tile and shown log per window, h2 follows the active tab.
// nTabs/nRows may be a function (re-read each try): a run that is still opening tabs (the demo) changes the count
// between two reads, so the structure is re-read until it matches counts taken right after it (bounded).
async function checkStructure(step, page, nTabs, nRows) {
  let st = await structure(page);
  if (typeof nTabs === 'function') {
    let want = await nTabs();
    await waitFor(async () => { st = await structure(page); want = await nTabs(); return st.reduce((a, c) => a + c.tabs, 0) === want[0] && st.length === want[1]; }, 5000, 100);
    [nTabs, nRows] = want;
  }
  check(`${step}: ${nRows} window row(s), one h2 each`, st.length === nRows && st.every(c => c.h2s === 1), JSON.stringify(st.map(c => c.h2s)));
  check(`${step}: ${nTabs} tabs, one canvas and one log per tab`, st.reduce((a, c) => a + c.tabs, 0) === nTabs && st.every(c => c.canvases === c.tabs && c.logs === c.tabs), JSON.stringify(st));
  check(`${step}: exactly one active tile, canvas and shown log per window, h2 of the active tab`, st.every(c => c.activeTabs === 1 && c.activeCanvases === 1 && c.shownLogs === 1 && c.sameIndex && c.head.length > 0), JSON.stringify(st));
}

// ---- scenarios ----
async function scenarioDemo() {
  section('a', 'demo');
  const h = cli(['demo']); const port = await h.port;
  if (!check('a demo: hub port printed', !!port, port || h.out.slice(-300))) { await stop(h); return; }
  const d = await dash('demo');
  check('a demo: dashboard connected', d.connected);
  if (hasInteractive()) check('a demo: interactive by default (the run section has an enabled Take button, no flags)', !!await waitFor(async () => (await takeState(d.page)).enabled >= 1, 15000, 200), JSON.stringify(await takeState(d.page)));
  const got = await waitFor(async () => { const s = await snap(d.page); return s.length >= 3 && s.some(painted) && s.some(c => c.log.length > 3) && s; }, 25000);
  const s = got || await snap(d.page);
  check('a demo: tabs shown (>=3)', s.length >= 3, `${s.length} tabs`);
  await checkStructure('a demo', d.page, async () => { const c = await snap(d.page); return [c.length, new Set(c.map(x => x.win)).size]; });
  check('a demo: frames painted (non-zero canvas)', s.some(painted), s.map(c => `${c.w}x${c.h}`).join(' '));
  check('a demo: events shown', s.some(c => c.log.length > 3), s.map(c => c.log.length).join(','));
  await sleep(12000);
  const s2 = await snap(d.page);
  const blocked = s2.filter(c => c.cls.includes('blocked'));
  check('a demo: login tab blocked (no frame, no login content)', blocked.length >= 1 && blocked.every(c => c.w === 0 && !c.log.some(l => /demo-user/.test(l))), blocked.map(c => c.head).join('|'));
  check('a demo: blocked header has no secret', !blocked.some(c => /demo-user/.test(c.head + c.log.join())));
  const ex = await stop(h);
  check('a demo: SIGINT exits 130 and no leftover process', ex?.code === 130 && noLeft(h), JSON.stringify(ex) + ' leftover=' + h.leftover);
  report('demo', d.issues); await d.ctx.close();
  return d.issues;
}

async function scenarioOpen() {
  section('b', 'open --block /login');
  const h = cli(['open', '--block', '/login', P('/home?auto'), P('/login?token=abc123')]); const port = await h.port;
  if (!check('b open: hub port printed', !!port, h.out.slice(-300))) { await stop(h); return []; }
  const d = await dash('open');
  check('b open: dashboard connected', d.connected);
  const ok = await waitFor(async () => { const s = await snap(d.page); const hm = byUrl(s, '/home'); return s.length === 2 && hm.length && painted(hm[0]) && hm[0].log.some(l => /clicked-b/.test(l)) && s.some(c => c.cls.includes('blocked')) && s; }, 25000);
  const s = ok || await snap(d.page);
  const home = byUrl(s, '/home')[0], login = s.find(c => c.cls.includes('blocked'));
  check('b open: 2 tabs', s.length === 2, s.map(c => c.head).join(' | '));
  await checkStructure('b open', d.page, 2, 1);
  check('b open: normal card has frames', !!home && painted(home), home && `${home.w}x${home.h}`);
  check('b open: click event in dashboard', !!home && home.log.some(l => / click /.test(l)), home?.log.slice(0, 3).join(' / '));
  check('b open: console event in dashboard', !!home && home.log.some(l => /console\.log.*clicked-b/.test(l)));
  check('b open: login card blocked, origin + rule only', !!login && /127\.0\.0\.1:\d+\/login/.test(login.head) && !/token|abc123|secret/.test(login.head), login?.head);
  check('b open: login card no frame', !!login && login.w === 0 && login.cls.includes('noframe'), login && `w=${login.w}`);
  check('b open: login card has no events from the login page', !!login && !login.log.some(l => /secret-login-log|abc123/.test(l)), `${login?.log.length} pre-block events: ` + login?.log.map(l => l.split(' ')[1]).join(','));
  const ex = await stop(h);
  check('b open: SIGINT exits 130, no leftover process', ex?.code === 130 && noLeft(h), JSON.stringify(ex) + ' leftover=' + h.leftover);
  report('open', d.issues); await d.ctx.close();
  // A static page emits no screencast frames by itself: the fallback must keep it alive. Wait for its header to show /static and for its
  // `load` event, settle, then the counter must advance in two separate 3 s windows (fallback fires ~1/s), canvas <= 1600x1200.
  const h2 = cli(['open', P('/static')]); let d2;
  try {
    const port2 = await h2.port;
    if (check('b static: hub port printed', !!port2, h2.out.slice(-300))) {
      d2 = await dash('static');
      // The row whose h2 shows /static.
      const cur = () => d2.page.evaluate(() => { const c = [...document.querySelectorAll('.row, .card')].find(c => c.querySelector('h2')?.textContent.includes('/static')); const cv = c?.querySelector('.tile.active canvas, canvas.active');
        return cv && { n: +cv.dataset.n || 0, w: cv.width, h: cv.height, loaded: [...c.querySelectorAll('.log div')].some(d => /\bload\b/.test(d.textContent)) }; });
      const ready = await waitFor(async () => { const f = await cur(); return f && f.loaded && f.w > 0 && f.n > 0; }, 20000);
      await sleep(1500);
      const f0 = ready && await cur();
      const f1 = f0 && await waitFor(async () => { const f = await cur(); return f.n > f0.n && f; }, 3000);
      const f2 = f1 && await waitFor(async () => { const f = await cur(); return f.n > f1.n && f; }, 3000);
      const fl = f2 || f1 || f0 || await cur();
      check('b static: static tab keeps getting frames (two 3 s windows), canvas <= 1600x1200', !!f2 && fl.w <= 1600 && fl.h <= 1200, `ready=${!!ready} n0=${f0?.n} n1=${f1?.n} n2=${f2?.n} ${fl?.w}x${fl?.h}`);
    }
  } finally {
    const ex2 = await stop(h2);
    check('b static: SIGINT exits 130, no leftover process', ex2?.code === 130 && noLeft(h2), JSON.stringify(ex2) + ' leftover=' + h2.leftover);
    if (d2) { report('static', d2.issues); await d2.ctx.close().catch(() => {}); d.issues.push(...d2.issues); }
  }
  return d.issues;
}

async function scenarioRun() {
  section('c', 'run script');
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
  console.log('script-done-marker');
};`);
  const h = cli(['run', script, 'x', '--no-open']); const port = await h.port;
  if (!check('c run: hub port printed', !!port, h.out.slice(-300))) { await stop(h); return []; }
  const d = await dash('run');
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
  const ex = await Promise.race([h.exited, sleep(30000).then(() => null)]);
  check('c run: exits by itself with 0', ex?.code === 0, JSON.stringify(ex) + (ex ? '' : ' (still running)') + ' ' + h.out.slice(-200));
  if (!ex) await stop(h);
  check('c run: script args untouched', /script args \["x","--no-open"\]/.test(h.out), h.out.slice(-200));
  report('run', d.issues); await d.ctx.close(); return d.issues;
}

// Interactive: --interactive, the control link the runner prints (its dashboard origin swapped for the local one).
// Only a dashboard with tiles and a runner with --interactive have it (older checkouts: n/a).
const hasInteractive = () => fs.readFileSync(path.join(UI, 'dashboard.js'), 'utf8').includes("'tiles") && fs.readFileSync(path.join(REPO, BIN), 'utf8').includes('--interactive');
const jsonl = f => fs.existsSync(f) ? fs.readFileSync(f, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l)) : [];
const inputs = (f, kind, tabId) => jsonl(f).filter(e => e.type === 'event' && e.ev.type === 'node:input' && e.ev.kind === kind && (!tabId || e.tabId === tabId));
async function scenarioInteractive() {
  section('d', 'interactive (take control, popup follow, typing, reload, give back)');
  if (!hasInteractive()) { na('d interactive: this checkout has no --interactive / tiles'); return []; }
  const logFile = path.join(RUN, 'interactive.jsonl');
  const h = cli(['open', '--interactive', P('/opener')], { env: { E2EBOT_LOG: logFile } }); const port = await h.port;
  if (!check('d interactive: hub port printed', !!port, h.out.slice(-300))) { await stop(h); return []; }
  const d = await dash('interactive', { viewport: { width: 1300, height: 900 } }); const page = d.page;
  check('d interactive: dashboard connected', d.connected);
  d.tag('interactive');
  await waitFor(() => page.evaluate(() => !!document.querySelector('canvas.active:not(.noframe)')), 20000);
  const tabsOf = () => page.$$eval('.tile', ts => ts.sort((a, b) => a.dataset.tab.localeCompare(b.dataset.tab, undefined, { numeric: true })).map(t => t.textContent + (t.classList.contains('active') ? '*' : '')));
  const frac = async (fx, fy) => { const b = await page.evaluate(() => { const c = document.querySelector('canvas.active'), r = c.getBoundingClientRect(); return { l: r.left, t: r.top, w: r.width, h: r.height, W: c.width, H: c.height }; });
    const k = Math.min(b.w / b.W, b.h / b.H), dw = b.W * k; await page.mouse.click(b.l + (b.w - dw) / 2 + fx * dw, b.t + fy * b.H * k); };
  await page.click('.main .take'); await sleep(1500);
  const take0 = inputs(logFile, 'take');
  // the log's node:input event has no w/h: the size shows in the frames the runner then sends
  check('d interactive: take logged and the controlled canvas is wider than 900 px', take0.length === 1 && (await page.evaluate(() => document.querySelector('canvas.active').width)) > 900, JSON.stringify(take0.map(t => t.ev)));
  const first = take0[0]?.tabId;
  const take1 = d.sent.find(m => m.t === 'take');
  check('d interactive: the first take already carries the expanded size (>= 1000 px wide)', !!take1 && take1.w >= 1000, JSON.stringify(take1));
  await frac(0.1, 0.05);
  // On the hub the control does not follow a new tab: the switch ends it (hubSwitch), and the person takes the popup with the button.
  check('d interactive: popup opened and active; the switch ended control (Take control offered again)', await waitFor(async () => { const t = await tabsOf(); return t.length === 2 && /\*$/.test(t[1]) && await page.evaluate(() => !document.body.classList.contains('has-ctl') && /Take control/.test(document.querySelector('.main .take').getAttribute('aria-label'))); }, 8000), (await tabsOf()).join('|'));
  check('d interactive: the runner logged the release of the opener', await waitFor(() => inputs(logFile, 'release', first).length === 1, 8000), String(inputs(logFile, 'release', first).length));
  await page.click('.main .take');
  check('d interactive: take on the popup is logged for the popup tab', await waitFor(() => { const k = inputs(logFile, 'take'); return k.length === 2 && k[1].tabId !== first; }, 8000), String(inputs(logFile, 'take').length));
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
  check('d interactive: popup closed, opener active again; the closed popup ended control', await waitFor(async () => { const t = await tabsOf(); return /\*$/.test(t[0] || '') && await page.evaluate(() => !document.body.classList.contains('has-ctl')); }, 8000), (await tabsOf()).join('|') + ' ' + inputs(logFile, 'take').length);
  const before = (await tabsOf()).join('|'), takes = inputs(logFile, 'take').length;
  const disabled = await page.evaluate(() => { const t = [...document.querySelectorAll('.tile.closed')]; t.forEach(b => b.click()); return t.map(b => b.tabIndex === -1 && !b.hasAttribute('aria-disabled')); });
  await sleep(600);
  check('d interactive: clicking the closed tab (grace period) does nothing', disabled.length === 1 && disabled[0] && (await tabsOf()).join('|') === before && inputs(logFile, 'take').length === takes, `${disabled} ${before}`);
  const docs = () => jsonl(logFile).filter(e => e.type === 'event' && e.tabId === first && e.ev.type === 'doc-start').length, n0 = docs();
  await page.click('.main .take');
  check('d interactive: take on the opener again is logged for the opener', await waitFor(() => { const k = inputs(logFile, 'take'); return k.length === 3 && k[2].tabId === first; }, 8000), String(inputs(logFile, 'take').length));
  await page.click('.main .reload');
  check('d interactive: reload -> node:input reload and a new doc-start', await waitFor(() => inputs(logFile, 'reload', first).length === 1 && docs() > n0, 8000), `reloads=${inputs(logFile, 'reload', first).length} docs ${n0}->${docs()}`);
  // press, move in steps and release on the canvas: the headless page must select text (the moves carry the held button)
  { const b = await page.evaluate(() => { const c = document.querySelector('canvas.active'), r = c.getBoundingClientRect(); return { l: r.left, t: r.top, w: r.width, h: r.height, W: c.width, H: c.height }; });
    const k = Math.min(b.w / b.W, b.h / b.H), at = (fx, fy) => [b.l + (b.w - b.W * k) / 2 + fx * b.W * k, b.t + fy * b.H * k];
    const [x0, y0] = at(0.03, 0.4), [x1, y1] = at(0.9, 0.6);
    await page.mouse.move(x0, y0); await page.mouse.down(); await sleep(100); await page.mouse.move(x1, y1, { steps: 15 }); await sleep(200); await page.mouse.up(); await sleep(500);
    const selLen = () => Math.max(-1, ...jsonl(logFile).filter(e => e.type === 'event' && e.tabId === first && /^console/.test(e.ev.type)).map(e => { const m = /sel:(\d+)/.exec(JSON.stringify(e.ev)); return m ? +m[1] : -1; }));
    await waitFor(() => selLen() > 20, 5000, 200); const sel = selLen();
    check('d interactive: press, move and release on the canvas selects text in the streamed page (drag keeps the held button)', sel > 20, 'logged selection length ' + sel); }
  await page.click('.main .take'); await sleep(500);
  check('d interactive: give back restores the layout', await page.evaluate(() => !document.body.classList.contains('has-ctl') && /Take control/.test(document.querySelector('.main .take').getAttribute('aria-label')) && document.querySelector('.main .reload').hidden));
  check('d interactive: popup tab was never controlled after it closed', !!pop && inputs(logFile, 'take', pop).length === 1);
  await stop(h); report('interactive', d.issues); await d.ctx.close(); return d.issues;
}

// Geometry helpers (run in the dashboard page).
const boxes = page => page.evaluate(() => [...document.querySelectorAll('.row')].map(r => { const b = e => { const x = e.getBoundingClientRect(); return { x: x.x, y: x.y, w: x.width, h: x.height }; };
  return { row: b(r), tiles: [...r.querySelectorAll('.tile')].sort((x, y) => x.dataset.tab.localeCompare(y.dataset.tab, undefined, { numeric: true })).map(b) }; }));
const near = (a, b, tol = 2) => Math.abs(a - b) <= tol;
const shot = (page, name) => page.screenshot({ path: path.join(SHOTS, name), scale: 'css' });

async function scenarioTiles() {
  section('e', 'one window, several tabs side by side (open, no --interactive)');
  if (!hasInteractive()) { na('e tiles: this checkout has no tiles'); return []; }
  const h = cli(['open', P('/home?auto'), P('/slow'), P('/static')]); const port = await h.port;
  if (!check('e tiles: hub port printed', !!port, h.out.slice(-300))) { await stop(h); return []; }
  const d = await dash('tiles', { viewport: { width: 1440, height: 900 } }); const page = d.page;
  check('e tiles: dashboard connected', d.connected);
  const drawn = await waitFor(() => page.evaluate(() => { const t = [...document.querySelectorAll('.tile canvas')]; return t.length === 3 && t.every(c => c.width > 0 && +c.dataset.n > 0); }), 25000);
  check('e tiles: 3 tiles in one row, every canvas drawn (width > 0)', !!drawn, JSON.stringify(await page.$$eval('.tile canvas', cs => cs.map(c => c.width))));
  const bx = await boxes(page);
  const t = bx[0]?.tiles || [];
  const big = await page.evaluate(() => { const b = e => { const x = e.getBoundingClientRect(); return { x: x.x, y: x.y, w: x.width, h: x.height }; }; return { main: b(document.querySelector('.main .tile')), strip: [...document.querySelectorAll('.strip .tile')].map(b) }; });
  check('e tiles: one cell, the large tab takes 76.4% of the width, the other 2 tabs are a column on the right', bx.length === 1 && t.length === 3 && big.strip.length === 2 && big.strip.every(x => x.x > big.main.x + big.main.w && near(x.x, big.strip[0].x, 1) && x.w > 200) && big.strip[1].y > big.strip[0].y && Math.abs(big.main.w / (big.main.w + 6 + big.strip[0].w) - 0.764) < 0.02, JSON.stringify(big));
  check('e tiles: the row fills the width of the page', bx[0] && bx[0].row.w >= 1440 * 0.9, JSON.stringify(bx[0]?.row));
  const act = () => page.$$eval('.row', rs => rs.map(r => { const a = r.querySelectorAll('.tile.active'), t = a[0], cs = t && getComputedStyle(t); return { n: a.length, main: !!t && t.parentNode === r.querySelector('.main'), vis: !!cs && cs.outlineStyle !== 'none' && cs.outlineWidth !== '0px' && !/, 0\)$/.test(cs.outlineColor), ctl: r.classList.contains('ctl') }; }));
  const okAct = a => a.length > 0 && a.every(x => x.n === 1 && x.main && (x.ctl || !x.vis));
  const a0 = await act();
  check('e tiles: exactly one active tile per row, it is the large one, no visible outline', okAct(a0), JSON.stringify(a0));
  const head0 = await page.textContent('.row h2'), main0 = await page.getAttribute('.main .tile', 'data-tab');
  await page.click('.strip .tile .thead');
  const a1 = await act(), main1 = await page.getAttribute('.main .tile', 'data-tab');
  check('e tiles: clicking a thumbnail makes it the large tab (the row header moves, still one large active tile)', okAct(a1) && main1 !== main0 && (await page.textContent('.row h2')) !== head0, JSON.stringify(a1) + ' ' + head0);
  await checkStructure('e tiles', page, 3, 1);
  await shot(page, '1-one-window-several-tabs.png');
  // Without --interactive the Take control button is visible but disabled, with the reason.
  const tb = await page.$eval('.main .take', b => { const r = b.getBoundingClientRect(); return { vis: !b.hidden && r.width > 0, dis: b.disabled, title: b.title, tip: b.dataset.tip, desc: b.getAttribute('aria-description'), text: b.getAttribute('aria-label') }; });
  check('e tiles: no --interactive: Take control shown, disabled, with tooltip and aria-description', tb.vis && tb.dis && tb.text === 'Take control' && tb.title === '' && tb.tip === 'Start the run with --interactive to take control' && tb.desc === tb.tip, JSON.stringify(tb));
  await page.click('.main .take', { force: true, timeout: 1500 }).catch(() => {}); await sleep(300);
  check('e tiles: the disabled button does nothing', await page.evaluate(() => !document.body.classList.contains('has-ctl')) && !d.sent.some(m => m.t === 'take'));
  // Under 900 px: one column, the cell is taller than wide (thumbnails below), the page does not scroll sideways.
  await page.setViewportSize({ width: 600, height: 900 }); await sleep(500);
  const nar = await page.evaluate(() => ({ sw: document.documentElement.scrollWidth, cw: document.documentElement.clientWidth, row: (r => [r.x, r.width])(document.querySelector('.row').getBoundingClientRect()), main: document.querySelector('.main').getBoundingClientRect().bottom, strip: document.querySelector('.strip').getBoundingClientRect().top }));
  check('e tiles: under 900 px the cell fits the width, the thumbnails sit below the large tab, no horizontal page scroll', nar.sw <= nar.cw && nar.row[0] >= 0 && nar.row[0] + nar.row[1] <= nar.cw + 1 && nar.strip >= nar.main, JSON.stringify(nar));
  const ex = await stop(h);
  check('e tiles: SIGINT exits 130, no leftover process', ex?.code === 130 && noLeft(h), JSON.stringify(ex) + ' leftover=' + h.leftover);
  report('tiles', d.issues); await d.ctx.close(); return d.issues;
}

// Two windows (two BrowserContexts) with --interactive: rows, take control (full-area layout, size sent after it), frames at the sharper
// device scale factor, give back. A `run` script adds a second context with attachLive (the CLI makes the first one, at scale factor 2).
async function scenarioWindows() {
  section('f', 'two windows: rows, take control (expanded tile), sharper frames, give back');
  if (!hasInteractive()) { na('f windows: this checkout has no --interactive / tiles'); return []; }
  const logFile = path.join(RUN, 'windows.jsonl'), script = path.join(RUN, 'windows.mjs');
  fs.writeFileSync(script, `import { attachLive } from ${JSON.stringify(pathToFileURL(path.join(REPO, 'src', 'index.mjs')).href)};
export default async ({ context, page, live }) => {
  console.log('dsf ' + await page.evaluate(() => devicePixelRatio) + ' vp ' + page.viewportSize().width);
  await page.goto(${JSON.stringify(P('/click'))});
  await (await context.newPage()).goto(${JSON.stringify(P('/home?auto'))});
  await (await context.newPage()).goto(${JSON.stringify(P('/slow'))});
  const c2 = await context.browser().newContext({ viewport: { width: 1024, height: 640 } }); await attachLive(c2, { live });
  await (await c2.newPage()).goto(${JSON.stringify(P('/static'))});
  await (await c2.newPage()).goto(${JSON.stringify(P('/slow'))});
  await new Promise(r => setTimeout(r, 240000));
};`);
  const h = cli(['run', '--interactive', script], { env: { E2EBOT_LOG: logFile } }); const port = await h.port;
  if (!check('f windows: hub port printed', !!port, h.out.slice(-300))) { await stop(h); return []; }
  const d = await dash('windows', { viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2 }); const page = d.page;
  check('f windows: dashboard connected', d.connected);
  const ready = await waitFor(() => page.evaluate(() => document.querySelectorAll('.row').length === 2 && document.querySelectorAll('.tile').length === 5 && [...document.querySelectorAll('.tile canvas')].every(c => c.width > 0 && +c.dataset.n > 0)), 30000);
  check('f windows: 2 rows, 5 tiles, every canvas drawn', !!ready, JSON.stringify(await page.$$eval('.row', rs => rs.map(r => [...r.querySelectorAll('canvas')].map(c => c.width)))));
  check('f windows: the CSS viewport stays 1280 wide', /vp 1280/.test(h.out), (h.out.match(/dsf \d+ vp \d+/) || [])[0]);
  await checkStructure('f windows', page, 5, 2);
  const out = await boxes(page), r = out.map(x => x.row);
  check('f windows: two cells side by side with the same height, tiles per cell 3 and 2, no cell overlaps', out.length === 2 && near(r[0].h, r[1].h, 2) && near(r[0].y, r[1].y, 2) && r[1].x >= r[0].x + r[0].w - 1 && out[0].tiles.length === 3 && out[1].tiles.length === 2, JSON.stringify(r.map(x => [x.x, x.y, x.w, x.h].map(Math.round))));
  check('f windows: each row has one active tile, the large one, with no visible outline', await page.evaluate(() => [...document.querySelectorAll('.row')].every(r => { const a = r.querySelectorAll('.tile.active'); return a.length === 1 && a[0].parentNode === r.querySelector('.main') && (r.classList.contains('ctl') || getComputedStyle(a[0]).outlineColor === 'rgba(0, 0, 0, 0)' || getComputedStyle(a[0]).outlineStyle === 'none'); })));
  const takeBtns = await page.$$eval('.main .take', bs => bs.map(b => !b.hidden && !b.disabled));
  check('f windows: the run is interactive, both rows can take control', takeBtns.length === 2 && takeBtns.every(Boolean), takeBtns.join());
  await shot(page, '2-two-windows.png');
  // The Home page auto-clicks every second and the follow rule puts the large tile of window 1 on Home when nobody controls it:
  // measure the layout once that settled, so give back can return to the same layout. The strip scroll is put back to 0 first: once the follow rule makes Home large again, the strip scrolls the tab that left the large slot into view (legitimate, timing dependent). The restore of the scroll is checked separately, right after give back.
  const settled = async () => { let prev = '', cur = '', n = 0; const ok = await waitFor(async () => { await page.evaluate(() => document.querySelectorAll('.strip').forEach(e => { e.scrollLeft = 0; })); cur = JSON.stringify({ b: await boxes(page), s: await page.evaluate(() => [...document.querySelectorAll('.strip')].map(e => [e.scrollLeft, e.scrollTop])) }); n = cur === prev ? n + 1 : 0; prev = cur; await sleep(200); return n >= 5 && await page.evaluate(() => document.querySelector('.row .tile.active .ttl')?.textContent === 'Home'); }, 20000, 50); return ok ? JSON.parse(cur) : null; }; // 5 identical samples (1 s): the large tab of window 2 also stops changing
  const sBefore = await settled(); const before = sBefore?.b; check('f windows: window 1 settles with Home as the large tile', !!before, 'no stable layout');
  if (!before) { await stop(h); report('windows', d.issues); await d.ctx.close(); return d.issues; }
  const tileBefore = before[0].tiles[0];
  // Make the "Click" tab (window 1) the active one, then take control.
  await page.click('.tile:has(.ttl:text-is("Click")) .thead');
  check('f windows: clicking the Click tile makes it the active one of its row', await page.evaluate(() => document.querySelector('.row .tile.active .ttl')?.textContent === 'Click'), 'row1 active');
  const sTake = await page.evaluate(() => [...document.querySelectorAll('.strip')].map(e => [e.scrollLeft, e.scrollTop]));
  const nSent = d.sent.length;
  await page.locator('.row').first().locator('.main .take').click(); d.tag('windows control');
  await waitFor(() => page.evaluate(() => document.body.classList.contains('has-ctl')), 5000);
  const ctl = await page.evaluate(() => { const r = document.querySelector('.row.ctl'), t = r?.querySelector('.tile.active'), x = t?.getBoundingClientRect(), hd = document.querySelector('header').getBoundingClientRect();
    return { tile: x && { x: x.x, y: x.y, w: x.width, h: x.height }, hdr: hd.height, vw: innerWidth, vh: innerHeight, otherRows: [...document.querySelectorAll('.row:not(.ctl)')].map(o => getComputedStyle(o).display), otherTiles: [...(r?.querySelectorAll('.tile:not(.active)') || [])].map(o => getComputedStyle(o.parentNode).display),
      view: t?.querySelector('.view').getBoundingClientRect().toJSON(), title: t?.querySelector('.ttl').textContent }; });
  const availH = ctl.vh - ctl.hdr - 26; // the cell bar (26 px) stays; no log strip in any cell
  check('f windows: controlled tile fills >= 90% of the width and of the height under the header', ctl.tile && ctl.tile.w >= 0.9 * ctl.vw && ctl.tile.h >= 0.9 * availH && ctl.tile.y >= ctl.hdr - 1, JSON.stringify({ ...ctl.tile, vw: ctl.vw, availH }));
  check('f windows: the header stays visible; other rows and tiles are hidden', ctl.hdr > 20 && ctl.otherRows.every(x => x === 'none') && ctl.otherTiles.every(x => x === 'none') && ctl.title === 'Click', JSON.stringify({ r: ctl.otherRows, t: ctl.otherTiles, title: ctl.title }));
  const takes = await waitFor(() => { const t = d.sent.slice(nSent).filter(m => m.t === 'take'); return t.length && t; }, 5000, 100) || [];
  const want = { w: Math.min(2560, Math.round(ctl.view.width * 2)), h: Math.min(1600, Math.round(ctl.view.height * 2)) };
  const exp = await waitFor(() => d.sent.slice(nSent).find(m => m.t === 'input' && m.m?.type === 'view' && near(m.m.w, want.w, 3) && near(m.m.h, want.h, 3)), 5000, 100); // hub: the take carries the small tile's size, the expanded size follows as a view message
  check('f windows: the expanded tile\'s device-pixel size reaches the run (larger than the small tile before)', takes.length >= 1 && !!exp && exp.m.w > tileBefore.w * 2, JSON.stringify({ first: takes[0], exp: exp?.m, want, small: [tileBefore.w * 2, tileBefore.h * 2].map(Math.round) }));
  check('f windows: the runner logged exactly one take', await waitFor(() => inputs(logFile, 'take').length === 1, 5000), String(inputs(logFile, 'take').length));
  const wide = await waitFor(async () => (await page.evaluate(() => document.querySelector('.row.ctl .tile.active canvas').width)) >= 1920, 15000, 200);
  const sharp = await waitFor(() => page.evaluate(() => document.querySelector('.row.ctl .tile.active canvas').width), 15000, 200);
  check('f windows: controlled canvas is >= 1.5x the CSS viewport width (CLI browser renders at 2x)', !!wide, `canvas ${sharp}px for a 1280 css px viewport`);
  // A click on the canvas lands on the page button (pointer mapping with the sharper frames).
  const geo = await page.evaluate(() => { const c = document.querySelector('.row.ctl .tile.active canvas'), r = c.getBoundingClientRect(); return { l: r.left, t: r.top, w: r.width, h: r.height, W: c.width, H: c.height }; });
  const k = Math.min(geo.w / geo.W, geo.h / geo.H), dw = geo.W * k;
  await page.mouse.click(geo.l + (geo.w - dw) / 2 + 0.5 * dw, geo.t + 0.65 * geo.H * k);
  check('f windows: a click on the expanded tile reaches the page (device scale factor 2 mapping)', await waitFor(() => jsonl(logFile).some(e => e.type === 'event' && e.ev.type === 'console.log' && /clicked-ctl/.test(JSON.stringify(e.ev))), 8000, 200), 'no clicked-ctl in the runner log');
  await shot(page, '3-control-mode.png');
  // Resizing the page resizes the expanded tile: a view message follows with the new device-pixel size.
  const nView = d.sent.length; await page.setViewportSize({ width: 1200, height: 800 });
  const vw = (await waitFor(() => d.sent.slice(nView).find(m => m.t === 'input' && m.m?.type === 'view'), 5000, 100))?.m; // a view message travels as input of the lease
  const nv = await page.evaluate(() => document.querySelector('.row.ctl .tile.active .view').getBoundingClientRect().toJSON());
  check('f windows: resizing sends a view message with the new tile size', !!vw && near(vw.w, Math.round(nv.width * 2), 3) && near(vw.h, Math.round(nv.height * 2), 3), JSON.stringify({ vw, nv: [nv.width * 2, nv.height * 2] }));
  await page.setViewportSize({ width: 1440, height: 900 }); await sleep(600);
  await page.click('.row.ctl .main .take'); d.tag('windows give back');
  await waitFor(() => page.evaluate(() => !document.body.classList.contains('has-ctl')), 5000);
  const sRest = await page.evaluate(() => [...document.querySelectorAll('.strip')].map(e => [e.scrollLeft, e.scrollTop])); // right after give back, before the follow rule moves the large tab
  const sAfter = await settled(); check('f windows: after give back the layout settles with Home as the large tile', !!sAfter, 'no stable layout after give back');
  const after = sAfter?.b || [];
  const same = after.length === before.length && after.every((o, i) => o.tiles.length === before[i].tiles.length && near(o.row.x, before[i].row.x) && near(o.row.y, before[i].row.y) && near(o.row.w, before[i].row.w) && near(o.row.h, before[i].row.h) && o.tiles.every((t, j) => ['x', 'y', 'w', 'h'].every(f => near(t[f], before[i].tiles[j][f]))));
  check('f windows: give back restores the same rows and tiles (count and boxes within 2 px)', same, JSON.stringify({ before: before.map(b => b.tiles.map(t => Math.round(t.x))), after: after.map(b => b.tiles.map(t => Math.round(t.x))) }));
  check('f windows: give back restores the strip scroll (within 2 px)', sRest.length === sTake.length && sRest.every((v, i) => near(v[0], sTake[i][0], 2) && near(v[1], sTake[i][1], 2)), JSON.stringify({ take: sTake, back: sRest }));
  check('f windows: after give back Take control is offered again in both rows and the runner logged a release', (await page.$$eval('.main .take', bs => bs.map(b => b.getAttribute('aria-label') + (b.disabled ? '!' : '')))).join() === 'Take control,Take control' && await waitFor(() => inputs(logFile, 'release').length >= 1, 5000), '');
  await shot(page, '4-after-give-back.png');
  const ex = await stop(h);
  check('f windows: SIGINT exits 130, no leftover process', ex?.code === 130 && noLeft(h), JSON.stringify(ex) + ' leftover=' + h.leftover);
  report('windows', d.issues); await d.ctx.close(); return d.issues;
}

// A row with more tiles than fit scrolls sideways: a new active tab is scrolled into view, and give back restores the scroll.
async function scenarioScroll() {
  section('h', 'strip scroll: the large tab is the active one, give back restores the strip scroll, keyboard');
  if (!hasInteractive()) { na('h scroll: this checkout has no --interactive / tiles'); return []; }
  const script = path.join(RUN, 'scroll.mjs');
  fs.writeFileSync(script, `export default async ({ context, page }) => {
  await page.goto(${JSON.stringify(P('/click'))});
  for (let i = 0; i < 5; i++) await (await context.newPage()).goto(${JSON.stringify(P('/slow'))});
  await new Promise(r => setTimeout(r, 120000));
};`);
  const h = cli(['run', '--interactive', script]); const port = await h.port;
  if (!check('h scroll: hub port printed', !!port, h.out.slice(-300))) { await stop(h); return []; }
  const d = await dash('scroll', { viewport: { width: 1000, height: 700 } }); const page = d.page;
  await waitFor(() => page.evaluate(() => document.querySelectorAll('.tile').length === 6), 30000);
  await sleep(800);
  // 6 tabs: the strip (right column) overflows and snaps; a DOM click on its last tile makes that tab the large one.
  await page.evaluate(() => { document.querySelector('.strip .tile:last-child').click(); }); await sleep(400);
  const lastTab = await page.evaluate(() => document.querySelector('.main .tile').dataset.tab);
  await page.evaluate(() => { document.querySelector('.strip').scrollTop = 1e6; }); await sleep(200);
  const ov = await page.evaluate(() => { const t = document.querySelector('.strip'); return { sh: t.scrollHeight, ch: t.clientHeight, st: t.scrollTop, act: document.querySelector('.tile.active')?.parentNode.className }; });
  check('h scroll: 6 tabs: the strip overflows and scrolls, the active tab is the large one in .main', ov.sh > ov.ch + 20 && ov.st > 0 && ov.act === 'main', JSON.stringify(ov));
  const before = await page.evaluate(() => document.querySelector('.strip').scrollTop);
  await page.click('.main .take'); d.tag('scroll control');
  await waitFor(() => page.evaluate(() => document.body.classList.contains('has-ctl')), 5000); await sleep(400);
  await page.click('.row.ctl .main .take'); d.tag('scroll give back');
  await waitFor(() => page.evaluate(() => !document.body.classList.contains('has-ctl')), 5000); await sleep(400);
  const after = await page.evaluate(() => document.querySelector('.strip').scrollTop);
  check('h scroll: give back restores the strip scroll (within 2 px) and the same tab is large', near(after, before, 2) && await page.evaluate(t => document.querySelector('.main .tile').dataset.tab === t, lastTab), JSON.stringify({ before, after }));
  // Keyboard: Enter and Space activate a tile; a closed tile is not focusable (tabindex -1) and aria-disabled.
  const strip = n => page.evaluate(n => { const t = document.querySelectorAll('.strip .tile')[n]; t.focus(); return t.dataset.tab; }, n);
  const big = () => page.evaluate(() => document.querySelector('.main .tile').dataset.tab);
  const t1 = await strip(1); await page.keyboard.press('Enter');
  check('h scroll: Enter on a focused thumbnail makes it the large tab', await big() === t1, t1);
  const t2 = await strip(2); await page.keyboard.press('Space');
  check('h scroll: Space on a focused thumbnail makes it the large tab', await big() === t2, t2);
  const fo = await page.evaluate(() => { const t = document.querySelectorAll('.strip .tile')[3]; t.focus(); return getComputedStyle(t).outlineStyle; });
  await page.keyboard.press('Tab'); await page.keyboard.press('Shift+Tab');
  const fv = await page.evaluate(() => { const t = document.activeElement; return t?.classList.contains('tile') ? getComputedStyle(t).outlineStyle : 'n/a:' + t?.tagName; });
  check('h scroll: a keyboard-focused tile shows a dashed focus outline', fv === 'dashed', fo + ' ' + fv);
  const ex = await stop(h);
  check('h scroll: SIGINT exits 130, no leftover process', ex?.code === 130 && noLeft(h), JSON.stringify(ex) + ' leftover=' + h.leftover);
  report('scroll', d.issues); await d.ctx.close(); return d.issues;
}


// `demo` is interactive unless turned off: --no-interactive and E2EBOT_INTERACTIVE=0 (any falsy spelling) keep it view only; open stays opt-in.
async function scenarioOptOut() {
  section('g', 'demo interactive by default, opt-out, open stays opt-in');
  if (!hasInteractive()) { na('g opt-out: this checkout has no tiles / --interactive (master)'); return []; } // on this checkout it always runs
  const issues = [];
  for (const [name, args, env, want] of [['demo --no-interactive', ['demo', '--no-interactive'], {}, false], ['demo E2EBOT_INTERACTIVE=Off', ['demo'], { E2EBOT_INTERACTIVE: 'Off' }, false], ['demo E2EBOT_INTERACTIVE=1', ['demo'], { E2EBOT_INTERACTIVE: '1' }, true], ['open (no flag)', ['open', P('/static')], {}, false]]) {
    const h = cli(args, { env }); const port = await h.port;
    if (!check(`g ${name}: hub port printed`, !!port, h.out.slice(-300))) { await stop(h); continue; }
    const d = await dash('opt-out ' + name); // the run section shows an enabled Take button only for an interactive run
    const ts = await waitFor(async () => { const t = await takeState(d.page); return (want ? t.enabled >= 1 : t.enabled === 0 && t.disabled >= 1) && t; }, 15000, 200) || await takeState(d.page);
    check(`g ${name}: the run section has ${want ? 'an enabled' : 'no enabled (a disabled)'} Take button`, d.connected && (want ? ts.enabled >= 1 : ts.enabled === 0 && ts.disabled >= 1), JSON.stringify(ts));
    check(`g ${name}: no control link line in the output`, !/control link/.test(h.out), h.out.slice(0, 300));
    report('opt-out', d.issues); issues.push(...d.issues); await d.ctx.close();
    const ex = await stop(h); check(`g ${name}: SIGINT exits 130, no leftover process`, ex?.code === 130 && noLeft(h), JSON.stringify(ex) + ' leftover=' + h.leftover);
  }
  return issues;
}

// ---- j. hub mode (the default since 0.8) ----
const HUB_ENV = dir => ({ E2EBOT_STATE_DIR: dir, E2EBOT_HUB_PORT: '0' });
const hubInfo = dir => { try { return JSON.parse(fs.readFileSync(path.join(dir, 'ui.json'), 'utf8')); } catch { return null; } };
const hubPids = dir => execFileSync('ps', ['-axo', 'pid=,command=']).toString().split('\n').filter(l => (l.includes('__hub-serve') || l.includes('hub-trace.mjs') || l.includes('hub-window.mjs')) && l.includes(dir)).map(l => +l.trim().split(/\s+/)[0]);
const portOpen = port => new Promise(r => { const s = net.connect(port, '127.0.0.1'); s.on('connect', () => { s.destroy(); r(true); }); s.on('error', () => r(false)); });
// A Node client of the hub's /ui socket (ticket from /ctl, as the browser UI gets it).
async function uiClient(dir) {
  const { connectHub } = await import(pathToFileURL(path.join(REPO, 'src/hub-auth.mjs')).href);
  const WS = createRequire(path.join(REPO, 'package.json'))('ws');
  const k = await connectHub({ dir, role: 'ctl', path: '/ctl', onMessage: () => {} });
  const t = await new Promise(r => { k.ws.once('message', d => r(JSON.parse(d.toString()))); k.ws.send('{"t":"ticket"}'); });
  const port = k.info.port; k.ws.close();
  const u = { msgs: [], bins: 0, rq: 0, frames: {}, byRun: {} }; // frames[tabId]: { n, seq, ep, ts[] } decoded from the binary header (3, run id, ep, seq, tab id)
  u.ws = new WS(`ws://127.0.0.1:${port}/ui`, { headers: { Origin: `http://127.0.0.1:${port}` } });
  u.ws.on('open', () => u.ws.send(JSON.stringify({ t: 'ticket', v: t.v })));
  u.ws.on('message', (d, bin) => { if (bin) { u.bins++; const b = Buffer.from(d); if (b[0] === 3) { u.byRun[b.toString('latin1', 2, 2 + b[1])] = (u.byRun[b.toString('latin1', 2, 2 + b[1])] ?? 0) + 1; let q = 2 + b[1]; const ep = b.readUInt32BE(q), seq = b.readUInt32BE(q + 4), tl = b[q + 8]; q += 9; const f = u.frames[b.toString('utf8', q, q + tl)] ??= { n: 0, seq: 0, ep: 0, ts: [] }; f.n++; f.seq = seq; f.ep = ep; f.ts.push(Date.now()); } } else u.msgs.push(JSON.parse(d.toString())); });
  u.wait = (fn, ms = 20000) => waitFor(() => u.msgs.find(fn), ms, 100);
  u.send = m => u.ws.send(JSON.stringify(m));
  return u;
}
// A case's own cleanup (only hubs of its own state dir): SIGTERM, wait for the exit, SIGKILL, wait for the exit.
async function reap(dir) {
  const pids = hubPids(dir); for (const pid of pids) { try { process.kill(pid, 'SIGTERM'); } catch {} }
  await waitFor(() => pids.every(p => !alive(p)), 3000, 100);
  for (const pid of pids) if (alive(pid)) { try { process.kill(pid, 'SIGKILL'); } catch {} }
  await waitFor(() => pids.every(p => !alive(p)), 3000, 100);
}
// Before its cleanup each case fails on any survivor: a process of its state dir, a descendant of its runs (Chromium too), an announced port still listening.
async function survivors(name, dir, hs, ports = []) {
  const hub = hubPids(dir), kids = hs.flatMap(h => [...(h.leftover || []).filter(alive), ...(h.exit ? [] : descendants(h.proc.pid))]), seen = new Set(ports);
  for (const h of hs) for (const m of h.out.matchAll(/127\.0\.0\.1:(\d+)/g)) seen.add(+m[1]);
  const info = hubInfo(dir); if (info?.port) seen.add(info.port);
  const open = []; for (const p of seen) if (p !== pagesPort && await portOpen(p)) open.push(p);
  check(`j hub ${name}: no survivor before cleanup (state-dir processes, run descendants, announced ports)`, !hub.length && !kids.length && !open.length, JSON.stringify({ hub, kids, open }));
}
const traceOf = f => { try { return fs.readFileSync(f, 'utf8').split('\n').filter(Boolean); } catch { return []; } };
async function hubStop(dir) { // the CLI's own stop path: /ctl stop
  const { connectHub } = await import(pathToFileURL(path.join(REPO, 'src/hub-auth.mjs')).href);
  const k = await connectHub({ dir, role: 'ctl', path: '/ctl', onMessage: () => {} }).catch(() => null);
  if (k) k.ws.send('{"t":"stop","reason":"cli"}');
  return !!await waitFor(() => hubPids(dir).length === 0, 10000, 200);
}
// The hub's dashboard page: a ticket from /ctl, a new context, the page listeners and a recorder (socket constructions, first sent type, draws per canvas).
// d.sent: the JSON the page sent; d.step: the tag of the issues (d.tag(s) sets it); d.allow: expect transport errors.
async function openHubDash(dir, hash, { step = 'j', viewport, deviceScaleFactor } = {}) {
  const { connectHub } = await import(pathToFileURL(path.join(REPO, 'src/hub-auth.mjs')).href);
  const k = await connectHub({ dir, role: 'ctl', path: '/ctl', onMessage: () => {} });
  const t = await new Promise(r => { k.ws.once('message', d => r(JSON.parse(d.toString()))); k.ws.send('{"t":"ticket"}'); });
  tickets.add(t.v);
  const port = k.info.port; k.ws.close();
  const ctx = await dashBrowser.newContext({ ...(viewport && { viewport }), ...(deviceScaleFactor && { deviceScaleFactor }) }), issues = [], sent = [], page = await ctx.newPage();
  await ctx.addInitScript(() => { const R = window.__rec = { ctor: [], out: [], sock: null }, O = window.WebSocket, D = CanvasRenderingContext2D.prototype.drawImage;
    window.WebSocket = function (u, p) { const ws = p === undefined ? new O(u) : new O(u, p); R.ctor.push(u); R.sock = ws; const s = ws.send.bind(ws);
      ws.send = d => { try { R.out.push(JSON.parse(d).t); } catch {} return s(d); }; return ws; };
    Object.assign(window.WebSocket, { CONNECTING: 0, OPEN: 1, CLOSING: 2, CLOSED: 3 }); window.WebSocket.prototype = O.prototype;
    CanvasRenderingContext2D.prototype.drawImage = function (...a) { this.canvas.dataset.n = (+this.canvas.dataset.n || 0) + 1; (this.canvas.__d ||= []).push(performance.now()); return D.apply(this, a); }; });
  const d = { ctx, page, issues, sent, port, step, allow: false, tag: s => { d.step = s; } };
  page.on('console', m => { if (['error', 'warning'].includes(m.type()) && !(d.allow && /WebSocket|ERR_/.test(m.text()))) issues.push(`[${d.step}] console.${m.type()}: ${m.text()}`); });
  page.on('pageerror', e => issues.push(`[${d.step}] pageerror: ${e.message}`));
  page.on('requestfailed', r => { if (!d.allow) issues.push(`[${d.step}] requestfailed: ${r.url()} ${r.failure()?.errorText}`); });
  page.on('response', r => { if (r.status() >= 400) issues.push(`[${d.step}] http ${r.status()}: ${r.url()}`); });
  page.on('websocket', ws => ws.on('framesent', e => { try { sent.push(JSON.parse(e.payload)); } catch {} }));
  await page.goto(`http://127.0.0.1:${port}/${hash ?? '#t=' + t.v}`);
  d.state = () => page.evaluate(() => document.body.dataset.state); d.waitState = (s, ms = 15000) => waitFor(async () => (await d.state()) === s, ms, 100);
  return d;
}
async function scenarioHub() {
  section('j', 'hub mode: runs stream through the hub (take, input, block, hub loss, stop, exit codes, demo --no-ui)');
  if (!fs.existsSync(path.join(REPO, 'src/hub.mjs'))) return na('this checkout has no hub (before 0.8)');
  const dir = fs.mkdtempSync(path.join(SCRATCH, 'hub-')); const logf = path.join(dir, 'run.jsonl'), trace1 = path.join(dir, 'trace.txt');
  let u, h, ui, th, dpg, dp2;
  try {
    // The test-owned launcher starts the first hub (its inbound trace: role and kind only); the run adopts it. A hub started later after the SIGKILL is the CLI's own and is not traced.
    th = spawn(process.execPath, [path.join(REPO, 'test/hub-trace.mjs'), dir, trace1], { env: { PATH: process.env.PATH, HOME: process.env.HOME }, stdio: 'ignore' });
    await waitFor(() => hubInfo(dir), 20000, 100);
    h = cli(['open', '--interactive', '--block', '/login', P('/click'), P('/login')], { env: { ...HUB_ENV(dir), E2EBOT_LOG: logf, E2EBOT_LABEL: 'hubcase' } });
    const line = await waitFor(() => h.out.match(/connected to the e2ebot hub on 127\.0\.0\.1:(\d+) as .* \((run-\S+)\)/), 60000, 100);
    check('j hub: the run prints its run id and the hub port', !!line, h.out.slice(-300));
    check('j hub: no legacy lines (live view, runs index, control link)', !/live view on|runs index|control link/.test(h.out), h.out.slice(-300));
    ui = hubInfo(dir);
    check('j hub: ui.json names a live hub pid and the printed port', !!ui && alive(ui.pid) && line && +line[1] === ui.port, JSON.stringify(ui && { pid: ui.pid, port: ui.port }));
    u = await uiClient(dir);
    const runs = await u.wait(m => m.t === 'runs');
    check('j hub: the UI lists the run with its label', runs?.list?.[0]?.label === 'hubcase' && runs.list[0].interactive === true, JSON.stringify(runs));
    // The viewer may sync before the second tab is published: the tab list is the latest snapshot plus the tab and blocked messages after it.
    const tabsNow = () => { const m = new Map(); for (const x of u.msgs) { if (x.t === 'snapshot') { m.clear(); for (const t of x.tabs) m.set(t.tabId, t); } else if (x.t === 'tab' && x.tab) m.set(x.tab.tabId, x.tab); else if (x.t === 'blocked') m.set(x.tabId, { tabId: x.tabId, url: x.url, title: '', status: 'blocked', ep: x.ep }); } return [...m.values()]; };
    const tabs2 = await waitFor(() => { const t = tabsNow(); return t.length >= 2 && t.some(x => x.status === 'blocked') && t; }, 20000, 100);
    const snap = { tabs: tabs2 || [], events: u.msgs.flatMap(x => (x.t === 'snapshot' ? x.events : x.t === 'event' ? [x] : [])) };
    const click = snap?.tabs.find(t => t.url.endsWith('/click')), login = snap?.tabs.find(t => t.status === 'blocked');
    check('j hub: snapshot has the open tab and a blocked tab', !!click && !!login, JSON.stringify(snap?.tabs));
    check('j hub: the blocked tab shows only the origin and the rule', !!login && login.title === '' && !/secret/.test(login.url) && !JSON.stringify(snap.events).includes('secret-login-log'), JSON.stringify(login));
    check('j hub: frames arrive (binary)', !!await waitFor(() => u.bins > 0, 15000, 100), 'bins ' + u.bins);
    if (click) {
      const run = runs.list[0].run;
      u.send({ t: 'take', run, rq: ++u.rq, tabId: click.tabId, ep: click.ep, w: 1280, h: 720 });
      const tr = await u.wait(m => m.t === 'take-reply' && m.rq === u.rq);
      check('j hub: take is granted with a lease', tr?.ok === true && tr.lease !== undefined, JSON.stringify(tr));
      if (tr?.ok) {
        const b0 = u.bins; await waitFor(() => u.bins >= b0 + 2 && u.frames[click.tabId]?.n >= 2, 10000, 100); // the run learns the page geometry from a frame after the resize
        const fr = u.frames[click.tabId], ep = fr?.ep ?? click.ep; check('j hub: frame headers decode (tab id, seq, ep) for the taken tab', !!fr && fr.n >= 2 && fr.seq > 0, JSON.stringify(fr && { n: fr.n, seq: fr.seq, ep: fr.ep }));
        for (const action of ['move', 'down', 'up']) u.send({ t: 'input', run, lease: tr.lease, ep, m: { type: 'mouse', tabId: click.tabId, action, x: 0.5, y: 0.65, seq: u.frames[click.tabId]?.seq ?? 0, ...(action === 'move' ? {} : { button: 'left', clicks: 1 }) } });
        check('j hub: a click through the hub reaches the page', !!await waitFor(() => fs.existsSync(logf) && fs.readFileSync(logf, 'utf8').includes('clicked-ctl'), 15000, 200), 'log has no clicked-ctl; ui: ' + JSON.stringify(u.msgs.filter(m => m.t !== 'event' && m.t !== 'snapshot').slice(-4)) + JSON.stringify(tr) + ' out: ' + h.out.slice(-400));
        u.send({ t: 'release', run, rq: ++u.rq, tabId: click.tabId, lease: tr.lease });
        const rr = await u.wait(m => m.t === 'release-reply' && m.rq === u.rq, 8000);
        check('j hub: release is acknowledged with an explicit released ok:true', rr?.ok === true, JSON.stringify(rr));
      }
    }
    const log = fs.existsSync(logf) ? fs.readFileSync(logf, 'utf8') : '';
    check('j hub: the JSONL log has no text of the blocked tab', !log.includes('secret-login-log'), '');
    const inp = log.split('\n').filter(l => l.includes('node:input')).length;
    check('j hub: the log shows node:input events (kind only)', inp > 0 && !/"x":0\.5/.test(log.split('\n').filter(l => l.includes('node:input')).join('')), 'inputs ' + inp);
    // J1-J6: the dashboard page of the hub (the Node client released the lease first)
    dpg = await openHubDash(dir); const dp = dpg;
    const live = await dp.waitState('live'), tiles = () => dp.page.locator('section.run .tile').count();
    check('j hub J1: the page reaches live, the run section is visible, one tile per tab', !!live && await dp.page.locator('section.run').first().isVisible() && !!await waitFor(async () => (await tiles()) === 2, 15000, 100), 'state ' + await dp.state() + ' tiles ' + await tiles());
    const clickN = () => dp.page.evaluate(() => +([...document.querySelectorAll('.tile:not(.blocked) canvas')][0]?.dataset.n || 0));
    check('j hub J2: the /click tile is painted (draw count > 0)', !!await waitFor(async () => (await clickN()) > 0, 15000, 100), 'draws ' + await clickN());
    const bl = await dp.page.evaluate(() => { const t = document.querySelector('.tile.blocked'); return t && { text: t.innerText, w: t.querySelector('canvas').width, n: +(t.querySelector('canvas').dataset.n || 0), html: document.documentElement.outerHTML }; });
    check('j hub J3: blocked tile shows the origin plus /login only; canvas width 0; no draws; no secret in page text or attributes', !!bl && /\/login/.test(bl.text) && !/secret|Login/.test(bl.text) && bl.w === 0 && bl.n === 0 && !/secret-login-log/.test(bl.html), JSON.stringify(bl && { ...bl, html: bl.html.length }));
    const nClicks = () => (fs.readFileSync(logf, 'utf8').match(/clicked-ctl/g) || []).length, l0 = fs.existsSync(logf) ? nClicks() : 0;
    await dp.page.locator('section.run .main button.take').first().dispatchEvent('click');
    const took = await waitFor(() => dp.page.evaluate(() => document.querySelectorAll('section.run .row.ctl').length === 1), 10000, 100);
    const n0 = await clickN(), moved = await waitFor(async () => (await clickN()) > n0 + 1, 10000, 100); await sleep(500);
    const cv = dp.page.locator('section.run .row.ctl canvas').first(), bb = await cv.boundingBox().catch(() => null);
    if (bb) await cv.click({ position: { x: bb.width / 2, y: bb.height * 0.65 } }).catch(() => {});
    const clicked = await waitFor(() => nClicks() > l0, 15000, 200);
    await dp.page.locator('section.run .main button.take').first().dispatchEvent('click');
    const gave = await waitFor(() => dp.page.evaluate(() => document.querySelectorAll('section.run .row.ctl').length === 0), 10000, 100);
    check('j hub J4: the page takes the /click tile, a click in the picture gives a new clicked-ctl line, give back ends control', !!took && !!moved && !!clicked && !!gave, JSON.stringify({ took, moved, clicked, gave }));
    dp.step = 'J5'; await dp.page.reload(); const re = await dp.waitState('live');
    check('j hub J5: reload reaches live; the first sent type is session', !!re && (await dp.page.evaluate(() => window.__rec.out[0])) === 'session', JSON.stringify(await dp.page.evaluate(() => window.__rec.out.slice(0, 3))));
    dp.step = 'J6'; dp.allow = true; await dp.page.evaluate(() => window.__rec.sock.close()); const lost = await dp.waitState('hub-lost', 5000), back = await dp.waitState('live', 15000);
    const again1 = await waitFor(async () => (await clickN()) > 0, 15000, 100);
    check('j hub J6: a closed socket gives hub-lost, then live; the /click tile paints again', !!lost && !!back && !!again1, JSON.stringify({ lost, back, again1 }));
    await dp.ctx.close(); // the hub SIGKILL below must not count as a page error
    // hub loss: SIGKILL the hub; the run goes on and says so
    process.kill(ui.pid, 'SIGKILL');
    check('j hub: hub SIGKILL: the run prints that the UI is lost and keeps running', !!await waitFor(() => /e2ebot UI lost; reconnecting/.test(h.out), 15000, 100) && !h.exit, h.out.slice(-300));
    const again = await waitFor(() => { const n = hubInfo(dir); return n && n.pid !== ui.pid && alive(n.pid) && n; }, 30000, 200); // the run starts a new hub (it replaces the lost one)
    check('j hub: the run reconnects to a new hub', !!again, h.out.slice(-300));
    const onNew = again && await waitFor(() => h.out.includes(`connected to the e2ebot hub on 127.0.0.1:${again.port} `), 30000, 200);
    check('j hub: the new hub has a new generation and the run streams to it', !!again && again.generation !== ui.generation && !!onNew, JSON.stringify(again && { g0: ui.generation, g1: again.generation }) + h.out.slice(-200));
    u.ws.terminate(); u = await uiClient(dir);
    const runs2 = await u.wait(m => m.t === 'runs' && m.list?.some(r => r.label === 'hubcase'), 20000);
    check('j hub: a viewer of the new generation sees the run and receives frames with a decoded seq', !!runs2 && !!await waitFor(() => Object.values(u.frames).some(f => f.n > 0 && f.seq > 0), 20000, 100), JSON.stringify(u.frames).slice(0, 200));
    const ex = await stop(h);
    { const tr = traceOf(trace1); // after the run exit; /run and /ctl positive controls, then no show
      check('j hub: the run never sent a show message (inbound trace of the first hub: /run and /ctl each have lines, none is show; the UI sent none)', tr.some(l => l.startsWith('run ')) && tr.some(l => l.startsWith('ctl ')) && !tr.some(l => / show$/.test(l)) && !u.msgs.some(m => m.t === 'show'), tr.join('|').slice(0, 300)); }
    check('j hub: SIGINT exits 130 without a forced kill; the hub (detached, not its child) is the only thing left', ex?.code === 130 && !h.forced && h.leftover.every(p => hubPids(dir).includes(p)), JSON.stringify(ex) + ' ' + h.leftover);
    dp2 = await openHubDash(dir); dp2.step = 'J7'; const live2 = await waitFor(async () => ['live', 'hub-none'].includes(await dp2.state()), 15000, 100); // the run has ended: the new hub lists no run
    const stopOk = await hubStop(dir); dp2.allow = true; const hs = await dp2.waitState('hub-stopped', 10000), c0 = await dp2.page.evaluate(() => window.__rec.ctor.length); await sleep(3000);
    check('j hub J7: /ctl stop gives hub-stopped and no socket is constructed over 3 s', !!live2 && stopOk && !!hs && (await dp2.page.evaluate(() => window.__rec.ctor.length)) === c0, JSON.stringify({ live2, stopOk, hs }));
    check('j hub J8: no console error or warning, page error or failed request in J1-J7 (the J6 transport error excepted)', !dpg.issues.length && !dp2.issues.length, JSON.stringify([...dpg.issues, ...dp2.issues]).slice(0, 600));
    check('j hub: stop through /ctl ends the new hub and closes its port', stopOk && !!again && !await portOpen(again.port), 'pids ' + hubPids(dir));
    check('j hub case 1: no survivor of its state dir', hubPids(dir).length === 0 && h.leftover.every(p => !alive(p) || hubPids(dir).includes(p)), '');
  } finally { u?.ws?.terminate(); await dpg?.ctx.close().catch(() => {}); await dp2?.ctx.close().catch(() => {}); if (h) await survivors('case 1', dir, [h]); if (h) await stop(h).catch(() => {}); try { th?.kill('SIGKILL'); } catch {} await reap(dir); }
  // stop through /ctl: a new run starts a new hub; the stop ends it and the port closes
  const dir2 = fs.mkdtempSync(path.join(SCRATCH, 'hub-'));
  const h2 = cli(['open', P('/static')], { env: HUB_ENV(dir2) });
  try {
    await waitFor(() => /connected to the e2ebot hub/.test(h2.out), 60000, 100);
    const i2 = hubInfo(dir2);
    check('j hub: a second state dir gets its own hub', !!i2 && alive(i2.pid) && i2.pid !== ui?.pid, JSON.stringify(i2 && i2.pid));
    check('j hub: stop through /ctl ends the hub process and closes its port', !!i2 && await hubStop(dir2) && !await portOpen(i2.port), 'pids ' + hubPids(dir2));
    check('j hub: stop leaves a stopped.json marker', fs.existsSync(path.join(dir2, 'stopped.json')), '');
    const x2 = await stop(h2); // the run has no hub now: it keeps its JSONL log and ends on SIGINT
    check('j hub case 2: no survivor and no forced kill', !h2.forced && x2?.code === 130 && hubPids(dir2).length === 0 && h2.leftover.length === 0, JSON.stringify(x2) + ' ' + h2.leftover);
  } finally { await survivors('case 2', dir2, [h2]); await stop(h2).catch(() => {}); await reap(dir2); }
  // run: exit 0 and 1 are the script's, the hub outlives the run and stays until stopped
  const dir3 = fs.mkdtempSync(path.join(SCRATCH, 'hub-'));
  const okS = path.join(RUN, 'ok-hub.mjs'), badS = path.join(RUN, 'bad-hub.mjs');
  fs.writeFileSync(okS, `export default async ({ page, args }) => { await page.goto(${JSON.stringify(P('/static'))}); console.log('ARGS ' + JSON.stringify(args)); };\n`);
  fs.writeFileSync(badS, `export default async () => { throw new Error('boom'); };\n`);
  const r0 = cli(['run', okS], { env: HUB_ENV(dir3) }); let r1, rp, rq;
  try {
    const x0 = await r0.exited;
    check('j hub: run exits 0 when the script returns', x0.code === 0, JSON.stringify(x0) + r0.out.slice(-200));
    r1 = cli(['run', badS], { env: HUB_ENV(dir3) }); const x1 = await r1.exited;
    check('j hub: run exits 1 when the script throws', x1.code === 1 && /boom/.test(r1.out), JSON.stringify(x1));
    rp = cli(['run', okS, '--port', '1'], { env: HUB_ENV(dir3) }); const xp = await rp.exited;
    check('j hub: run s.mjs --port 1 passes the arg to the script (args inspected)', xp.code === 0 && /ARGS \["--port","1"\]/.test(rp.out), JSON.stringify(xp) + rp.out.slice(-200));
    rq = cli(['run', '--port', '1', okS], { env: HUB_ENV(dir3) }); const xq = await rq.exited;
    check('j hub: --port before the script exits 2 (unknown option)', xq.code === 2 && /--port/.test(rq.out), JSON.stringify(xq) + rq.out.slice(-200));
    check('j hub: the hub of the finished runs stops with /ctl and leaves nothing', await hubStop(dir3), 'pids ' + hubPids(dir3));
  } finally { await survivors('case 3', dir3, [r0, r1, rp, rq].filter(Boolean)); for (const r of [r0, r1, rp, rq]) if (r) await stop(r).catch(() => {}); await reap(dir3); }
  // after a hub stop the run goes log-only and its JSONL keeps growing
  const dir5 = fs.mkdtempSync(path.join(SCRATCH, 'hub-')), log5 = path.join(dir5, 'run.jsonl'), grow = path.join(RUN, 'grow-hub.mjs');
  fs.writeFileSync(grow, `export default async ({ page }) => { await page.goto(${JSON.stringify(P('/slow'))}); for (let i = 0; i < 160; i++) { await page.evaluate(n => console.log('tick' + n), i); await new Promise(r => setTimeout(r, 250)); } };\n`);
  const h5 = cli(['run', grow], { env: { ...HUB_ENV(dir5), E2EBOT_LOG: log5 } });
  try {
    await waitFor(() => /connected to the e2ebot hub/.test(h5.out), 60000, 100);
    const size = () => { try { return fs.statSync(log5).size; } catch { return 0; } };
    check('j hub case 5: the JSONL grows while the hub is up', !!await waitFor(() => size() > 200, 15000, 100), 'size ' + size());
    const i5 = hubInfo(dir5); check('j hub case 5: the hub stops through /ctl', await hubStop(dir5) && !!i5 && !await portOpen(i5.port), 'pids ' + hubPids(dir5));
    const lo = await waitFor(() => h5.out.includes('[e2ebot] e2ebot UI stopped; this run keeps only its JSONL log until an e2ebot UI starts again\n'), 20000, 100); const s0 = size(); await sleep(2500);
    check('j hub case 5: after the stop the run prints the exact log-only line (not a loss line)', !!lo && !/UI lost; reconnecting/.test(h5.out), h5.out.slice(-300));
    check('j hub case 5: no replacement hub starts while the run lives', hubPids(dir5).length === 0 && !hubInfo(dir5)?.pid, 'pids ' + hubPids(dir5) + ' ' + JSON.stringify(hubInfo(dir5)));
    check('j hub case 5: after the stop the JSONL keeps growing (log-only)', size() > s0 && !h5.exit, `size ${s0} -> ${size()} ` + h5.out.slice(-200));
    // a person starts a new hub (another run) in the same state dir: the waiting run rejoins it and never started one itself
    const nUp = () => (h5.out.match(/connected to the e2ebot hub/g) || []).length;
    const hb5 = cli(['open', '--no-open', P('/static')], { env: HUB_ENV(dir5) }); // another run starts the new hub
    try {
      const re = await waitFor(() => nUp() >= 2, 30000, 100);
      const n5 = hubInfo(dir5), id5 = h5.out.match(/\((run-\S+)\)/)?.[1]; let u5, runs5;
      try { u5 = n5 && await uiClient(dir5); runs5 = u5 && await u5.wait(m => m.t === 'runs' && m.list?.some(r => r.runId === id5), 20000); } finally { u5?.ws?.terminate(); }
      check('j hub case 5: a hub started later is rejoined (the run prints "connected to the e2ebot hub" a second time) and that hub lists the run', !!re && !!n5 && n5.generation !== i5?.generation && !!id5 && !!runs5, JSON.stringify({ re: !!re, n5: n5?.generation, i5: i5?.generation, id5, runs5 }).slice(0, 400) + h5.out.slice(-300));
    } finally { await stop(hb5).catch(() => {}); }
    const x5 = await Promise.race([h5.exited, sleep(60000).then(() => null)]);
    check('j hub case 5: the script ends with exit 0, no forced kill, the waiting run delayed nothing', x5?.code === 0 && !h5.forced, JSON.stringify(x5) + h5.out.slice(-200));
    check('j hub case 5: the hub that the run rejoined stops with /ctl and leaves nothing', await hubStop(dir5), 'pids ' + hubPids(dir5));
  } finally { await survivors('case 5', dir5, [h5]); await stop(h5).catch(() => {}); await reap(dir5); }
  // open --cdp-port: a Playwright client over CDP adds tabs; the run keeps streaming; the port is exclusive; SIGINT cleans up
  const freePort = () => new Promise(r => { const s = net.createServer().listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => r(p)); }); });
  const userDataDir = port => { try { for (const l of execFileSync('ps', ['-axo', 'args=']).toString().split('\n')) { if (l.includes(`--remote-debugging-port=${port}`)) { const m = l.match(/--user-data-dir=(\S+)/); if (m) return m[1]; } } } catch {} return null; };
  const jrows = f => { try { return fs.readFileSync(f, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l)); } catch { return []; } };
  const dirC = fs.mkdtempSync(path.join(SCRATCH, 'hub-')), logC = path.join(dirC, 'run.jsonl'), cdpPort = await freePort();
  const hC = cli(['open', '--no-open', '--cdp-port', String(cdpPort), '--block', '/login', P('/static')], { env: { ...HUB_ENV(dirC), E2EBOT_LOG: logC } }); let hC2, cb;
  try {
    const line = await waitFor(() => hC.out.match(/\[e2ebot\] CDP endpoint http:\/\/127\.0\.0\.1:\d+ \(connectOverCDP[^\n]*/)?.[0], 60000, 100);
    const streamed = await waitFor(() => /streaming 1 tab; press Ctrl-C to stop/.test(hC.out), 30000, 100);
    check('j cdp 5: the CDP endpoint line is printed after "loaded" and the "streaming 1 tab" line still follows', !!line && line.includes(`127.0.0.1:${cdpPort} `) && !!streamed && hC.out.indexOf('loaded') < hC.out.indexOf('CDP endpoint') && hC.out.indexOf('CDP endpoint') < hC.out.indexOf('streaming 1 tab'), hC.out.slice(-300));
    console.log('   ' + line);
    const lsof = execFileSync('lsof', ['-nP', `-iTCP:${cdpPort}`, '-sTCP:LISTEN', '-Fn']).toString().split('\n').filter(l => l.startsWith('n'));
    check('j cdp 1: the CDP port listens on 127.0.0.1 only (lsof)', lsof.length >= 1 && lsof.every(l => l === `n127.0.0.1:${cdpPort}`), JSON.stringify(lsof));
    const udd = userDataDir(cdpPort);
    check('j cdp: the temp profile dir is found (Chromium --user-data-dir) and exists while the run lives', !!udd && /e2ebot-cdp-/.test(udd) && fs.existsSync(udd), String(udd));
    cb = await chromium.connectOverCDP(`http://127.0.0.1:${cdpPort}`);
    const pg = await cb.contexts()[0].newPage(); await pg.goto(P('/slow'));
    const seen = await waitFor(() => jrows(logC).some(r => r.type === 'tab' && r.tab?.url === P('/slow')), 10000, 200);
    check('j cdp: a tab opened by the CDP client reaches the JSONL log', !!seen, JSON.stringify(jrows(logC).filter(r => r.type === 'tab').map(r => r.tab.url)));
    const pb = await cb.contexts()[0].newPage(); await pb.goto(P('/login?cdp=1'));
    const blk = await waitFor(() => jrows(logC).some(r => r.type === 'blocked'), 10000, 200);
    check('j cdp 3: --block applies to a CDP client tab: a blocked row, and no tab row with the blocked URL', !!blk && !jrows(logC).some(r => r.type === 'tab' && /\/login/.test(r.tab?.url || '')), JSON.stringify(jrows(logC).filter(r => r.type === 'blocked')).slice(0, 300));
    const own = await cb.newContext(); const po = await own.newPage(); await po.goto(P('/click'));
    const ownSeen = await waitFor(() => jrows(logC).some(r => r.type === 'tab' && r.tab?.url === P('/click')), 10000, 200);
    check('j cdp 4: a page in a context the client creates itself DOES get a tab row within 10 s', !!ownSeen, JSON.stringify(jrows(logC).filter(r => r.type === 'tab').map(r => r.tab.url)).slice(0, 300));
    const nb = jrows(logC).filter(r => r.type === 'blocked').length, pc = await own.newPage(); await pc.goto(P('/login?own=1'));
    const ownBlk = await waitFor(() => jrows(logC).filter(r => r.type === 'blocked').length > nb, 10000, 200);
    check('j cdp 4b: --block applies in a client-created context: a new blocked row, and no tab row with the blocked URL', !!ownBlk && !jrows(logC).some(r => r.type === 'tab' && /\/login/.test(r.tab?.url || '')), JSON.stringify(jrows(logC).filter(r => r.type === 'blocked')).slice(0, 300));
    await cb.close(); cb = null;
    const sizeC = () => { try { return fs.statSync(logC).size; } catch { return 0; } }, s0 = sizeC();
    hC2 = cli(['open', '--no-open', '--cdp-port', String(cdpPort), P('/static')], { env: { ...HUB_ENV(dirC), E2EBOT_LABEL: 'cdp-second' } });
    const x2 = await hC2.exited; await sleep(500);
    check('j cdp 6: a second open on the same port exits 1 with "the port is in use" and leaves nothing running', x2.code === 1 && /--cdp-port \d+: the port is in use/.test(hC2.out) && descendants(hC2.proc.pid).length === 0 && !alive(hC2.proc.pid), JSON.stringify(x2) + hC2.out.slice(-200));
    await sleep(500);
    check('j cdp: the first run keeps streaming after the client disconnects and after the refused second run', !hC.exit && !!(await fetch(`http://127.0.0.1:${cdpPort}/json/version`).then(r => r.ok, () => false)) && sizeC() >= s0, 'size ' + s0 + ' -> ' + sizeC());
    const xC = await stop(hC); await hubStop(dirC); hC.leftover = hC.leftover.filter(alive);
    check('j cdp: SIGINT exits 130, the port closes, nothing is left', xC?.code === 130 && !hC.forced && !await portOpen(cdpPort) && hC.leftover.length === 0, JSON.stringify(xC) + ' ' + hC.leftover);
    check('j cdp: the temp profile dir is gone after SIGINT', !!udd && !fs.existsSync(udd), String(udd));
  } catch (e) { check('j cdp: the case runs to the end', false, String(e).slice(0, 300)); } finally { try { await cb?.close(); } catch {} await survivors('cdp', dirC, [hC, hC2].filter(Boolean), [cdpPort]); for (const r of [hC, hC2]) if (r) await stop(r).catch(() => {}); await reap(dirC); }
  // signal echo: npm exec forwards a group signal right after the direct one; that is not a forced exit, and the temp profile dir goes
  const dirS = fs.mkdtempSync(path.join(SCRATCH, 'hub-')), portS = await freePort(), hS = cli(['open', '--no-open', '--cdp-port', String(portS), P('/static')], { env: HUB_ENV(dirS) });
  try {
    await waitFor(() => /streaming 1 tab/.test(hS.out), 60000, 100);
    const uddS = userDataDir(portS), kids = descendants(hS.proc.pid);
    // the second signal goes once the first one printed "stopped" (two back-to-back kills can merge into one)
    hS.proc.kill('SIGINT'); while (!/^\[e2ebot\] stopped$/m.test(hS.out) && !hS.exit) await new Promise(r => setImmediate(r)); hS.proc.kill('SIGINT');
    const xS = await Promise.race([hS.closed, sleep(20000).then(() => null)]); await sleep(500); await hubStop(dirS);
    const left = kids.filter(alive);
    check('j cdp 7: a second SIGINT right after "stopped" exits 130 with "stopped", no "forced exit", port closed, temp dir gone, nothing left', xS?.code === 130 && /^\[e2ebot\] stopped$/m.test(hS.out) && !/forced exit/.test(hS.out) && !await portOpen(portS) && !!uddS && !fs.existsSync(uddS) && left.length === 0, JSON.stringify(xS) + ' ' + uddS + ' ' + left + hS.out.slice(-200));
  } catch (e) { check('j cdp 7: the case runs to the end', false, String(e).slice(0, 300)); } finally { await survivors('cdp echo', dirS, [hS], [portS]); await stop(hS).catch(() => {}); await reap(dirS); }
  // --profile with --cdp-port: Chromium uses that dir and the run does not remove it
  const dirP = fs.mkdtempSync(path.join(SCRATCH, 'hub-')), profP = path.join(dirP, 'myprofile'), cdpP = await freePort();
  const hP = cli(['open', '--no-open', '--cdp-port', String(cdpP), '--profile', profP, P('/static')], { env: HUB_ENV(dirP) });
  try {
    await waitFor(() => /streaming 1 tab/.test(hP.out), 60000, 100);
    const uddP = userDataDir(cdpP), rp = d => { try { return fs.realpathSync(d); } catch { return d; } };
    check('j cdp 2: with --profile the Chromium --user-data-dir is that dir', !!uddP && rp(uddP) === rp(profP), `${uddP} vs ${profP}`);
    const xP = await stop(hP); await hubStop(dirP); hP.leftover = hP.leftover.filter(alive);
    check('j cdp 2: SIGINT exits 130 and the --profile dir is NOT removed', xP?.code === 130 && fs.existsSync(profP) && hP.leftover.length === 0 && !await portOpen(cdpP), JSON.stringify(xP) + ' ' + fs.existsSync(profP));
  } catch (e) { check('j cdp 2: the case runs to the end', false, String(e).slice(0, 300)); } finally { await survivors('cdp profile', dirP, [hP], [cdpP]); await stop(hP).catch(() => {}); await reap(dirP); }
  // 8 tabs: every tab keeps a frame floor and a bounded gap
  const dir6 = fs.mkdtempSync(path.join(SCRATCH, 'hub-')), h6 = cli(['open', ...Array(8).fill(P('/slow'))], { env: HUB_ENV(dir6) });
  let u6, d6;
  try {
    await waitFor(() => /connected to the e2ebot hub/.test(h6.out), 60000, 100); u6 = await uiClient(dir6);
    await waitFor(() => Object.keys(u6.frames).length >= 8, 30000, 200); const t0 = Date.now(); await sleep(10000); const t1 = Date.now();
    const rows = Object.entries(u6.frames).map(([id, f]) => { const ts = f.ts.filter(t => t >= t0 && t <= t1); return { id, n: ts.length, head: ts.length ? ts[0] - t0 : 99999, tail: ts.length ? t1 - ts.at(-1) : 99999, gap: ts.length > 1 ? Math.max(...ts.slice(1).map((t, i) => t - ts[i])) : 99999 }; }); // both edges of the window are measured
    check('j hub 8 tabs: all 8 tabs stream', rows.length === 8, JSON.stringify(rows));
    d6 = await openHubDash(dir6); d6.step = '8 tiles'; await d6.waitState('live');
    const warm = await waitFor(() => d6.page.evaluate(() => { const c = [...document.querySelectorAll('.tile canvas')]; return c.length === 8 && c.every(k => (k.__d || []).length >= 1); }), 30000, 200);
    const w0 = await d6.page.evaluate(() => performance.now()); await sleep(10000); const w1 = await d6.page.evaluate(() => performance.now());
    const prow = await d6.page.evaluate(([a, b]) => [...document.querySelectorAll('.tile canvas')].map(k => { const ts = (k.__d || []).filter(t => t >= a && t <= b), g = [a, ...ts, b].map((t, i, r) => i ? t - r[i - 1] : 0); return { n: ts.length, rate: +(ts.length / ((b - a) / 1000)).toFixed(1), gap: Math.round(Math.max(...g)) }; }), [w0, w1]);
    check('j hub 8 tabs: the page paints each of 8 tiles >= 20 times in 10 s with a max gap <= 2 s (edges included); rate per tile reported', !!warm && prow.length === 8 && prow.every(r => r.n >= 20 && r.gap <= 2000) && !d6.issues.length, JSON.stringify(prow) + JSON.stringify(d6.issues).slice(0, 300));
    console.log('[e2e] 8-tile rates (draws/s): ' + prow.map(r => r.rate).join(' '));
    await d6.ctx.close();
    check('j hub 8 tabs: each tab has >= 2 frames/s (20 in 10 s), a max gap <= 2 s, and frames within 2 s of both window edges', rows.every(r => r.n >= 20 && r.gap <= 2000 && r.head <= 2000 && r.tail <= 2000), JSON.stringify(rows));
    u6.ws.terminate(); const x6 = await stop(h6);
    check('j hub case 6: SIGINT exits 130 without a forced kill; hub stops, no survivor', x6?.code === 130 && !h6.forced && await hubStop(dir6) && hubPids(dir6).length === 0, JSON.stringify(x6));
  } finally { u6?.ws?.terminate(); await d6?.ctx.close().catch(() => {}); await survivors('case 6', dir6, [h6]); await stop(h6).catch(() => {}); await reap(dir6); }
  // Playwright Test fixture: two workers stream two runs to one hub
  const dir7 = fs.mkdtempSync(path.join(SCRATCH, 'hub-')), pwDir = fs.mkdtempSync(path.join(REPO, 'test/.tmp-e2e-')); let pw7, u7;
  try {
    fs.writeFileSync(path.join(pwDir, 'playwright.config.mjs'), `export default { testDir: '.', reporter: 'line', use: { e2ebot: { open: false } } };`);
    for (const i of [1, 2]) fs.writeFileSync(path.join(pwDir, `t${i}.spec.mjs`), `import { test, expect } from 'e2ebot/test';\ntest('t${i}', async ({ page }) => { await page.goto(${JSON.stringify(P('/slow'))}); await page.waitForTimeout(9000); expect(1).toBe(1); });\n`);
    const pwBin = path.join(REPO, 'node_modules/@playwright/test/cli.js');
    pw7 = spawn('node', [pwBin, 'test', '-c', pwDir, '--workers=2', '--fully-parallel'], { cwd: pwDir, env: { PATH: process.env.PATH, HOME: process.env.HOME, ...HUB_ENV(dir7), E2EBOT_OPEN: '0' }, stdio: 'ignore' });
    const pwDone = new Promise(r => pw7.on('exit', (c, sg) => r({ code: c, sig: sg })));
    const up = await waitFor(() => hubInfo(dir7), 60000, 200); u7 = up && await uiClient(dir7);
    const ids7 = () => new Set(u7.msgs.flatMap(m => m.t === 'runs' ? m.list.map(r => r.run) : m.t === 'run-added' ? [m.run] : []));
    const two = u7 && await waitFor(() => ids7().size >= 2, 40000, 200);
    check('j hub fixture: two workers appear as two runs of one hub', !!two, JSON.stringify([...(u7 ? ids7() : [])]));
    check('j hub fixture: frames arrive from both workers (each run id at least 1 frame)', !!await waitFor(() => [...ids7()].length >= 2 && [...ids7()].every(r => (u7.byRun[r] ?? 0) >= 1), 30000, 100), JSON.stringify({ ids: [...(u7 ? ids7() : [])], byRun: u7?.byRun }));
    const x7 = await Promise.race([pwDone, sleep(90000).then(() => null)]);
    check('j hub fixture: the Playwright run passes without a forced kill', x7?.code === 0, JSON.stringify(x7));
    check('j hub fixture: each run ended with bye end (the viewer heard run-removed why end for every run)', !!u7 && !!await waitFor(() => [...ids7()].length >= 2 && [...ids7()].every(r => u7.msgs.some(m => m.t === 'run-removed' && m.run === r && m.why === 'end')), 15000, 200), JSON.stringify(u7?.msgs.filter(m => m.t === 'run-removed')));
    check('j hub fixture: hub stops and no survivor of its state dir', await hubStop(dir7) && hubPids(dir7).length === 0 && !(up && await portOpen(up.port)), 'pids ' + hubPids(dir7));
  } finally { u7?.ws?.terminate(); try { pw7?.kill('SIGKILL'); } catch {} fs.rmSync(pwDir, { recursive: true, force: true }); await survivors('fixture', dir7, []); await reap(dir7); }
  // demo --no-ui: log only, no human check wait, exits by itself
  const dir4 = fs.mkdtempSync(path.join(SCRATCH, 'hub-'));
  let dm;
  try {
    dm = cli(['demo', '--no-ui'], { env: HUB_ENV(dir4) }); const xd = await Promise.race([dm.exited, sleep(150000).then(() => null)]);
    check('j hub: demo --no-ui finishes by itself with exit 0', xd?.code === 0 && /human check skipped/.test(dm.out), JSON.stringify(xd) + dm.out.slice(-300));
    check('j hub: demo --no-ui starts no hub', hubPids(dir4).length === 0 && !hubInfo(dir4), 'pids ' + hubPids(dir4));
    if (!xd) await stop(dm).catch(() => {});
  } finally { await survivors('demo', dir4, dm ? [dm] : []); if (dm) await stop(dm).catch(() => {}); await reap(dir4); }
  for (const d of [dir, dir2, dir3, dir4, dir5, dir6, dir7]) for (const pid of hubPids(d)) { try { process.kill(pid, 'SIGKILL'); } catch {} }
  check('j hub: no __hub-serve process of this section is left', [dir, dir2, dir3, dir4, dir5, dir6, dir7].every(d => hubPids(d).length === 0), '');
}

async function scenarioAutoOpen() {
  section('k', 'auto-open: a run opens the e2ebot window once (headless window hub), and not when one is open');
  if (!fs.existsSync(path.join(REPO, 'test/hub-window.mjs'))) return na('this checkout has no window launcher (before 0.8.1)');
  const dir = fs.mkdtempSync(path.join(SCRATCH, 'hub-')), wf = path.join(dir, 'win.txt');
  let th, h1, h2, th2, h3, h4, dir2 = fs.mkdtempSync(path.join(SCRATCH, 'hub-'));
  const wf2 = path.join(dir2, 'win.txt');
  const launches = () => { try { return fs.readFileSync(wf, 'utf8').split('\n').filter(l => l === 'launch').length; } catch { return 0; } };
  const text = () => { try { return fs.readFileSync(wf + '.text', 'utf8'); } catch { return ''; } };
  try {
    th = spawn(process.execPath, [path.join(REPO, 'test/hub-window.mjs'), dir, wf], { env: { PATH: process.env.PATH, HOME: process.env.HOME }, stdio: 'ignore' });
    await waitFor(() => hubInfo(dir), 20000, 100);
    h1 = cli(['open', P('/static')], { env: { ...HUB_ENV(dir), E2EBOT_OPEN: '1', E2EBOT_LABEL: 'autoopen-one' } });
    check('k auto-open: the first run prints that it opened the window', !!await waitFor(() => /\[e2ebot\] opened the e2ebot window/.test(h1.out), 60000, 100), h1.out.slice(-300));
    check('k auto-open: the window shows the run card', !!await waitFor(() => text().includes('autoopen-one'), 30000, 200), text().slice(0, 300));
    check('k auto-open: open prints loaded <url>, then the window line, then the tab count', h1.out.includes(`loaded ${P('/static')}`) && /streaming 1 tab; press Ctrl-C to stop/.test(h1.out) && h1.out.indexOf('opened the e2ebot window') < h1.out.indexOf('streaming 1 tab'), h1.out.slice(-300));
    h2 = cli(['open', P('/static')], { env: { ...HUB_ENV(dir), E2EBOT_OPEN: '1', E2EBOT_LABEL: 'autoopen-two' } });
    check('k auto-open: a second run prints that the window is already open', !!await waitFor(() => /the e2ebot window is already open: the run shows there/.test(h2.out), 60000, 100), h2.out.slice(-300));
    check('k auto-open: no second window was launched; the window shows both runs', launches() === 1 && !!await waitFor(() => text().includes('autoopen-two'), 30000, 200), `launches ${launches()} ` + text().slice(0, 300));
    const x2 = await stop(h2), x1 = await stop(h1);
    check('k auto-open: both runs stop with SIGINT, print "stopped" once and leave nothing', x1?.code === 130 && x2?.code === 130 && [h1, h2].every(h => h.out.split('stopped').length === 2 && !h.forced && !h.leftover.length), JSON.stringify([x1, x2]) + h1.out.slice(-100));
    check('k auto-open: the hub (with its window) stops through /ctl and leaves nothing', await hubStop(dir), 'pids ' + hubPids(dir));
    // Enter shows the window: `open` under a pseudo-terminal (stdin is a TTY), a fresh headless window hub.
    const launches2 = () => { try { return fs.readFileSync(wf2, 'utf8').split('\n').filter(l => l === 'launch').length; } catch { return 0; } };
    const text2 = () => { try { return fs.readFileSync(wf2 + '.text', 'utf8'); } catch { return ''; } };
    th2 = spawn(process.execPath, [path.join(REPO, 'test/hub-window.mjs'), dir2, wf2], { env: { PATH: process.env.PATH, HOME: process.env.HOME }, stdio: 'ignore' });
    await waitFor(() => hubInfo(dir2), 20000, 100);
    // python's pty gives the CLI a pseudo-terminal (macOS `script` needs a real terminal on its own stdin); it relays our stdin to the pty.
    const PY = `import os, pty, select, sys
pid, fd = pty.fork()
if pid == 0: os.execv(sys.argv[1], sys.argv[1:])
while True:
    r = select.select([fd, 0], [], [])[0]
    if 0 in r:
        d = os.read(0, 1024)
        if not d: break
        os.write(fd, d)
    if fd in r:
        try: d = os.read(fd, 4096)
        except OSError: break
        if not d: break
        os.write(1, d)
sys.exit(os.waitpid(pid, 0)[1] >> 8)`;
    const ptyRun = (label, open = false) => {
      const proc = spawn('python3', ['-I', '-c', PY, process.execPath, path.join(REPO, BIN), 'open', ...open ? [] : ['--no-open'], P('/static')], {
        env: { PATH: process.env.PATH, HOME: process.env.HOME, E2EBOT_OPEN: open ? '1' : '0', ...HUB_ENV(dir2), E2EBOT_LABEL: label }, stdio: ['pipe', 'pipe', 'pipe'],
      });
      started.add(proc);
      const h = { proc, out: '', exit: null }; handles.push(h);
      h.exited = new Promise(r => proc.on('exit', (code, sig) => { h.exit = { code, sig }; r(h.exit); }));
      const got = d => { h.out += String(d).replace(/\r/g, ''); }; proc.stdout.on('data', got); proc.stderr.on('data', got);
      return h;
    };
    h3 = ptyRun('enter-one'); const proc = h3.proc;
    check('k enter: the streaming line says how to show the window', !!await waitFor(() => /press Enter to show the e2ebot window, Ctrl-C to stop/.test(h3.out), 60000, 100), h3.out.slice(-300));
    await sleep(2000);
    check('k enter: no window was launched before Enter', launches2() === 0 && !h3.out.includes('the e2ebot window is open'), `launches ${launches2()} ` + h3.out.slice(-200));
    proc.stdin.write('\n');
    check('k enter: Enter prints that the window is open', !!await waitFor(() => h3.out.includes('the e2ebot window is open'), 30000, 100), h3.out.slice(-300));
    check('k enter: one window was launched and it shows the run', !!await waitFor(() => launches2() === 1 && text2().includes('enter-one'), 30000, 200), `launches ${launches2()} ` + text2().slice(0, 300));
    h4 = ptyRun('enter-two', true);
    check('k raise: a second run started in a terminal brings the open window to the front', !!await waitFor(() => h4.out.includes('showed the e2ebot window'), 30000, 100), h4.out.slice(-300));
    check('k raise: no second window was launched; the window shows both runs', !!await waitFor(() => launches2() === 1 && text2().includes('enter-two'), 30000, 200), `launches ${launches2()} ` + text2().slice(0, 300));
    const kids4 = descendants(h4.proc.pid);
    h4.proc.stdin.write('\x03');
    const x4 = await Promise.race([h4.exited, sleep(15000).then(() => null)]);
    await sleep(500);
    h4.leftover = kids4.filter(alive);
    check('k raise: Ctrl-C stops the second run (exit 130) and leaves nothing', x4?.code === 130 && !h4.leftover.length, JSON.stringify(x4) + ' ' + h4.leftover + ' ' + h4.out.slice(-200));
    const kids3 = descendants(proc.pid);
    proc.stdin.write('\x03');
    const x3 = await Promise.race([h3.exited, sleep(15000).then(() => null)]);
    await sleep(500);
    h3.leftover = kids3.filter(alive);
    check('k enter: Ctrl-C on the pty stops the run (exit 130, "stopped") and leaves nothing', x3?.code === 130 && h3.out.includes('stopped') && !h3.leftover.length, JSON.stringify(x3) + ' ' + h3.leftover + ' ' + h3.out.slice(-200));
    check('k enter: the hub (with its window) stops through /ctl and leaves nothing', await hubStop(dir2), 'pids ' + hubPids(dir2));
  } finally { await survivors('k', dir, [h1, h2, h3, h4].filter(Boolean)); for (const r of [h1, h2]) if (r) await stop(r).catch(() => {}); for (const h of [h3, h4]) if (h && !h.exit) { for (const pid of descendants(h.proc.pid)) { try { process.kill(pid, 'SIGKILL'); } catch {} } try { h.proc.kill('SIGKILL'); } catch {} } try { th?.kill('SIGKILL'); th2?.kill('SIGKILL'); } catch {} await reap(dir); await reap(dir2); }
}

// ---- l. one color per test ----
async function scenarioColors() {
  section('l', 'run colors: the workers of one playwright test run share a color, a concurrent open has another, rows of a group sit together');
  const dir = fs.mkdtempSync(path.join(SCRATCH, 'pw-')), done = path.join(dir, 'done');
  fs.writeFileSync(path.join(dir, 'a.spec.mjs'), `import { test } from ${JSON.stringify(pathToFileURL(path.join(REPO, 'src/test.mjs')).href)};
import fs from 'node:fs';
for (const n of ['one', 'two']) test('colors ' + n, async ({ page }) => { await page.goto(${JSON.stringify(P('/static'))}); for (let i = 0; i < 400 && !fs.existsSync(${JSON.stringify(done)}); i++) await page.waitForTimeout(100); });
`);
  fs.writeFileSync(path.join(dir, 'playwright.config.mjs'), `export default { testDir: '.', testMatch: '*.spec.mjs', workers: 2, fullyParallel: true, reporter: 'line', timeout: 90000 };\n`);
  const env = { PATH: process.env.PATH, HOME: process.env.HOME, E2EBOT_OPEN: '0', E2EBOT_UI: '1', E2EBOT_STATE_DIR: STATE_DIR, E2EBOT_HUB_PORT: '0', E2EBOT_LABEL: 'pwcolors' };
  const pw = spawn(path.join(REPO, 'node_modules/.bin/playwright'), ['test', '--config', path.join(dir, 'playwright.config.mjs')], { cwd: dir, env, stdio: ['ignore', 'pipe', 'pipe'] });
  started.add(pw); let pwOut = ''; pw.stdout.on('data', d => { pwOut += d; }); pw.stderr.on('data', d => { pwOut += d; });
  const pwExit = new Promise(r => pw.on('exit', (code, sig) => r({ code, sig })));
  let h, d;
  try {
    h = cli(['open', P('/static')], { env: { E2EBOT_LABEL: 'clicolor' } }); await h.port;
    d = await dash('colors');
    const rows = () => d.page.evaluate(() => [...document.querySelectorAll('section.run .row')].map(r => ({ l: r.querySelector('.wl').textContent, c: r.dataset.c ?? null, dot: !!r.querySelector('.gdot') })));
    const got = await waitFor(async () => { const r = await rows(); return r.length === 3 && r; }, 60000, 200) || await rows();
    const w = got.filter(r => r.l.startsWith('pwcolors')), c = got.find(r => r.l.startsWith('clicolor'));
    check('l colors: 3 rows, 2 from the playwright run and 1 from open', w.length === 2 && !!c, JSON.stringify(got));
    check('l colors: the 2 workers share one color, the open run has another, all valid and with a dot', w.length === 2 && !!c && w[0].c !== null && w[0].c === w[1].c && c.c !== null && c.c !== w[0].c && got.every(r => r.dot && +r.c >= 0 && +r.c < 12), JSON.stringify(got));
    const idx = got.map(r => r.l.startsWith('pwcolors')); const first = idx.indexOf(true), last = idx.lastIndexOf(true);
    check('l colors: the 2 workers sit side by side', last - first === 1, JSON.stringify(got.map(r => r.l)));
  } finally {
    fs.writeFileSync(done, '1');
    const x = await Promise.race([pwExit, sleep(60000).then(() => null)]);
    if (!x) pw.kill('SIGKILL');
    check('l colors: the playwright run ends well', x?.code === 0, JSON.stringify(x) + ' ' + pwOut.slice(-300));
    if (h) await stop(h);
    if (d) check('l colors: the UI console stayed clean', d.issues.length === 0, d.issues.join(' | '));
    await d?.ctx.close().catch(() => {});
  }
}

// ---- main ----
console.log(`e2ebot end-to-end: ${REPO} (HEAD ${execFileSync('git', ['-C', REPO, 'rev-parse', '--short', 'HEAD']).toString().trim()})`);
const all = [];
try {
  dashBrowser = await chromium.launch({ headless: true });
  for (const sc of [scenarioDemo, scenarioOpen, scenarioRun, scenarioTiles, scenarioInteractive, scenarioWindows, scenarioScroll, scenarioOptOut, scenarioHub, scenarioAutoOpen, scenarioColors].filter(sc => !process.env.E2E_ONLY || process.env.E2E_ONLY.split(',').includes(sc.name))) { // E2E_ONLY=scenarioWindows runs only that scenario
    cur = null;
    try { all.push(...((await sc()) || [])); } catch (e) { if (cur) cur.status = 'crashed'; else { section('?', sc.name); cur.status = 'crashed'; } check(sc.name + ' crashed', false, e.stack.split('\n').slice(0, 3).join(' ')); }
    for (const h of handles) if (h.exit === null) await stop(h); // a crashed scenario must not leave its run in the hub for the next one
  }
  cur = null; // the hub the scenarios a-h shared: it stops through /ctl and leaves no __hub-serve of this state dir
  check('the shared hub stops through /ctl and no __hub-serve of its state dir is left', await hubStop(STATE_DIR) && hubPids(STATE_DIR).length === 0, 'pids ' + hubPids(STATE_DIR));
} finally {
  for (const p of started) if (p.exitCode === null && p.signalCode === null) p.kill('SIGKILL');
  await reap(STATE_DIR);
  await dashBrowser?.close().catch(() => {}); for (const s of servers) { s.closeAllConnections?.(); s.close(); }
}
// Any dashboard console error/warning, pageerror, failed request or HTTP >= 400 fails the run, except these (expected noise):
const ALLOWED = [
  // none: the dashboard connects to a live server that is up while it is watched, and issues after the CLI stops are not recorded.
];
cur = null; // the summary checks below belong to no section
const bad = all.filter(i => !ALLOWED.some(re => re.test(i)));
console.log(`\nDashboard console/network issues total: ${all.length} (${bad.length} unexpected)`); for (const i of all) console.log('  ' + i);
check('no unexpected dashboard console errors, page errors or failed requests', bad.length === 0, bad.slice(0, 3).join(' | '));
check('no printed harness line holds an unredacted #t= ticket, and no CLI output holds one', tickets.size > 0 && !printed.some(l => /#t=(?!<redacted>)/.test(l)) && !holdsTicket(printed.join('\n')) && handles.every(h => !/#t=/.test(h.out) && !holdsTicket(h.out)), `${tickets.size} tickets issued`);
cur = null;
for (const x of sections) {
  if (x.status === 'n/a' && !ALLOW_NA) check(`section ${x.letter} (${x.title}) is n/a`, false, x.reason + ' (use --allow-na for old checkouts)');
  else if (x.status === 'ran' && x.pass + x.fail === 0) check(`section ${x.letter} (${x.title}) ran no check`, false);
}
console.log('\nSection  Status   PASS  FAIL  Title');
for (const x of sections) console.log(`${x.letter.padEnd(8)} ${x.status.padEnd(8)} ${String(x.pass).padStart(4)}  ${String(x.fail).padStart(4)}  ${x.title}`);
const nRan = sections.filter(x => x.status === 'ran').length, nChecks = sections.reduce((a, x) => a + x.pass + x.fail, 0);
console.log(failures ? `\n${failures} FAIL (${nRan}/${sections.length} sections ran)` : `\nall PASS (${nChecks} section checks, ${nRan}/${sections.length} sections)`); process.exit(failures ? 1 : 0);
