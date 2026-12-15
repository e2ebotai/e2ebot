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
// The control link is single use but still a secret: every printed line has it redacted, and the run ends with a guard.
// A slice of CLI output can start or end inside the token (no marker): every token the harness sees is remembered, and any
// prefix or suffix of it (10+ chars) is redacted too. Out of scope: Playwright's DEBUG=pw:api logging prints page.goto URLs.
// `claims`: the secret part only (after the last '.'); the runId before it is public (it is shown on the local runs page).
const printed = [], secrets = new Set(), claims = new Set(); const rawLog = console.log.bind(console);
const addSecrets = out => { for (const m of out.matchAll(/#control=(\S+)/g)) { secrets.add(m[1]); const dot = m[1].lastIndexOf('.'); if (dot >= 0) claims.add(m[1].slice(dot + 1)); for (const p of m[1].split('.')) if (p.length >= 20) secrets.add(p); } };
const redact = s => {
  s = s.replace(/#control=\S+/g, '#control=<redacted>');
  for (const t of secrets) for (let k = t.length; k >= 10; k--) for (const part of [t.slice(0, k), t.slice(-k)]) if (s.includes(part)) s = s.split(part).join('<redacted>');
  return s;
};
const leaks = line => [...claims].some(t => { for (let i = 0; i + 12 <= t.length; i++) if (line.includes(t.slice(i, i + 12))) return true; return false; }); // any 12-char window
const leakDiag = () => { const ss = [...claims]; printed.forEach((l, pi) => ss.forEach((t, si) => { const offs = []; for (let i = 0; i + 12 <= t.length; i++) if (l.includes(t.slice(i, i + 12))) offs.push(i); if (offs.length) rawLog(`LEAKDIAG line ${pi} secret #${si} (len ${t.length}) window offsets ${offs.join(',')}`); })); }; // indexes only, never text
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
const SITE = path.join(REPO, 'site'); // Pages files (_headers)
const UI = fs.existsSync(path.join(REPO, 'src/ui')) ? path.join(REPO, 'src/ui') : SITE; // dashboard assets (master: site/)
const types = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css' };
const csp = fs.readFileSync(path.join(SITE, '_headers'), 'utf8').match(/Content-Security-Policy: (.*)/)[1];
const sitePort = await listen(http.createServer((q, r) => {
  const p = q.url.split('?')[0]; const f = path.join(UI, p === '/' ? 'index.html' : /^\/[a-z]+$/.test(p) ? p.slice(1) + '.html' : path.basename(p)); // /local -> local.html, as on Pages
  if (!fs.existsSync(f)) return r.writeHead(404).end();
  r.writeHead(200, { 'content-type': types[path.extname(f)] || 'application/octet-stream', 'content-security-policy': csp }).end(fs.readFileSync(f));
}));
const NO_INDEX = await listen(http.createServer((q, r) => r.writeHead(404).end()));
const html = (title, body, script = '') => `<!doctype html><meta charset=utf-8><title>${title}</title><body>${body}${script}`;
const PAGES = {
  '/home': html('Home', '<h1>Home</h1><div id=clock></div><button id=b>press</button>',
    `<script>setInterval(()=>clock.textContent=new Date().toISOString(),150);b.onclick=()=>console.log('clicked-b');
if(location.search.includes('auto'))setInterval(()=>b.click(),1000)</script>`),
  '/login': html('Login', '<h1>Login</h1><input type=text placeholder=user><input type=password>', `<script>console.log('secret-login-log')</script>`),
  '/opener': html('Opener', '<a id=l href=/pop target=_blank onclick="window.open(\'/pop\',\'_blank\');return false" style="position:fixed;left:0;top:0;width:50vw;height:20vh;font-size:40px;background:#ddf">open popup</a>'),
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
// Sections a-i test the per-run /live server and the runs index, which hub mode replaced as the default: they run with
// E2EBOT_LEGACY_LIVE=1 (the one switch back to that code). Section j (`hub: true`) runs without it.
function cli(args, { env = {}, label, hub = false } = {}) {
  const proc = spawn('node', [path.join(REPO, BIN), ...args], {
    env: { PATH: process.env.PATH, HOME: process.env.HOME, ...bothEnv({ E2EBOT_ORIGINS: SITE_ORIGIN, E2EBOT_OPEN: '0', E2EBOT_STATE_DIR: STATE_DIR, E2EBOT_INDEX_PORT: '0', ...(hub ? {} : { E2EBOT_LEGACY_LIVE: '1' }), ...env }) }, stdio: ['ignore', 'pipe', 'pipe'],
  });
  started.add(proc);
  const h = { proc, out: '', label, exit: null };
  h.exited = new Promise(r => proc.on('exit', (code, sig) => { h.exit = { code, sig }; r(h.exit); }));
  h.closed = new Promise(r => proc.on('close', (code, sig) => r(h.exit || { code, sig }))); // 'close': stdout and stderr are fully drained
  const got = d => { h.out += d; addSecrets(h.out); for (const m of h.out.matchAll(/runs index started (?:on port \d+ )?\(pid (\d+)\)/g)) indexPids.add(+m[1]); }; proc.stdout.on('data', got); proc.stderr.on('data', got); // got also records the detached index pid as it prints (only pids our own CLI printed)
  h.port = waitFor(() => { const m = h.out.match(/live view on ws:\/\/127\.0\.0.1:(\d+)\/live/); return m && +m[1]; }, 60000, 100);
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
let dashBrowser; const stopped = new Set(), marked = new Set(); const indexPids = new Set(); // pids of runs index servers the harness started (detached: not children of the CLI)
// Chrome's refusal line for exactly this URL (checked on the raw console text, never the prefixed note).
const isRefusal = (text, url) => text.startsWith(`WebSocket connection to '${url}' failed`) && text.includes('ERR_CONNECTION_REFUSED');
// Single-run pages peek at a runs index for their banner: ?index= points them at NO_INDEX (a port held by a 404 server)
// unless a scenario gives its own, so they never reach a real index on 3223. Failed peeks at NO_INDEX are expected.
async function openDash(livePort, step, h, { hash = '', viewport, deviceScaleFactor, pathname = '/', index = NO_INDEX } = {}) {
  const ctx = await dashBrowser.newContext({ ...(viewport && { viewport }), ...(deviceScaleFactor && { deviceScaleFactor }) }); const issues = [];
  const cur = { step }, sent = []; // cur.step: the step tag of the warnings (change it with d.step); sent: what the dashboard sent
  // Count the frames each card draws (data-n on its canvas).
  await ctx.addInitScript(() => { const d = CanvasRenderingContext2D.prototype.drawImage;
    CanvasRenderingContext2D.prototype.drawImage = function (...a) { this.canvas.dataset.n = (+this.canvas.dataset.n || 0) + 1; return d.apply(this, a); }; });
  const page = await ctx.newPage();
  const wsUrl = `ws://127.0.0.1:${livePort}/live`; // after the script-done marker only a refused connect to exactly this URL is expected
  const note = (s, mutable = false) => {
    if (stopped.has(ctx) || h.exit) return; // after the CLI stops, errors are expected
    if (mutable && marked.has(ctx)) return;
    issues.push(`[${cur.step}] ${s}`);
  };
  const noPeek = `WebSocket connection to 'ws://127.0.0.1:${NO_INDEX}/runs?peek=1' failed`;
  page.on('console', m => { if (['error', 'warning'].includes(m.type()) && !m.text().startsWith(noPeek)) note(`console.${m.type()}: ${m.text()}`, isRefusal(m.text(), wsUrl)); });
  page.on('pageerror', e => note('pageerror: ' + e.message));
  page.on('requestfailed', r => note(`requestfailed: ${r.url()} ${r.failure()?.errorText}`));
  page.on('response', r => { if (r.status() >= 400) note(`http ${r.status()}: ${r.url()}`); });
  page.on('websocket', ws => ws.on('framesent', e => { try { sent.push(JSON.parse(e.payload)); } catch {} }));
  await page.goto(`${SITE_ORIGIN}${pathname}?port=${livePort}${pathname === '/' ? '&index=' + index : ''}${hash}`);
  const ok = await waitFor(() => page.evaluate(() => document.body.dataset.state === 'live'), 15000);
  return { ctx, page, issues, connected: ok, sent, step: s => { cur.step = s; } };
}
// One entry per tab. The dashboard shows one .row per window with a .tile per tab (its title line and canvas) and one .log per tab (only the
// active tab's is shown), and one h2 (the active tab's). Each tile is activated in turn so the h2 can be read, then the original active tile is restored.
// Both DOMs: the new one (.row > .tile) and master's (.card > .strip button.tab, canvas.active), so the harness gives a baseline there.
const snap = page => page.evaluate(() => {
  const out = [];
  document.querySelectorAll('.row, .card').forEach((r, wi) => {
    const old = r.classList.contains('card'), tiles = [...r.querySelectorAll(old ? '.strip button.tab' : '.tile')], cvs = [...r.querySelectorAll('canvas')], logs = [...r.querySelectorAll('.log')];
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
  const old = r.classList.contains('card'), tiles = [...r.querySelectorAll(old ? '.strip button.tab' : '.tile')], cvs = [...r.querySelectorAll('canvas')], logs = [...r.querySelectorAll('.log')];
  const i = tiles.findIndex(t => t.classList.contains('active'));
  return { tabs: tiles.length, canvases: cvs.length, logs: logs.length, h2s: r.querySelectorAll('h2').length,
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
  const h = cli(['demo', '--port', '0', '--no-open']); const port = await h.port;
  if (!check('a demo: live port printed', !!port, port || h.out.slice(-300))) { await stop(h); return; }
  const d = await openDash(port, 'demo', h);
  check('a demo: dashboard connected', d.connected);
  if (hasInteractive()) check('a demo: interactive by default (control link printed, no flags)', await waitFor(() => /interactive: control link \(single use\) http/.test(h.out), 5000, 100), h.out.slice(0, 300).replace(/#control=\S+/, '#control=…'));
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
  stopped.add(d.ctx);
  const ex = await stop(h);
  check('a demo: SIGINT exits 130 and no leftover process', ex?.code === 130 && !h.leftover.length, JSON.stringify(ex) + ' leftover=' + h.leftover);
  report('demo', d.issues); await d.ctx.close();
  return d.issues;
}

async function scenarioOpen() {
  section('b', 'open --block /login');
  const h = cli(['open', '--port', '0', '--no-open', '--block', '/login', P('/home?auto'), P('/login?token=abc123')]); const port = await h.port;
  if (!check('b open: live port printed', !!port, h.out.slice(-300))) { await stop(h); return []; }
  const d = await openDash(port, 'open', h);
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
  stopped.add(d.ctx);
  const ex = await stop(h);
  check('b open: SIGINT exits 130, no leftover process', ex?.code === 130 && !h.leftover.length, JSON.stringify(ex) + ' leftover=' + h.leftover);
  report('open', d.issues); await d.ctx.close();
  // A static page emits no screencast frames by itself: the fallback must keep it alive. Wait for its header to show /static and for its
  // `load` event, settle, then the counter must advance in two separate 3 s windows (fallback fires ~1/s), canvas <= 1600x1200.
  const h2 = cli(['open', '--port', '0', '--no-open', P('/static')]); let d2;
  try {
    const port2 = await h2.port;
    if (check('b static: live port printed', !!port2, h2.out.slice(-300))) {
      d2 = await openDash(port2, 'static', h2);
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
    if (d2) stopped.add(d2.ctx);
    const ex2 = await stop(h2);
    check('b static: SIGINT exits 130, no leftover process', ex2?.code === 130 && !h2.leftover.length, JSON.stringify(ex2) + ' leftover=' + h2.leftover);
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
  // The live server closes as soon as the script returns, but the CLI exits up to 2 s later (it waits for Chromium). A dashboard
  // reconnect refused in that window is expected (Chrome logs each one), so from the marker on only those refused connects to this run's socket are allowed, not from the exit.
  waitFor(() => h.out.includes('script-done-marker'), 30000, 100).then(m => { if (m) marked.add(d.ctx); });
  const ex = await Promise.race([h.exited.then(x => (stopped.add(d.ctx), x)), sleep(30000).then(() => null)]);
  check('c run: exits by itself with 0', ex?.code === 0, JSON.stringify(ex) + (ex ? '' : ' (still running)') + ' ' + h.out.slice(-200));
  if (!ex) await stop(h);
  check('c run: script args untouched', /script args \["x","--no-open"\]/.test(h.out), h.out.slice(-200));
  report('run', d.issues); await d.ctx.close(); return d.issues;
}

// Interactive: --interactive, the control link the runner prints (its dashboard origin swapped for the local one).
// Only a dashboard with tiles and a runner with --interactive have it (older checkouts: n/a).
const hasInteractive = () => fs.readFileSync(path.join(UI, 'dashboard.js'), 'utf8').includes("'tiles'") && fs.readFileSync(path.join(REPO, BIN), 'utf8').includes('--interactive');
const jsonl = f => fs.existsSync(f) ? fs.readFileSync(f, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l)) : [];
const inputs = (f, kind, tabId) => jsonl(f).filter(e => e.type === 'event' && e.ev.type === 'node:input' && e.ev.kind === kind && (!tabId || e.tabId === tabId));
async function scenarioInteractive() {
  section('d', 'interactive (take control, popup follow, typing, reload, give back)');
  if (!hasInteractive()) { na('d interactive: this checkout has no --interactive / tiles'); return []; }
  const logFile = path.join(RUN, 'interactive.jsonl');
  const h = cli(['open', '--interactive', '--port', '0', '--no-open', P('/opener')], { env: { E2EBOT_LOG: logFile } }); const port = await h.port;
  if (!check('d interactive: live port printed', !!port, h.out.slice(-300))) { await stop(h); return []; }
  const link = await waitFor(() => (h.out.match(/control link[^\n]*?(http:\/\/127\.0\.0\.1:\d+\/\?port=\d+(#control=\S+))/) || [])[2], 15000, 100);
  if (!check('d interactive: control link printed', !!link, h.out.slice(-300))) { await stop(h); return []; }
  const d = await openDash(port, 'interactive', h, { hash: link, viewport: { width: 1300, height: 900 } }); const page = d.page;
  check('d interactive: dashboard connected', d.connected);
  d.step('interactive');
  await waitFor(() => page.evaluate(() => !!document.querySelector('canvas.active:not(.noframe)')), 20000);
  const tabsOf = () => page.$$eval('.tile', ts => ts.map(t => t.textContent + (t.classList.contains('active') ? '*' : '')));
  const frac = async (fx, fy) => { const b = await page.evaluate(() => { const c = document.querySelector('canvas.active'), r = c.getBoundingClientRect(); return { l: r.left, t: r.top, w: r.width, h: r.height, W: c.width, H: c.height }; });
    const k = Math.min(b.w / b.W, b.h / b.H), dw = b.W * k; await page.mouse.click(b.l + (b.w - dw) / 2 + fx * dw, b.t + fy * b.H * k); };
  await page.click('.take'); await sleep(1500);
  const take0 = inputs(logFile, 'take');
  // the log's node:input event has no w/h: the size shows in the frames the runner then sends
  check('d interactive: take logged and the controlled canvas is wider than 900 px', take0.length === 1 && (await page.evaluate(() => document.querySelector('canvas.active').width)) > 900, JSON.stringify(take0.map(t => t.ev)));
  const first = take0[0]?.tabId;
  const take1 = d.sent.find(m => m.type === 'take');
  check('d interactive: the first take already carries the expanded size (>= 1000 px wide)', !!take1 && take1.w >= 1000, JSON.stringify(take1));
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
  const disabled = await page.evaluate(() => { const t = [...document.querySelectorAll('.tile.closed')]; t.forEach(b => b.click()); return t.map(b => b.getAttribute('aria-disabled') === 'true'); });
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

// Geometry helpers (run in the dashboard page).
const boxes = page => page.evaluate(() => [...document.querySelectorAll('.row')].map(r => { const b = e => { const x = e.getBoundingClientRect(); return { x: x.x, y: x.y, w: x.width, h: x.height }; };
  return { row: b(r), tiles: [...r.querySelectorAll('.tile')].map(b) }; }));
const near = (a, b, tol = 2) => Math.abs(a - b) <= tol;
const shot = (page, name) => page.screenshot({ path: path.join(SHOTS, name), scale: 'css' });

async function scenarioTiles() {
  section('e', 'one window, several tabs side by side (open, no --interactive)');
  if (!hasInteractive()) { na('e tiles: this checkout has no tiles'); return []; }
  const h = cli(['open', '--port', '0', '--no-open', P('/home?auto'), P('/slow'), P('/static')]); const port = await h.port;
  if (!check('e tiles: live port printed', !!port, h.out.slice(-300))) { await stop(h); return []; }
  const d = await openDash(port, 'tiles', h, { viewport: { width: 1440, height: 900 } }); const page = d.page;
  check('e tiles: dashboard connected', d.connected);
  const drawn = await waitFor(() => page.evaluate(() => { const t = [...document.querySelectorAll('.tile canvas')]; return t.length === 3 && t.every(c => c.width > 0 && +c.dataset.n > 0); }), 25000);
  check('e tiles: 3 tiles in one row, every canvas drawn (width > 0)', !!drawn, JSON.stringify(await page.$$eval('.tile canvas', cs => cs.map(c => c.width))));
  const bx = await boxes(page);
  const t = bx[0]?.tiles || [];
  check('e tiles: one row, tiles side by side with equal width and the same top', bx.length === 1 && t.length === 3 && t.every((x, i) => near(x.y, t[0].y, 1) && near(x.w, t[0].w) && x.w > 200 && (!i || x.x > t[i - 1].x + t[i - 1].w - 1)), JSON.stringify(t.map(x => [x.x, x.y, x.w, x.h].map(Math.round))));
  check('e tiles: the row fills the width of the page', bx[0] && bx[0].row.w >= 1440 * 0.9, JSON.stringify(bx[0]?.row));
  const act = () => page.$$eval('.tile', ts => ts.map(t => t.classList.contains('active') ? getComputedStyle(t).outlineWidth + ' ' + getComputedStyle(t).outlineStyle + ' ' + getComputedStyle(t).outlineColor : ''));
  const a0 = await act();
  check('e tiles: exactly one active tile, with a 2 px solid outline', a0.filter(Boolean).length === 1 && /^2px solid rgb\(/.test(a0.find(Boolean)) && !/0, 0, 0, 0/.test(a0.find(Boolean)), a0.join('|'));
  const i0 = a0.findIndex(Boolean), i1 = (i0 + 1) % 3, head0 = await page.textContent('.row h2');
  await page.click(`.tile:nth-child(${i1 + 1}) .thead`);
  const a1 = await act();
  check('e tiles: clicking another tile moves the active outline (and the row header)', a1.filter(Boolean).length === 1 && !!a1[i1] && (await page.textContent('.row h2')) !== head0, a1.map(Boolean).join(',') + ' ' + head0);
  await checkStructure('e tiles', page, 3, 1);
  await shot(page, '1-one-window-several-tabs.png');
  // Without --interactive the Take control button is visible but disabled, with the reason.
  const tb = await page.$eval('.take', b => { const r = b.getBoundingClientRect(); return { vis: !b.hidden && r.width > 0, dis: b.disabled, title: b.title, desc: b.getAttribute('aria-description'), text: b.textContent }; });
  check('e tiles: no --interactive: Take control shown, disabled, with tooltip and aria-description', tb.vis && tb.dis && tb.text === 'Take control' && tb.title === 'Start the run with --interactive to take control' && tb.desc === tb.title, JSON.stringify(tb));
  await page.click('.take', { force: true, timeout: 1500 }).catch(() => {}); await sleep(300);
  check('e tiles: the disabled button does nothing', await page.evaluate(() => !document.body.classList.contains('has-ctl')) && !d.sent.some(m => m.type === 'take'));
  // Under 760 px: rows stack, tiles wrap, the page does not scroll sideways.
  await page.setViewportSize({ width: 600, height: 900 }); await sleep(500);
  const nar = await page.evaluate(() => ({ sw: document.documentElement.scrollWidth, cw: document.documentElement.clientWidth, tiles: [...document.querySelectorAll('.tile')].map(t => { const r = t.getBoundingClientRect(); return [r.x, r.y, r.width]; }) }));
  check('e tiles: under 760 px tiles wrap and the page has no horizontal scroll', nar.sw <= nar.cw && nar.tiles.every(x => x[0] >= 0 && x[0] + x[2] <= nar.cw + 1) && nar.tiles[1][1] > nar.tiles[0][1], JSON.stringify(nar));
  stopped.add(d.ctx); const ex = await stop(h);
  check('e tiles: SIGINT exits 130, no leftover process', ex?.code === 130 && !h.leftover.length, JSON.stringify(ex) + ' leftover=' + h.leftover);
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
  const h = cli(['run', '--interactive', '--port', '0', '--no-open', script], { env: { E2EBOT_LOG: logFile } }); const port = await h.port;
  if (!check('f windows: live port printed', !!port, h.out.slice(-300))) { await stop(h); return []; }
  const link = await waitFor(() => (h.out.match(/control link[^\n]*?(http:\/\/127\.0\.0\.1:\d+\/\?port=\d+(#control=\S+))/) || [])[2], 15000, 100);
  if (!check('f windows: control link printed', !!link, h.out.slice(-300))) { await stop(h); return []; }
  const d = await openDash(port, 'windows', h, { hash: link, viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2 }); const page = d.page;
  check('f windows: dashboard connected', d.connected);
  const ready = await waitFor(() => page.evaluate(() => document.querySelectorAll('.row').length === 2 && document.querySelectorAll('.tile').length === 5 && [...document.querySelectorAll('.tile canvas')].every(c => c.width > 0 && +c.dataset.n > 0)), 30000);
  check('f windows: 2 rows, 5 tiles, every canvas drawn', !!ready, JSON.stringify(await page.$$eval('.row', rs => rs.map(r => [...r.querySelectorAll('canvas')].map(c => c.width)))));
  check('f windows: the CSS viewport stays 1280 wide', /vp 1280/.test(h.out), (h.out.match(/dsf \d+ vp \d+/) || [])[0]);
  await checkStructure('f windows', page, 5, 2);
  const out = await boxes(page), r = out.map(x => x.row);
  check('f windows: rows share the height equally, tiles per row 3 and 2, no row overlaps', out.length === 2 && near(r[0].h, r[1].h, 2) && r[1].y >= r[0].y + r[0].h - 1 && out[0].tiles.length === 3 && out[1].tiles.length === 2, JSON.stringify(r.map(x => [x.x, x.y, x.w, x.h].map(Math.round))));
  check('f windows: each row has its own active outline', await page.evaluate(() => [...document.querySelectorAll('.row')].every(r => r.querySelectorAll('.tile.active').length === 1 && getComputedStyle(r.querySelector('.tile.active')).outlineWidth === '2px')));
  const takeBtns = await page.$$eval('.take', bs => bs.map(b => !b.hidden && !b.disabled));
  check('f windows: with the control link both rows can take control', takeBtns.length === 2 && takeBtns.every(Boolean), takeBtns.join());
  await shot(page, '2-two-windows.png');
  // Make the "Click" tab (window 1) the active one, then take control.
  await page.click('.tile:has(.ttl:text-is("Click")) .thead');
  check('f windows: clicking the Click tile makes it the active one of its row', await page.evaluate(() => document.querySelector('.row:first-child .tile.active .ttl')?.textContent === 'Click'), 'row1 active');
  const before = await boxes(page), tileBefore = before[0].tiles.find((_, i) => i === 0);
  const nSent = d.sent.length;
  await page.click('.row:first-child .take'); d.step('windows control');
  await waitFor(() => page.evaluate(() => document.body.classList.contains('has-ctl')), 5000);
  const ctl = await page.evaluate(() => { const r = document.querySelector('.row.ctl'), t = r?.querySelector('.tile.active'), x = t?.getBoundingClientRect(), hd = document.querySelector('header').getBoundingClientRect();
    return { tile: x && { x: x.x, y: x.y, w: x.width, h: x.height }, hdr: hd.height, vw: innerWidth, vh: innerHeight, otherRows: [...document.querySelectorAll('.row:not(.ctl)')].map(o => getComputedStyle(o).display), otherTiles: [...(r?.querySelectorAll('.tile:not(.active)') || [])].map(o => getComputedStyle(o).display),
      view: t?.querySelector('.view').getBoundingClientRect().toJSON(), title: t?.querySelector('.ttl').textContent }; });
  const availH = ctl.vh - ctl.hdr;
  check('f windows: controlled tile fills >= 90% of the width and of the height under the header', ctl.tile && ctl.tile.w >= 0.9 * ctl.vw && ctl.tile.h >= 0.9 * availH && ctl.tile.y >= ctl.hdr - 1, JSON.stringify({ ...ctl.tile, vw: ctl.vw, availH }));
  check('f windows: the header stays visible; other rows and tiles are hidden', ctl.hdr > 20 && ctl.otherRows.every(x => x === 'none') && ctl.otherTiles.every(x => x === 'none') && ctl.title === 'Click', JSON.stringify({ r: ctl.otherRows, t: ctl.otherTiles, title: ctl.title }));
  const takes = await waitFor(() => { const t = d.sent.slice(nSent).filter(m => m.type === 'take'); return t.length && t; }, 5000, 100) || [];
  const want = { w: Math.min(2560, Math.round(ctl.view.width * 2)), h: Math.min(1600, Math.round(ctl.view.height * 2)) };
  check('f windows: the take size is the expanded tile\'s device-pixel size (larger than the small tile before)', takes.length >= 1 && near(takes[0].w, want.w, 3) && near(takes[0].h, want.h, 3) && takes[0].w > tileBefore.w * 2, JSON.stringify({ first: takes[0], want, small: [tileBefore.w * 2, tileBefore.h * 2].map(Math.round) }));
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
  const vw = await waitFor(() => d.sent.slice(nView).find(m => m.type === 'view'), 5000, 100);
  const nv = await page.evaluate(() => document.querySelector('.row.ctl .tile.active .view').getBoundingClientRect().toJSON());
  check('f windows: resizing sends a view message with the new tile size', !!vw && near(vw.w, Math.round(nv.width * 2), 3) && near(vw.h, Math.round(nv.height * 2), 3), JSON.stringify({ vw, nv: [nv.width * 2, nv.height * 2] }));
  await page.setViewportSize({ width: 1440, height: 900 }); await sleep(600);
  await page.click('.row.ctl .take'); d.step('windows give back');
  await waitFor(() => page.evaluate(() => !document.body.classList.contains('has-ctl')), 5000);
  await sleep(500);
  const after = await boxes(page);
  const same = after.length === before.length && after.every((o, i) => o.tiles.length === before[i].tiles.length && near(o.row.x, before[i].row.x) && near(o.row.y, before[i].row.y) && near(o.row.w, before[i].row.w) && near(o.row.h, before[i].row.h) && o.tiles.every((t, j) => ['x', 'y', 'w', 'h'].every(f => near(t[f], before[i].tiles[j][f]))));
  check('f windows: give back restores the same rows and tiles (count and boxes within 2 px)', same, JSON.stringify({ before: before.map(b => b.tiles.map(t => Math.round(t.x))), after: after.map(b => b.tiles.map(t => Math.round(t.x))) }));
  check('f windows: after give back Take control is offered again in both rows and the runner logged a release', (await page.$$eval('.take', bs => bs.map(b => b.textContent + (b.disabled ? '!' : '')))).join() === 'Take control,Take control' && await waitFor(() => inputs(logFile, 'release').length >= 1, 5000), '');
  await shot(page, '4-after-give-back.png');
  stopped.add(d.ctx); const ex = await stop(h);
  check('f windows: SIGINT exits 130, no leftover process', ex?.code === 130 && !h.leftover.length, JSON.stringify(ex) + ' leftover=' + h.leftover);
  report('windows', d.issues); await d.ctx.close(); return d.issues;
}

// A row with more tiles than fit scrolls sideways: a new active tab is scrolled into view, and give back restores the scroll.
async function scenarioScroll() {
  section('h', 'row scroll: active tile visible, give back restores scrollLeft');
  if (!hasInteractive()) { na('h scroll: this checkout has no --interactive / tiles'); return []; }
  const script = path.join(RUN, 'scroll.mjs');
  fs.writeFileSync(script, `export default async ({ context, page }) => {
  await page.goto(${JSON.stringify(P('/click'))});
  for (let i = 0; i < 5; i++) await (await context.newPage()).goto(${JSON.stringify(P('/slow'))});
  await new Promise(r => setTimeout(r, 120000));
};`);
  const h = cli(['run', '--interactive', '--port', '0', '--no-open', script]); const port = await h.port;
  if (!check('h scroll: live port printed', !!port, h.out.slice(-300))) { await stop(h); return []; }
  const link = await waitFor(() => (h.out.match(/control link[^\n]*?(http:\/\/127\.0\.0\.1:\d+\/\?port=\d+(#control=\S+))/) || [])[2], 15000, 100);
  if (!check('h scroll: control link printed', !!link, h.out.slice(-300))) { await stop(h); return []; }
  const d = await openDash(port, 'scroll', h, { hash: link, viewport: { width: 1000, height: 700 } }); const page = d.page;
  await waitFor(() => page.evaluate(() => document.querySelectorAll('.tile').length === 6), 30000);
  await sleep(800);
  // Activate the last tile on purpose, with a DOM click (Playwright's click would scroll it into view itself): only showTile() can bring it in sight.
  await page.evaluate(() => { document.querySelector('.tile').click(); }); await sleep(300);
  await page.evaluate(() => { document.querySelector('.tiles').scrollLeft = 0; }); await sleep(200);
  await page.evaluate(() => { document.querySelector('.tile:last-child').click(); }); await sleep(400);
  const inside = () => page.evaluate(() => { const r = document.querySelector('.tiles').getBoundingClientRect(), t = document.querySelector('.tile.active').getBoundingClientRect(); return t.left >= r.left - 2 && t.right <= r.right + 2; });
  const ov = await page.evaluate(() => { const t = document.querySelector('.tiles'); return { sw: t.scrollWidth, cw: t.clientWidth, sl: t.scrollLeft }; });
  check('h scroll: 6 tiles overflow the row, and the newest (active) tile is scrolled into view', ov.sw > ov.cw + 50 && ov.sl > 0 && await inside(), JSON.stringify(ov));
  const before = await page.evaluate(() => document.querySelector('.tiles').scrollLeft);
  await page.click('.take'); d.step('scroll control');
  await waitFor(() => page.evaluate(() => document.body.classList.contains('has-ctl')), 5000); await sleep(400);
  await page.click('.row.ctl .take'); d.step('scroll give back');
  await waitFor(() => page.evaluate(() => !document.body.classList.contains('has-ctl')), 5000); await sleep(400);
  const after = await page.evaluate(() => document.querySelector('.tiles').scrollLeft);
  check('h scroll: give back restores scrollLeft (within 2 px) and the active tile is inside the row', near(after, before, 2) && await inside(), JSON.stringify({ before, after }));
  // A short viewport: the controlled row has no 240 px minimum, so it fits and the picture is shown whole (contain).
  await page.setViewportSize({ width: 900, height: 200 }); await sleep(300);
  await page.click('.take'); d.step('scroll short viewport');
  await waitFor(() => page.evaluate(() => document.body.classList.contains('has-ctl')), 5000); await sleep(600);
  const sh = await page.evaluate(() => { const r = document.querySelector('.row.ctl').getBoundingClientRect(), v = document.querySelector('.row.ctl .tile.active .view').getBoundingClientRect(); return { rowBottom: r.bottom, vh: innerHeight, viewH: v.height, viewBottom: v.bottom, sy: document.documentElement.scrollHeight }; });
  check('h scroll: in control mode at 900x200 the row fits the viewport and the picture area has height', sh.rowBottom <= sh.vh + 1 && sh.viewH > 20 && sh.viewBottom <= sh.vh + 1, JSON.stringify(sh));
  await page.click('.row.ctl .take'); d.step('scroll give back 2');
  await waitFor(() => page.evaluate(() => !document.body.classList.contains('has-ctl')), 5000);
  await page.setViewportSize({ width: 1000, height: 700 }); await sleep(300);
  // Keyboard: Enter and Space activate a tile; a closed tile is not focusable (tabindex -1) and aria-disabled.
  const kb = await page.evaluate(() => { const t = [...document.querySelectorAll('.tile')][0]; t.focus(); return { ti: t.tabIndex }; });
  await page.keyboard.press('Enter');
  check('h scroll: Enter on a focused tile activates it', await page.evaluate(() => document.querySelectorAll('.tile')[0].classList.contains('active')), JSON.stringify(kb));
  await page.evaluate(() => document.querySelectorAll('.tile')[2].focus()); await page.keyboard.press('Space');
  check('h scroll: Space on a focused tile activates it', await page.evaluate(() => document.querySelectorAll('.tile')[2].classList.contains('active')));
  const fo = await page.evaluate(() => { const t = document.querySelectorAll('.tile')[3]; t.focus(); return getComputedStyle(t).outlineStyle; });
  await page.keyboard.press('Tab'); await page.keyboard.press('Shift+Tab');
  const fv = await page.evaluate(() => { const t = document.activeElement; return t?.classList.contains('tile') ? getComputedStyle(t).outlineStyle : 'n/a:' + t?.tagName; });
  check('h scroll: a keyboard-focused tile shows a dashed focus outline, distinct from the solid active one', fv === 'dashed', fo + ' ' + fv);
  stopped.add(d.ctx); const ex = await stop(h);
  check('h scroll: SIGINT exits 130, no leftover process', ex?.code === 130 && !h.leftover.length, JSON.stringify(ex) + ' leftover=' + h.leftover);
  report('scroll', d.issues); await d.ctx.close(); return d.issues;
}


// `demo` is interactive unless turned off: --no-interactive and E2EBOT_INTERACTIVE=0 (any falsy spelling) keep it view only; open stays opt-in.
async function scenarioOptOut() {
  section('g', 'demo interactive by default, opt-out, open stays opt-in');
  if (!hasInteractive()) { na('g opt-out: this checkout has no tiles / --interactive (master)'); return []; } // on this checkout it always runs
  const issues = [];
  for (const [name, args, env, want] of [['demo --no-interactive', ['demo', '--no-interactive'], {}, false], ['demo E2EBOT_INTERACTIVE=Off', ['demo'], { E2EBOT_INTERACTIVE: 'Off' }, false], ['demo E2EBOT_INTERACTIVE=1', ['demo'], { E2EBOT_INTERACTIVE: '1' }, true], ['open (no flag)', ['open', P('/static')], {}, false]]) {
    const h = cli([...args, '--port', '0', '--no-open'], { env }); const port = await h.port;
    if (!check(`g ${name}: live port printed`, !!port, h.out.slice(-300))) { await stop(h); continue; }
    await sleep(1200);
    check(`g ${name}: ${want ? 'prints' : 'does not print'} the control link`, /control link/.test(h.out) === want, h.out.replace(/#control=\S+/, '#control=…').slice(0, 300));
    const ex = await stop(h); check(`g ${name}: SIGINT exits 130, no leftover process`, ex?.code === 130 && !h.leftover.length, JSON.stringify(ex) + ' leftover=' + h.leftover);
  }
  return issues;
}

// The runs index: `watch` starts a detached index server (not a child of the CLI), two runs show on /local, one stops, the page follows.
// Older checkouts: the command was `runs` and the page /runs (no banner on /). Both layouts run, so master compares.
const listenerPid = port => { try { return execFileSync('lsof', ['-ti', `tcp:${port}`, '-sTCP:LISTEN']).toString().trim().split('\n').filter(Boolean).map(Number); } catch { return []; } };
const cmdOf = pid => { try { return execFileSync('ps', ['-o', 'command=', '-p', String(pid)]).toString(); } catch { return ''; } }; // '' when the pid is gone
// Kill only the index pids the harness recorded, only while the pid still runs an index (a reused pid or port is left alone).
const killIndexes = () => { for (const pid of [...indexPids]) { if (cmdOf(pid).includes('__runs-serve')) { try { process.kill(pid, 'SIGKILL'); } catch {} } else indexPids.delete(pid); } };
const getStatus = port => new Promise(r => { const q = http.get({ host: '127.0.0.1', port, path: '/status', timeout: 1000 }, res => { let b = ''; res.on('data', d => b += d); res.on('end', () => { try { r(JSON.parse(b)); } catch { r(null); } }); }); q.on('error', () => r(null)); q.on('timeout', () => { q.destroy(); r(null); }); });
async function scenarioRuns() {
  // home: the bare / never streams a run (it only says whether runs exist), the banner also counts the page's own run,
  // and every run starts the runs index when none listens.
  const L = fs.existsSync(path.join(UI, 'local.html')) ? { cmd: 'watch', page: '/local', banner: true, home: fs.readFileSync(path.join(UI, 'index.html'), 'utf8').includes('homeWait') } : fs.existsSync(path.join(UI, 'runs.html')) ? { cmd: 'runs', page: '/runs', banner: false } : null;
  section('i', `runs index: two runs on ${L?.page}, one stops, the index exits by itself`);
  if (!L) { na('i runs: this checkout has no local runs page'); return []; }
  const free = await new Promise(r => { const s = http.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => r(p)); }); });
  const env = { E2EBOT_RUNS_IDLE_MS: '10000' };
  const r1 = cli([L.cmd, '--port', String(free), '--no-open'], { env }); const x1 = await Promise.race([r1.closed, sleep(15000).then(() => null)]);
  check(`i runs: first \`${L.cmd}\` exits 0 and prints the index line and the watch URL`, x1?.code === 0 && r1.out.includes(`runs index on ws://127.0.0.1:${free}/runs`) && r1.out.includes(`watch: ${SITE_ORIGIN}${L.page}?port=${free}\n`), JSON.stringify(x1) + ' ' + r1.out.slice(-200));
  const st = await getStatus(free);
  check('i runs: /status answers app e2ebot-runs', st?.app === 'e2ebot-runs', JSON.stringify(st));
  const pids = listenerPid(free);
  const r2 = cli([L.cmd, '--port', String(free), '--no-open'], { env }); const x2 = await Promise.race([r2.closed, sleep(15000).then(() => null)]);
  const pids2 = listenerPid(free);
  check(`i runs: second \`${L.cmd}\` finds the index, exits 0, spawns no other index`, x2?.code === 0 && pids.length === 1 && pids2.join() === pids.join(), JSON.stringify(x2) + ` pids ${pids} -> ${pids2}`);
  let a, b, d; const allow = new Map(); // run port -> steps where its exact refusal is expected; set right before that run is stopped
  try {
    a = cli(['open', '--port', '0', '--no-open', P('/home?auto')], { env: { ...env, E2EBOT_INDEX_PORT: String(free), E2EBOT_LABEL: 'alpha' } });
    b = cli(['open', '--port', '0', '--no-open', P('/slow')], { env: { ...env, E2EBOT_INDEX_PORT: String(free), E2EBOT_LABEL: 'beta' } });
    const [pa, pb] = [await a.port, await b.port];
    if (!check('i runs: both runs print their live port', !!pa && !!pb, `${pa} ${pb}`)) return [];
    if (L.home) check('i runs: the runs reuse the running index (no second index)', !/runs index/.test(a.out + b.out) && listenerPid(free).join() === pids.join(), a.out.slice(-200) + b.out.slice(-200));
    const ids = () => fs.readdirSync(path.join(STATE_DIR, 'runs')).filter(f => /^run-.*\.json$/.test(f)).map(f => JSON.parse(fs.readFileSync(path.join(STATE_DIR, 'runs', f), 'utf8')));
    const idOf = p => ids().find(r => r.port === p)?.runId;
    const [ida, idb] = [idOf(pa), idOf(pb)];
    check('i runs: both runs are in the registry', !!ida && !!idb && ida !== idb, `${ida} ${idb}`);
    d = await openDash(free, 'runs', { exit: null }, { pathname: L.page }); const page = d.page;
    check(`i runs: ${L.page} connected to the index`, d.connected);
    const secs = () => page.evaluate(() => [...document.querySelectorAll('.run')].map(s => ({ head: s.querySelector('.rh')?.textContent || '', tiles: [...s.querySelectorAll('.tile canvas')].map(c => [c.width, +c.dataset.n || 0]) })));
    const ready = await waitFor(async () => { const s = await secs(); return s.length === 2 && s.every(x => x.tiles.some(t => t[0] > 0 && t[1] > 0)) && s; }, 30000);
    const s = ready || await secs();
    const sa = s.find(x => x.head.includes('alpha')), sb = s.find(x => x.head.includes('beta'));
    check('i runs: two .run sections, headers with label and runId', s.length === 2 && !!sa && !!sb && sa.head.includes(ida) && sb.head.includes(idb), JSON.stringify(s.map(x => x.head)));
    check('i runs: each section has a tile with a drawn frame', !!ready, JSON.stringify(s.map(x => x.tiles)));
    check('i runs: #run shows 2 runs', (await page.textContent('#run')).trim().startsWith('2 '), await page.textContent('#run'));
    if (L.banner) { // `/` for alpha, with beta also running: the banner names the runs of this computer and links to /local
      const db = await openDash(pa, 'banner', a, { index: free }); const bp = db.page;
      const ban = () => bp.evaluate(() => { const b = document.getElementById('local'); return { shown: !!b && !b.hidden && b.offsetParent !== null, text: b?.querySelector('.ln')?.textContent || '', href: b?.querySelector('a')?.getAttribute('href') || '' }; });
      const bv = await waitFor(async () => { const x = await ban(); return x.shown && x; }, 10000) || await ban();
      check('i runs: `/` shows the local runs banner (2 runs) with a link to /local', bv.shown && bv.text === 'Tests are running on this computer (2 runs).' && bv.href === `/local?port=${free}`, JSON.stringify(bv));
      const stv = await getStatus(free);
      check('i runs: the banner is not counted as an index viewer', stv?.viewers === 1, JSON.stringify(stv));
      await bp.click('#local a'); await bp.waitForURL(u => new URL(u).pathname === '/local', { timeout: 5000 }).catch(() => {});
      const two = await waitFor(() => bp.evaluate(() => document.querySelectorAll('.run:not([hidden])').length === 2), 15000);
      check('i runs: the banner link opens /local with both runs', new URL(bp.url()).pathname === '/local' && !!two, bp.url());
      stopped.add(db.ctx); report('runs banner', db.issues); await db.ctx.close(); d.issues.push(...db.issues);
    }
    // Stopping a run closes its live socket while the page may still retry it: those WebSocket failures (this step, that port) are expected.
    d.step('runs after stop');
    allow.set(pb, new Set(['runs after stop', 'runs after alpha stop'])); const exb = await stop(b);
    check('i runs: beta SIGINT exits 130, no leftover process', exb?.code === 130 && !b.leftover.length, JSON.stringify(exb) + ' leftover=' + b.leftover);
    const gone = await waitFor(async () => { const x = await secs(); return x.length === 1 && x; }, 8000);
    check('i runs: the beta section disappears, alpha stays', !!gone && gone[0].head.includes('alpha') && !gone[0].head.includes('beta'), JSON.stringify(gone));
    const n0 = (await secs())[0]?.tiles[0]?.[1] || 0;
    check('i runs: alpha keeps getting frames', !!await waitFor(async () => ((await secs())[0]?.tiles[0]?.[1] || 0) > n0, 8000), `n0=${n0}`);
    // The single-run page still works for alpha.
    const d1 = await openDash(pa, 'single run', a, { index: free });
    check('i runs: single-run page `/` connected to alpha', d1.connected);
    check('i runs: single-run page draws a frame', !!await waitFor(async () => (await snap(d1.page)).some(painted), 15000));
    check('i runs: single-run page shows the run id', !!await waitFor(async () => (await d1.page.textContent('#run')).includes(ida), 5000), await d1.page.textContent('#run'));
    if (L.home) {
      const solo = await waitFor(() => d1.page.evaluate(() => { const b = document.getElementById('local'); return b.querySelector('.ln').textContent === 'Tests are running on this computer (1 run).' && !b.hidden && b.offsetParent !== null; }), 8000);
      check('i runs: the banner shows when the index lists only this page\'s run', !!solo, await d1.page.evaluate(() => document.getElementById('local').outerHTML.slice(0, 200)));
    } else if (L.banner) {
      const solo = await waitFor(() => d1.page.evaluate(() => { const b = document.getElementById('local'); return b.querySelector('.ln').textContent.includes('(1 run)') && b.hidden; }), 8000);
      check('i runs: no banner when the index lists only this page\'s run', !!solo, await d1.page.evaluate(() => document.getElementById('local').outerHTML.slice(0, 200)));
    }
    stopped.add(d1.ctx); report('runs single', d1.issues); await d1.ctx.close(); d.issues.push(...d1.issues);
    // The bare / (no ?port=): never streams a run; with a run listed it says so under the banner, with none it is the start page.
    let home = null;
    if (L.home) {
      const hctx = await dashBrowser.newContext(), hp = await hctx.newPage(), hIssues = [], sockets = []; home = { ctx: hctx, page: hp, issues: hIssues };
      const hnote = s => { if (!stopped.has(hctx)) hIssues.push('[home] ' + s); };
      hp.on('console', m => { if (['error', 'warning'].includes(m.type())) hnote(`console.${m.type()}: ${m.text()}`); });
      hp.on('pageerror', e => hnote('pageerror: ' + e.message)); hp.on('requestfailed', r => hnote(`requestfailed: ${r.url()} ${r.failure()?.errorText}`));
      hp.on('response', r => { if (r.status() >= 400) hnote(`http ${r.status()}: ${r.url()}`); }); hp.on('websocket', ws => sockets.push(ws.url()));
      await hp.goto(`${SITE_ORIGIN}/?index=${free}`);
      const view = () => hp.evaluate(() => { const b = document.getElementById('local'), vis = id => { const e = document.getElementById(id); return !!e && getComputedStyle(e).display !== 'none'; };
        return { state: document.body.dataset.state, idle: vis('es-idle'), title: [...document.querySelectorAll('#es-idle h2')].filter(h => getComputedStyle(h).display !== 'none').map(h => h.textContent).join('|'), banner: !b.hidden && b.offsetParent !== null, text: b.querySelector('.ln').textContent, href: b.querySelector('a').getAttribute('href'), tiles: document.querySelectorAll('.tile, canvas').length,
          wait: [...document.querySelectorAll('#es-idle .muted')].filter(p => getComputedStyle(p).display !== 'none').map(p => p.textContent).join('|'), cmd: document.querySelector('#es-idle .run-cmd')?.textContent }; });
      const hv = await waitFor(async () => { const x = await view(); return x.state === 'idle' && x.banner && x; }, 10000) || await view();
      check('i runs: bare `/` with a run listed: the start page ("Start a bot", `npx e2ebot demo`) under the banner (1 run, link to /local)', hv.idle && hv.title === 'Start a bot' && hv.cmd === 'npx e2ebot demo' && hv.text === 'Tests are running on this computer (1 run).' && hv.href === `/local?port=${free}`, JSON.stringify(hv));
      await sleep(1500);
      check('i runs: bare `/` streams nothing: no tile, only a peek socket to the index', (await view()).tiles === 0 && sockets.length > 0 && sockets.every(u => u === `ws://127.0.0.1:${free}/runs?peek=1`), JSON.stringify(sockets));
      check('i runs: bare `/` is not counted as an index viewer', (await getStatus(free))?.viewers === 1, JSON.stringify(await getStatus(free)));
    }
    d.step('runs after alpha stop');
    allow.set(pa, new Set(['runs after alpha stop'])); const exa = await stop(a);
    check('i runs: alpha SIGINT exits 130, no leftover process', exa?.code === 130 && !a.leftover.length, JSON.stringify(exa) + ' leftover=' + a.leftover);
    check('i runs: no run left -> state none', !!await waitFor(() => page.evaluate(() => document.body.dataset.state === 'none' && !document.querySelector('.run')), 8000), await page.evaluate(() => document.body.dataset.state));
    if (home) {
      const hv = await waitFor(() => home.page.evaluate(() => { const b = document.getElementById('local'), w = [...document.querySelectorAll('#es-idle .muted')].filter(p => getComputedStyle(p).display !== 'none').map(p => p.textContent).join('|');
        return document.body.dataset.state === 'idle' && b.hidden && getComputedStyle(document.getElementById('es-idle')).display !== 'none' && { wait: w, cmd: document.querySelector('#es-idle .run-cmd').textContent, title: [...document.querySelectorAll('#es-idle h2')].filter(h => getComputedStyle(h).display !== 'none').map(h => h.textContent).join('|') }; }), 8000);
      check('i runs: bare `/` with no run: "No bot running", `npx e2ebot demo`, waits on the index port, no banner', !!hv && hv.title === 'No bot running' && hv.cmd === 'npx e2ebot demo' && hv.wait.includes(`127.0.0.1:${free}`) && hv.wait.includes('runs index'), JSON.stringify(hv));
      d.issues.push(...home.issues); report('runs home', home.issues);
    }
    stopped.add(d.ctx); await d.ctx.close(); // a viewer keeps the index alive: close the page, then the index must go idle and exit
    // A `/` page left open (it peeks at the index) must not keep the index alive. Its failed peeks once the index is gone are expected: not collected.
    let pctx = null;
    if (home) { stopped.add(home.ctx); pctx = home.ctx; } else if (L.banner) { pctx = await dashBrowser.newContext(); await (await pctx.newPage()).goto(`${SITE_ORIGIN}/?port=${NO_INDEX}&index=${free}`); }
    const exited = await waitFor(() => listenerPid(free).length === 0, 40000, 500);
    check(`i runs: the index exits by itself when idle${pctx ? ' (a `/` page peeking at it stays open)' : ''}`, !!exited, 'pids ' + listenerPid(free));
    await pctx?.close();
    if (L.home) { // a run with no index listening starts one in the background; it lists the run and exits by itself once idle
      const free2 = await new Promise(r => { const x = http.createServer(); x.listen(0, '127.0.0.1', () => { const p = x.address().port; x.close(() => r(p)); }); });
      const g = cli(['open', '--port', '0', '--no-open', P('/slow')], { env: { E2EBOT_RUNS_IDLE_MS: '5000', E2EBOT_INDEX_PORT: String(free2), E2EBOT_LABEL: 'gamma' } });
      const pg = await g.port;
      const re2 = new RegExp(`runs index started on port ${free2} \\(pid \\d+\\)`); // the index starts asynchronously: wait for its line
      const started = !!pg && await waitFor(() => re2.test(g.out), 10000);
      check('i runs: a run starts the runs index when none listens', started, g.out.slice(-300));
      const sg = await waitFor(async () => { const x = await getStatus(free2); return x?.runs === 1 && x; }, 10000);
      check('i runs: that index lists the run and allows the dashboard origin', !!sg && sg.origins?.includes(SITE_ORIGIN), JSON.stringify(sg));
      const exg = await stop(g);
      check('i runs: gamma SIGINT exits 130, no leftover process (the index is not its child)', exg?.code === 130 && !g.leftover.some(p => !indexPids.has(p)), JSON.stringify(exg) + ' leftover=' + g.leftover);
      check('i runs: the auto-started index exits by itself when idle', !!await waitFor(() => listenerPid(free2).length === 0, 30000, 500), 'pids ' + listenerPid(free2));
    }
    const left = execFileSync('ps', ['-axo', 'pid=,command=']).toString().split('\n').filter(l => l.includes('__runs-serve') && l.includes(` ${free}`));
    check('i runs: no e2ebot index process left', left.length === 0, left.join('|'));
  } finally {
    for (const h of [a, b]) if (h) await stop(h).catch(() => {});
    killIndexes();
  }
  // Failed WebSocket connects to a run port after that run stopped (page retries before the index drops the run): expected, narrow.
  const okIssue = i => { const step = i.match(/^\[([^\]]*)\]/)?.[1]; return [...allow].some(([p, steps]) => steps.has(step) && isRefusal(i.replace(/^\[[^\]]*\] console\.(error|warning): /, ''), `ws://127.0.0.1:${p}/live`)); };
  const issues = d.issues.filter(i => !okIssue(i));
  report('runs', issues); await d.ctx.close().catch(() => {}); return issues;
}


// ---- j. hub mode (the default since 0.8) ----
const HUB_ENV = dir => ({ E2EBOT_STATE_DIR: dir, E2EBOT_HUB_PORT: '0' });
const hubInfo = dir => { try { return JSON.parse(fs.readFileSync(path.join(dir, 'ui.json'), 'utf8')); } catch { return null; } };
const hubPids = dir => execFileSync('ps', ['-axo', 'pid=,command=']).toString().split('\n').filter(l => (l.includes('__hub-serve') || l.includes('hub-trace.mjs')) && l.includes(dir)).map(l => +l.trim().split(/\s+/)[0]);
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
  const open = []; for (const p of seen) if (p !== pagesPort && p !== sitePort && await portOpen(p)) open.push(p);
  check(`j hub ${name}: no survivor before cleanup (state-dir processes, run descendants, announced ports)`, !hub.length && !kids.length && !open.length, JSON.stringify({ hub, kids, open }));
}
const traceOf = f => { try { return fs.readFileSync(f, 'utf8').split('\n').filter(Boolean); } catch { return []; } };
async function hubStop(dir) { // the CLI's own stop path: /ctl stop
  const { connectHub } = await import(pathToFileURL(path.join(REPO, 'src/hub-auth.mjs')).href);
  const k = await connectHub({ dir, role: 'ctl', path: '/ctl', onMessage: () => {} }).catch(() => null);
  if (k) k.ws.send('{"t":"stop","reason":"cli"}');
  return !!await waitFor(() => hubPids(dir).length === 0, 10000, 200);
}
// The hub's dashboard page: a ticket from /ctl, a new context, the openDash listeners and a recorder (socket constructions, first sent type, draws per canvas).
async function openHubDash(dir, hash) {
  const { connectHub } = await import(pathToFileURL(path.join(REPO, 'src/hub-auth.mjs')).href);
  const k = await connectHub({ dir, role: 'ctl', path: '/ctl', onMessage: () => {} });
  const t = await new Promise(r => { k.ws.once('message', d => r(JSON.parse(d.toString()))); k.ws.send('{"t":"ticket"}'); });
  const port = k.info.port; k.ws.close();
  const ctx = await dashBrowser.newContext(), issues = [], page = await ctx.newPage();
  await ctx.addInitScript(() => { const R = window.__rec = { ctor: [], out: [], sock: null }, O = window.WebSocket, D = CanvasRenderingContext2D.prototype.drawImage;
    window.WebSocket = function (u, p) { const ws = p === undefined ? new O(u) : new O(u, p); R.ctor.push(u); R.sock = ws; const s = ws.send.bind(ws);
      ws.send = d => { try { R.out.push(JSON.parse(d).t); } catch {} return s(d); }; return ws; };
    Object.assign(window.WebSocket, { CONNECTING: 0, OPEN: 1, CLOSING: 2, CLOSED: 3 }); window.WebSocket.prototype = O.prototype;
    CanvasRenderingContext2D.prototype.drawImage = function (...a) { this.canvas.dataset.n = (+this.canvas.dataset.n || 0) + 1; (this.canvas.__d ||= []).push(performance.now()); return D.apply(this, a); }; });
  const d = { ctx, page, issues, port, step: 'j', allow: false };
  page.on('console', m => { if (['error', 'warning'].includes(m.type()) && !(d.allow && /WebSocket|ERR_/.test(m.text()))) issues.push(`[${d.step}] console.${m.type()}: ${m.text()}`); });
  page.on('pageerror', e => issues.push(`[${d.step}] pageerror: ${e.message}`));
  page.on('requestfailed', r => { if (!d.allow) issues.push(`[${d.step}] requestfailed: ${r.url()} ${r.failure()?.errorText}`); });
  page.on('response', r => { if (r.status() >= 400) issues.push(`[${d.step}] http ${r.status()}: ${r.url()}`); });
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
    h = cli(['open', '--interactive', '--block', '/login', P('/click'), P('/login')], { hub: true, env: { ...HUB_ENV(dir), E2EBOT_LOG: logf, E2EBOT_LABEL: 'hubcase' } });
    const line = await waitFor(() => h.out.match(/(run-\S+) streaming to the e2ebot UI on 127\.0\.0\.1:(\d+)/), 60000, 100);
    check('j hub: the run prints its run id and the hub port', !!line, h.out.slice(-300));
    check('j hub: no legacy lines (live view, runs index, control link)', !/live view on|runs index|control link/.test(h.out), h.out.slice(-300));
    ui = hubInfo(dir);
    check('j hub: ui.json names a live hub pid and the printed port', !!ui && alive(ui.pid) && line && +line[2] === ui.port, JSON.stringify(ui && { pid: ui.pid, port: ui.port }));
    u = await uiClient(dir);
    const runs = await u.wait(m => m.t === 'runs');
    check('j hub: the UI lists the run with its label', runs?.list?.[0]?.label === 'hubcase' && runs.list[0].interactive === true, JSON.stringify(runs));
    // The viewer may sync before the second tab is published: the tab list is the latest snapshot plus the tab and blocked messages after it.
    const tabsNow = () => { const m = new Map(); for (const x of u.msgs) { if (x.t === 'snapshot') { m.clear(); for (const t of x.tabs) m.set(t.tabId, t); } else if (x.t === 'tab' && x.tab) m.set(x.tab.tabId, x.tab); else if (x.t === 'blocked') m.set(x.tabId, { tabId: x.tabId, url: x.url, title: '', status: 'blocked', ep: x.ep }); } return [...m.values()]; };
    const tabs2 = await waitFor(() => { const t = tabsNow(); return t.length >= 2 && t; }, 20000, 100);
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
    await dp.page.locator('section.run button.take').first().dispatchEvent('click');
    const took = await waitFor(() => dp.page.evaluate(() => document.querySelectorAll('section.run .row.ctl').length === 1), 10000, 100);
    const n0 = await clickN(), moved = await waitFor(async () => (await clickN()) > n0 + 1, 10000, 100); await sleep(500);
    const cv = dp.page.locator('section.run .row.ctl canvas').first(), bb = await cv.boundingBox().catch(() => null);
    if (bb) await cv.click({ position: { x: bb.width / 2, y: bb.height * 0.65 } }).catch(() => {});
    const clicked = await waitFor(() => nClicks() > l0, 15000, 200);
    await dp.page.locator('section.run button.take').first().dispatchEvent('click');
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
    const onNew = again && await waitFor(() => h.out.includes(`streaming to the e2ebot UI on 127.0.0.1:${again.port}`), 30000, 200);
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
  const h2 = cli(['open', P('/static')], { hub: true, env: HUB_ENV(dir2) });
  try {
    await waitFor(() => /streaming to the e2ebot UI/.test(h2.out), 60000, 100);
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
  const r0 = cli(['run', okS], { hub: true, env: HUB_ENV(dir3) }); let r1, rp, rq;
  try {
    const x0 = await r0.exited;
    check('j hub: run exits 0 when the script returns', x0.code === 0, JSON.stringify(x0) + r0.out.slice(-200));
    r1 = cli(['run', badS], { hub: true, env: HUB_ENV(dir3) }); const x1 = await r1.exited;
    check('j hub: run exits 1 when the script throws', x1.code === 1 && /boom/.test(r1.out), JSON.stringify(x1));
    rp = cli(['run', okS, '--port', '1'], { hub: true, env: HUB_ENV(dir3) }); const xp = await rp.exited;
    check('j hub: run s.mjs --port 1 passes the arg to the script (args inspected)', xp.code === 0 && /ARGS \["--port","1"\]/.test(rp.out), JSON.stringify(xp) + rp.out.slice(-200));
    rq = cli(['run', '--port', '1', okS], { hub: true, env: HUB_ENV(dir3) }); const xq = await rq.exited;
    check('j hub: --port before the script exits 2 (removed in 0.8)', xq.code === 2 && /--port was removed/.test(rq.out), JSON.stringify(xq) + rq.out.slice(-200));
    check('j hub: the hub of the finished runs stops with /ctl and leaves nothing', await hubStop(dir3), 'pids ' + hubPids(dir3));
  } finally { await survivors('case 3', dir3, [r0, r1, rp, rq].filter(Boolean)); for (const r of [r0, r1, rp, rq]) if (r) await stop(r).catch(() => {}); await reap(dir3); }
  // after a hub stop the run goes log-only and its JSONL keeps growing
  const dir5 = fs.mkdtempSync(path.join(SCRATCH, 'hub-')), log5 = path.join(dir5, 'run.jsonl'), grow = path.join(RUN, 'grow-hub.mjs');
  fs.writeFileSync(grow, `export default async ({ page }) => { await page.goto(${JSON.stringify(P('/slow'))}); for (let i = 0; i < 40; i++) { await page.evaluate(n => console.log('tick' + n), i); await new Promise(r => setTimeout(r, 250)); } };\n`);
  const h5 = cli(['run', grow], { hub: true, env: { ...HUB_ENV(dir5), E2EBOT_LOG: log5 } });
  try {
    await waitFor(() => /streaming to the e2ebot UI/.test(h5.out), 60000, 100);
    const size = () => { try { return fs.statSync(log5).size; } catch { return 0; } };
    check('j hub case 5: the JSONL grows while the hub is up', !!await waitFor(() => size() > 200, 15000, 100), 'size ' + size());
    const i5 = hubInfo(dir5); check('j hub case 5: the hub stops through /ctl', await hubStop(dir5) && !!i5 && !await portOpen(i5.port), 'pids ' + hubPids(dir5));
    const lo = await waitFor(() => h5.out.includes('[e2ebot] e2ebot UI stopped; this run keeps only its JSONL log\n'), 20000, 100); const s0 = size(); await sleep(2500);
    check('j hub case 5: after the stop the run prints the exact log-only line (not a loss line)', !!lo && !/UI lost; reconnecting/.test(h5.out), h5.out.slice(-300));
    check('j hub case 5: no replacement hub starts while the run lives', hubPids(dir5).length === 0 && !hubInfo(dir5)?.pid, 'pids ' + hubPids(dir5) + ' ' + JSON.stringify(hubInfo(dir5)));
    check('j hub case 5: after the stop the JSONL keeps growing (log-only)', size() > s0 && !h5.exit, `size ${s0} -> ${size()} ` + h5.out.slice(-200));
    const x5 = await Promise.race([h5.exited, sleep(30000).then(() => null)]);
    check('j hub case 5: the script ends with exit 0, no survivor, no forced kill', x5?.code === 0 && hubPids(dir5).length === 0 && !hubInfo(dir5)?.pid, JSON.stringify(x5) + h5.out.slice(-200));
  } finally { await survivors('case 5', dir5, [h5]); await stop(h5).catch(() => {}); await reap(dir5); }
  // 8 tabs: every tab keeps a frame floor and a bounded gap
  const dir6 = fs.mkdtempSync(path.join(SCRATCH, 'hub-')), h6 = cli(['open', ...Array(8).fill(P('/slow'))], { hub: true, env: HUB_ENV(dir6) });
  let u6, d6;
  try {
    await waitFor(() => /streaming to the e2ebot UI/.test(h6.out), 60000, 100); u6 = await uiClient(dir6);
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
    dm = cli(['demo', '--no-ui'], { hub: true, env: HUB_ENV(dir4) }); const xd = await Promise.race([dm.exited, sleep(150000).then(() => null)]);
    check('j hub: demo --no-ui finishes by itself with exit 0', xd?.code === 0 && /human check skipped/.test(dm.out), JSON.stringify(xd) + dm.out.slice(-300));
    check('j hub: demo --no-ui starts no hub', hubPids(dir4).length === 0 && !hubInfo(dir4), 'pids ' + hubPids(dir4));
    if (!xd) await stop(dm).catch(() => {});
  } finally { await survivors('demo', dir4, dm ? [dm] : []); if (dm) await stop(dm).catch(() => {}); await reap(dir4); }
  for (const d of [dir, dir2, dir3, dir4, dir5, dir6, dir7]) for (const pid of hubPids(d)) { try { process.kill(pid, 'SIGKILL'); } catch {} }
  check('j hub: no __hub-serve process of this section is left', [dir, dir2, dir3, dir4, dir5, dir6, dir7].every(d => hubPids(d).length === 0), '');
}

// ---- main ----
console.log(`e2ebot end-to-end: ${REPO} (HEAD ${execFileSync('git', ['-C', REPO, 'rev-parse', '--short', 'HEAD']).toString().trim()})`);
const all = [];
try {
  dashBrowser = await chromium.launch({ headless: true });
  for (const sc of [scenarioDemo, scenarioOpen, scenarioRun, scenarioTiles, scenarioInteractive, scenarioWindows, scenarioScroll, scenarioOptOut, scenarioRuns, scenarioHub]) {
    cur = null;
    try { all.push(...((await sc()) || [])); } catch (e) { if (cur) cur.status = 'crashed'; else { section('?', sc.name); cur.status = 'crashed'; } check(sc.name + ' crashed', false, e.stack.split('\n').slice(0, 3).join(' ')); }
  }
} finally {
  for (const p of started) if (p.exitCode === null && p.signalCode === null) p.kill('SIGKILL');
  killIndexes();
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
check('no printed harness line holds a control token (whole, prefix, suffix or any 12-char window)', (!hasInteractive() || secrets.size > 0) && !printed.some(l => /#control=(?!<redacted>)/.test(l) || leaks(l)), hasInteractive() ? `${secrets.size} known token strings` : 'n/a: no control link on this checkout');
cur = null;
for (const x of sections) {
  if (x.status === 'n/a' && !ALLOW_NA) check(`section ${x.letter} (${x.title}) is n/a`, false, x.reason + ' (use --allow-na for old checkouts)');
  else if (x.status === 'ran' && x.pass + x.fail === 0) check(`section ${x.letter} (${x.title}) ran no check`, false);
}
console.log('\nSection  Status   PASS  FAIL  Title');
for (const x of sections) console.log(`${x.letter.padEnd(8)} ${x.status.padEnd(8)} ${String(x.pass).padStart(4)}  ${String(x.fail).padStart(4)}  ${x.title}`);
const nRan = sections.filter(x => x.status === 'ran').length, nChecks = sections.reduce((a, x) => a + x.pass + x.fail, 0);
if (failures) leakDiag();
console.log(failures ? `\n${failures} FAIL (${nRan}/${sections.length} sections ran)` : `\nall PASS (${nChecks} section checks, ${nRan}/${sections.length} sections)`); process.exit(failures ? 1 : 0);
