// Built-in demo: local test pages on 127.0.0.1 (any free port) and a ~60 s scenario (clicks, typing, a password field,
// a popup, an SPA route change, a CSP-blocked request, a 404, and a login page that is blocked from streaming).
import http from 'node:http';

let base = ''; // http://127.0.0.1:<port>, set by start()
const sleep = ms => new Promise(r => setTimeout(r, ms));
export const block = ['/test/login']; // the demo only visits its own pages

const page = (body, script = '') => `<!doctype html><meta charset=utf-8><title>e2ebot demo</title><body>${body}${script}`;
const PAGES = {
  '/test/a': page(`<h1>Test A</h1><div id=clock></div><button id=cnt>count: <span id=n>0</span></button>
<input id=t type=text placeholder=text><input id=p type=password placeholder=pw>
<a id=lnk href="/test/b">go b</a><button id=pop>popup</button><button id=spa>spa</button>`,
  `<script>setInterval(()=>clock.textContent=new Date().toISOString(),200);let c=0;cnt.onclick=()=>n.textContent=++c;
pop.onclick=()=>window.open('/test/a?popup=1');spa.onclick=()=>history.pushState({},'','/test/a#spa')</script>`),
  '/test/b': page('<h1>Test B</h1>', `<script>console.log('hello from b');setTimeout(()=>{throw new Error('boom b')},1000);fetch('/test/missing')</script>`),
  '/test/csp': page('<h1>CSP</h1>', '<script src="/test/csp.js"></script>'),
  '/test/clock': page('<div id=c style="font:700 90px monospace"></div>', '<script>setInterval(()=>c.textContent=Date.now()%100000,100)</script>'),
  // A toy human check: the checkbox only counts a trusted click after real mouse movement (a script's click fails).
  '/test/human': page(`<h1>Sign up</h1><form id=f><p><label>Name <input id=name required></label></p>
<p><label><input type=checkbox id=human> I am human</label></p><p><button id=go>Send</button></p></form><p id=res></p>`,
  `<script>let moves=0;addEventListener('mousemove',e=>{if(e.isTrusted)moves++});
human.addEventListener('click',e=>{if(!e.isTrusted||moves<5){e.preventDefault();res.textContent='Bot detected: '+(e.isTrusted?'no mouse movement':'untrusted click')}else res.textContent=''});
f.onsubmit=e=>{e.preventDefault();if(!human.checked){res.textContent='Check the box first';return}res.textContent='';const b=document.createElement('b');b.id='ok';b.textContent='Welcome, '+document.getElementById('name').value+'!';res.append(b);document.title='Welcome'}</script>`),
  '/test/login': page('<h1>Login</h1><input id=u type=text placeholder=user><input id=p type=password>'),
};
const CSPJS = `fetch('http://127.0.0.1:9998/x').then(()=>console.log('fetch ok')).catch(e=>console.log('fetch blocked',e.message));`;

let server = null;
/** Starts the demo pages on a free port; resolves their base URL. */
export function start() {
  server = http.createServer((q, r) => {
    const u = q.url.split('?')[0];
    if (u === '/test/csp.js') return r.writeHead(200, { 'content-type': 'text/javascript' }).end(CSPJS);
    if (!PAGES[u]) return r.writeHead(404).end('not found');
    const h = { 'content-type': 'text/html' }; if (u === '/test/csp') h['content-security-policy'] = "default-src 'self'; connect-src 'self'";
    r.writeHead(200, h).end(PAGES[u]);
  });
  return new Promise((res, rej) => server.once('error', rej).listen(0, '127.0.0.1', () => {
    base = `http://127.0.0.1:${server.address().port}`; res(base);
  }));
}
export function stop() {
  return new Promise(r => { if (!server?.listening) return r(); server.close(() => r()); server.closeAllConnections?.(); });
}

