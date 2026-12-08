// Built-in demo: local test pages on 127.0.0.1:8788 and a ~60 s scenario (clicks, typing, a password field,
// a popup, an SPA route change, a CSP-blocked request, a 404, and a login page that is blocked from streaming).
import http from 'node:http';

const PORT = 8788, BASE = `http://127.0.0.1:${PORT}`;
const sleep = ms => new Promise(r => setTimeout(r, ms));
export const block = [BASE + '/test/login'];

const page = (body, script = '') => `<!doctype html><meta charset=utf-8><title>e2e.bot demo</title><body>${body}${script}`;
const PAGES = {
  '/test/a': page(`<h1>Test A</h1><div id=clock></div><button id=cnt>count: <span id=n>0</span></button>
<input id=t type=text placeholder=text><input id=p type=password placeholder=pw>
<a id=lnk href="/test/b">go b</a><button id=pop>popup</button><button id=spa>spa</button>`,
  `<script>setInterval(()=>clock.textContent=new Date().toISOString(),200);let c=0;cnt.onclick=()=>n.textContent=++c;
pop.onclick=()=>window.open('/test/a?popup=1');spa.onclick=()=>history.pushState({},'','/test/a#spa')</script>`),
  '/test/b': page('<h1>Test B</h1>', `<script>console.log('hello from b');setTimeout(()=>{throw new Error('boom b')},1000);fetch('/test/missing')</script>`),
  '/test/csp': page('<h1>CSP</h1>', '<script src="/test/csp.js"></script>'),
  '/test/clock': page('<div id=c style="font:700 90px monospace"></div>', '<script>setInterval(()=>c.textContent=Date.now()%100000,100)</script>'),
  '/test/login': page('<h1>Login</h1><input id=u type=text placeholder=user><input id=p type=password>'),
};
const CSPJS = `fetch('http://127.0.0.1:9998/x').then(()=>console.log('fetch ok')).catch(e=>console.log('fetch blocked',e.message));`;

let server = null;
export function start() {
  server = http.createServer((q, r) => {
    const u = q.url.split('?')[0];
    if (u === '/test/csp.js') return r.writeHead(200, { 'content-type': 'text/javascript' }).end(CSPJS);
    if (!PAGES[u]) return r.writeHead(404).end('not found');
    const h = { 'content-type': 'text/html' }; if (u === '/test/csp') h['content-security-policy'] = "default-src 'self'; connect-src 'self'";
    r.writeHead(200, h).end(PAGES[u]);
  });
  return new Promise((res, rej) => server.once('error', rej).listen(PORT, '127.0.0.1', res));
}
export function stop() { return new Promise(r => (server?.listening ? server.close(() => r()) : r())); }

export async function scenario(ctx, { durationMs = 60000 } = {}) {
  const t0 = Date.now();
  const p1 = await ctx.newPage(); await p1.goto(BASE + '/test/a');
  for (let i = 0; i < 2; i++) await (await ctx.newPage()).goto(BASE + '/test/clock');
  const login = await ctx.newPage(); await login.goto(BASE + '/test/login'); await login.fill('#u', 'demo-user');
  await p1.bringToFront(); await sleep(1500);
  for (let i = 0; i < 4; i++) { await p1.click('#cnt'); await sleep(500); }
  await p1.click('#t'); await p1.keyboard.type('hello', { delay: 100 }); await sleep(800);
  await p1.click('#p'); await p1.keyboard.type('not-a-secret', { delay: 100 }); await sleep(1000);
  await p1.click('#spa'); await sleep(1500);
  await Promise.all([ctx.waitForEvent('page'), p1.click('#pop')]); await sleep(3000);
  const p2 = await ctx.newPage(); await p2.goto(BASE + '/test/csp'); await sleep(3000);
  await p1.bringToFront(); await p1.click('#lnk'); await p1.waitForURL('**/test/b'); await sleep(5000);
  await sleep(Math.max(0, durationMs - (Date.now() - t0)));
}