export async function scenario(ctx, { durationMs = 60000, interactive = false, live, firstPage, log = console.log } = {}) {
  if (!base) throw new Error('demo: start() first');
  const t0 = Date.now();
  const p1 = firstPage || await ctx.newPage(); await p1.goto(base + '/test/a');
  for (let i = 0; i < 2; i++) await (await ctx.newPage()).goto(base + '/test/clock');
  const login = await ctx.newPage(); await login.goto(base + '/test/login'); await login.fill('#u', 'demo-user');
  // The person may click in the dashboard during the scripted part (the demo is interactive by default): a step whose page
  // changed is skipped with one log line, never a timeout that ends the run.
  if (interactive) p1.setDefaultTimeout(8000);
  const alive = pg => { try { return !pg.isClosed() && (ctx.browser()?.isConnected() ?? true); } catch { return false; } };
  // Only for an interactive demo whose browser is still up; otherwise (--no-interactive, closed page, crash) the error ends the run as before.
  const step = async (name, pg, fn) => { try { await fn(); } catch (e) { if (!interactive || !alive(pg) || /crash|closed|disconnected/i.test(e?.message || '')) throw e; log(`[e2ebot] demo: step ${name} skipped, page changed by the person`); } };
  await p1.bringToFront(); await sleep(1500);
  await step('counter', p1, async () => { for (let i = 0; i < 4; i++) { await p1.click('#cnt'); await sleep(500); } });
  await step('text', p1, async () => { await p1.click('#t'); await p1.keyboard.type('hello', { delay: 100 }); await sleep(800); });
  await step('password', p1, async () => { await p1.click('#p'); await p1.keyboard.type('not-a-secret', { delay: 100 }); await sleep(1000); });
  await step('spa', p1, async () => { await p1.click('#spa'); await sleep(1500); });
  await step('popup', p1, async () => { const pop = ctx.waitForEvent('page', { timeout: 8000 }); pop.catch(() => {}); await p1.click('#pop'); await pop; await sleep(3000); });
  const p2 = await ctx.newPage();
  await step('csp', p2, async () => { await p2.goto(base + '/test/csp'); await sleep(3000); });
  await step('link', p1, async () => { await p1.bringToFront(); await p1.click('#lnk'); await p1.waitForURL('**/test/b'); await sleep(5000); });
  await sleep(Math.max(0, durationMs - (Date.now() - t0)));
  // Hub mode: with no e2ebot UI (log-only) nobody can take over, so the 5 minute wait is skipped.
  const logOnly = () => live?.transport === 'hub' && live.hub.state === 'log-only';
  if (!interactive) return;
  // Subscribe to the state BEFORE the setup, check it again after subscribing: a stop during the setup is never missed.
  let off, h, stopped = false, wake; const gone = new Promise(r => { wake = r; });
  off = live?.onState?.(st => { if (st === 'log-only') { stopped = true; wake('skip'); } });
  try {
    if (stopped || logOnly()) return log('[e2ebot] demo: human check skipped (no e2ebot UI)');
    // The bot tries the human check itself (and fails), then waits up to 5 minutes for a person to pass it.
    h = await ctx.newPage(); await h.goto(base + '/test/human');
    await step('human check', h, async () => { await h.fill('#name', 'bot'); await h.click('#human'); await h.click('#go'); });
    if (stopped || logOnly()) return log('[e2ebot] demo: human check skipped (no e2ebot UI)');
    log('[e2ebot] demo: take control of the "Sign up" tab in the dashboard and pass the human check (5 min)');
    const ok = await Promise.race([h.locator('#ok').waitFor({ timeout: 300000 }).then(() => true, () => false), gone]); // a stop (log-only) aborts the wait
    if (ok === 'skip') return log('[e2ebot] demo: human check skipped (no e2ebot UI)');
    log('[e2ebot] demo: human check ' + (ok ? 'passed' : 'not passed'));
    if (ok) await sleep(5000); // leave the welcome page on screen for a moment
  } finally { off?.(); if (stopped) await h?.close().catch(() => {}); } // the losing wait ends with its page
}
