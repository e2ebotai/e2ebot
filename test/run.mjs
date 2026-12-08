// Test suite: node test/run.mjs (headless Chromium; never opens a dashboard).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import WebSocket from 'ws';
import { createLive, attachLive, liveView, launchChromium, blockMatcher, cleanUrl, parsePort, parseOrigins, envOptions, splitList } from '../src/index.mjs';

process.env.E2E_BOT_OPEN = '0';
const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const BIN = path.join(ROOT, 'bin/e2e.bot.mjs');
const ORIGIN = 'https://e2e.bot';
const sleep = ms => new Promise(r => setTimeout(r, ms));
const until = async (fn, ms = 8000, what = 'condition') => { const t = Date.now(); while (Date.now() - t < ms) { if (await fn()) return; await sleep(50); } throw new Error('timeout: ' + what); };

// ---- local site --------------------------------------------------------------------------------------------------
let site, BASE;
const html = (b, s = '') => `<!doctype html><meta charset=utf-8><title>t</title><body>${b}${s}`;
const PAGES = {
  '/ok': html('<h1>ok</h1><div id=c></div>', '<script>setInterval(()=>c.textContent=Date.now(),50)</script>'),
  '/other': html('<h1>other</h1><div id=c></div>', '<script>setInterval(()=>c.textContent=Date.now(),50)</script>'),
  '/login': html('<h1>login</h1><input id=u><div id=c></div>', '<script>console.log("SECRET-LOGIN-LOG");setInterval(()=>c.textContent=Date.now(),50)</script>'),
  '/Login': html('<h1>Login caps</h1>'),
  '/host': html('<h1>host</h1><div id=c></div><iframe id=f src="/ok"></iframe>', '<script>setInterval(()=>c.textContent=Date.now(),50)</script>'),
  '/form': html(`<input id=t type=text><input id=p type=password><input id=tok name=api_token type=text>
<input id=otp autocomplete=one-time-code><input id=sp type=password><button id=show onclick="sp.type='text'">show</button>`),
};
before(async () => {
  site = http.createServer((q, r) => {
    const u = q.url.split('?')[0];
    if (u === '/redirect') return r.writeHead(302, { location: '/login' }).end();
    if (!PAGES[u]) return r.writeHead(404).end('nf');
    r.writeHead(200, { 'content-type': 'text/html' }).end(PAGES[u]);
  });
  await new Promise(r => site.listen(0, '127.0.0.1', r));
  BASE = `http://127.0.0.1:${site.address().port}`;
});
after(() => site.close());

// ---- viewer ------------------------------------------------------------------------------------------------------
function viewer(port, origin = ORIGIN) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/live`, { origin });
  const v = { ws, msgs: [], frames: new Map(), closeCode: null, status: null };
  ws.on('message', (d, bin) => {
    if (bin) { const n = d.readUInt16BE(1); const id = d.subarray(3, 3 + n).toString(); v.frames.set(id, (v.frames.get(id) || 0) + 1); }
    else v.msgs.push(JSON.parse(d.toString()));
  });
  ws.on('close', c => { v.closeCode = c; });
  ws.on('error', e => { const m = /Unexpected server response: (\d+)/.exec(e.message); if (m) v.status = +m[1]; });
  v.open = () => new Promise((res, rej) => { ws.once('open', res); ws.once('close', () => rej(new Error('closed ' + v.status))); });
  v.text = () => JSON.stringify(v.msgs);
  v.eventsOf = id => v.msgs.filter(m => m.type === 'event' && m.tabId === id).map(m => m.ev);
  return v;
}

let browser;
before(async () => { browser = await launchChromium(); });
after(async () => { await browser?.close(); });

async function setup(opts = {}) {
  const live = createLive({ port: 0 }); await live.listen();
  const v = viewer(live.port); await v.open();
  const ctx = await browser.newContext();
  const att = await attachLive(ctx, { live, ...opts });
  return { live, v, ctx, att, async done() { await att.detach(); await ctx.close(); await live.close(); } };
}

// ---- units -------------------------------------------------------------------------------------------------------
test('blockMatcher: prefixes, paths, case, normalisation, regexp, function', () => {
  const m = blockMatcher(['https://Login.Example.com', '/auth/', /secret/, u => u.endsWith('.pdf')]);
  assert.ok(m('https://login.example.com/x'));
  assert.ok(m('https://LOGIN.example.com:443/'));
  assert.ok(m('https://user:pw@login.example.com/'));
  assert.ok(m('http://other.test/AUTH/login'));
  assert.ok(m('https://a.test/x/../auth/'));
  assert.ok(m('https://a.test/secret'));
  assert.ok(m('https://a.test/f.pdf'));
  assert.ok(!m('https://example.com/'));
  assert.ok(!m('https://a.test/authors'));
  assert.ok(!m(''));
  assert.ok(blockMatcher([() => { throw new Error('x'); }])('https://a.test/'), 'throwing rule blocks');
  assert.ok(!blockMatcher([])('https://a.test/'));
});

test('cleanUrl redacts query, token fragments and credentials', () => {
  assert.equal(cleanUrl('https://u:p@a.test/x?code=1#access_token=2'), 'https://a.test/x?…#…');
  assert.equal(cleanUrl('https://a.test/x#section'), 'https://a.test/x#section');
  assert.equal(cleanUrl('https://a.test/x?q=1', true), 'https://a.test/x?q=1');
  assert.equal(cleanUrl('not a url?x=1'), 'not a url?…');
});

test('parsePort, parseOrigins, envOptions, splitList', () => {
  assert.equal(parsePort('0'), 0); assert.equal(parsePort(undefined), 8787); assert.equal(parsePort('65535'), 65535);
  for (const bad of ['-1', '65536', '1.5', 'abc']) assert.throws(() => parsePort(bad));
  assert.deepEqual(parseOrigins('https://a.test/x/, http://b.test:8080'), ['https://a.test', 'http://b.test:8080']);
  assert.throws(() => parseOrigins('ftp://a.test')); assert.throws(() => parseOrigins(''));
  assert.deepEqual(splitList(' a, ,b '), ['a', 'b']);
  const e = envOptions({ E2E_BOT_PORT: '9000', E2E_BOT_BLOCK: '/login,/mfa', E2E_BOT_VALUES: '1', CI: 'true' });
  assert.deepEqual(e, { port: 9000, block: ['/login', '/mfa'], values: true, open: false });
  assert.equal(envOptions({ CI: '1', E2E_BOT_OPEN: '1' }).open, true);
  assert.throws(() => envOptions({ E2E_BOT_PORT: 'x' }));
});

// ---- live server -------------------------------------------------------------------------------------------------
test('live server: origin/host checks, port 0, dashboardUrl, close 1001, EADDRINUSE', async () => {
  const live = createLive({ port: 0 }); const port = await live.listen();
  assert.ok(port > 0); assert.equal(live.port, port); assert.equal(live.dashboardUrl, `${ORIGIN}/?port=${port}`);
  const bad = viewer(port, 'https://evil.test'); await assert.rejects(bad.open()); assert.equal(bad.status, 403);
  const status = ws => new Promise(r => ws.on('error', e => r(e.message)));
  assert.match(await status(new WebSocket(`ws://127.0.0.1:${port}/live`)), /403/);
  assert.match(await status(new WebSocket(`ws://127.0.0.1:${port}/live`, { origin: ORIGIN, headers: { host: 'evil.test:' + port } })), /403/);
  const v = viewer(port); await v.open();
  assert.equal(await live.waitViewer(100), true);
  const other = createLive({ port }); await assert.rejects(other.listen(), /in use/); await other.close();
  live.update('tabX', { url: 'u' }); live.closeTab('tabX'); live.update('tabX', { url: 'again' });
  await until(() => v.msgs.some(m => m.type === 'closed'));
  await live.close();
  await until(() => v.closeCode !== null, 3000, 'socket close');
  assert.equal(v.closeCode, 1001);
  assert.ok(!v.msgs.some(m => m.type === 'tab' && m.tab.url === 'again'), 'closed tab not resurrected');
  assert.equal(createLive({ port: 8787 }).dashboardUrl, ORIGIN + '/');
  const a = createLive({ port: 9001, origins: 'https://dash.test' }); assert.equal(a.dashboardUrl, 'https://dash.test/?port=9001');
});

test('live server: JSONL log written once per message, mode 600', async () => {
  const f = path.join(os.tmpdir(), `e2e-bot-test-${process.pid}.jsonl`);
  const live = createLive({ port: 0, logFile: f }); await live.listen();
  const v1 = viewer(live.port); await v1.open(); const v2 = viewer(live.port); await v2.open();
  live.event('t1', { type: 'x' }); await sleep(100); await live.close();
  const lines = fs.readFileSync(f, 'utf8').trim().split('\n').map(l => JSON.parse(l));
  assert.equal(lines.filter(l => l.type === 'event').length, 1);
  assert.equal(fs.statSync(f).mode & 0o777, 0o600); fs.unlinkSync(f);
});

// ---- streaming and blocking --------------------------------------------------------------------------------------
test('streams frames and events; tab ids are unique; close removes the tab', async () => {
  const s = await setup();
  const p1 = await s.ctx.newPage(); await p1.goto(BASE + '/ok');
  const p2 = await s.ctx.newPage(); await p2.goto(BASE + '/other');
  const [a, b] = [s.att.tabIdOf(p1), s.att.tabIdOf(p2)];
  assert.notEqual(a, b);
  await until(() => s.v.frames.get(a) > 2 && s.v.frames.get(b) > 2, 8000, 'frames');
  await p2.close();
  await until(() => s.v.msgs.some(m => m.type === 'closed' && m.tabId === b));
  const p3 = await s.ctx.newPage(); assert.ok(![a, b].includes(s.att.tabIdOf(p3)), 'id not reused');
  await s.done();
});

async function assertBlockedOnly(s, id, ms = 1500) {
  const f0 = s.v.frames.get(id) || 0; const e0 = s.v.eventsOf(id).length;
  await sleep(ms);
  assert.equal(s.v.frames.get(id) || 0, f0, 'no frames while blocked');
  assert.equal(s.v.eventsOf(id).length, e0, 'no events while blocked');
}

test('blocked page: no frames, no events, no URL; unblocks after leaving', async () => {
  const s = await setup({ block: [BASE + '/login'] });
  const p = await s.ctx.newPage(); await p.goto(BASE + '/ok'); const id = s.att.tabIdOf(p);
  await until(() => s.v.frames.get(id) > 0, 8000, 'first frames');
  await p.goto(BASE + '/login'); await p.fill('#u', 'someone');
  assert.ok(s.v.msgs.some(m => m.type === 'blocked' && m.tabId === id));
  await assertBlockedOnly(s, id);
  assert.ok(!s.v.text().includes('/login') && !s.v.text().includes('SECRET-LOGIN-LOG'), 'login URL/log never sent');
  await p.goto(BASE + '/ok');
  await until(() => s.v.msgs.some(m => m.type === 'tab' && m.tab.tabId === id && m.tab.status === 'open'));
  const f = s.v.frames.get(id) || 0; await until(() => (s.v.frames.get(id) || 0) > f, 8000, 'frames after unblock');
  await s.done();
});

test('blocked: redirect into blocked URL, case-insensitive rule, path rule', async () => {
  const s = await setup({ block: [BASE.toUpperCase().replace('HTTP', 'http') + '/LOGIN', '/Login'] });
  const p = await s.ctx.newPage(); await p.goto(BASE + '/redirect'); const id = s.att.tabIdOf(p);
  assert.ok(s.v.msgs.some(m => m.type === 'blocked' && m.tabId === id));
  await assertBlockedOnly(s, id, 1000);
  assert.ok(!s.v.text().includes('/login'));
  await s.done();
});

test('blocked: iframe on a blocked URL blocks the whole tab', async () => {
  const s = await setup({ block: [BASE + '/login'] });
  const p = await s.ctx.newPage(); await p.goto(BASE + '/host'); const id = s.att.tabIdOf(p);
  await until(() => s.v.frames.get(id) > 0, 8000, 'host frames');
  await p.evaluate(() => { document.getElementById('f').src = '/login'; });
  await until(() => s.v.msgs.some(m => m.type === 'blocked' && m.tabId === id), 5000, 'iframe block');
  await assertBlockedOnly(s, id);
  await p.evaluate(() => { document.getElementById('f').src = '/ok'; });
  await until(() => s.v.msgs.some(m => m.type === 'tab' && m.tab.tabId === id && m.tab.status === 'open' && s.v.msgs.indexOf(m) > s.v.msgs.findIndex(x => x.type === 'blocked')), 5000, 'unblock');
  assert.ok(!s.v.text().includes('SECRET-LOGIN-LOG'));
  await s.done();
});

test('blocked: page already on a blocked URL before attach', async () => {
  const live = createLive({ port: 0 }); await live.listen(); const v = viewer(live.port); await v.open();
  const ctx = await browser.newContext(); const p = await ctx.newPage(); await p.goto(BASE + '/login');
  const att = await attachLive(ctx, { live, block: ['/login'] }); const id = att.tabIdOf(p);
  await sleep(1500);
  assert.equal(v.frames.get(id) || 0, 0); assert.ok(!v.text().includes('/login'));
  await att.detach(); await ctx.close(); await live.close();
});

// ---- events: masking, values, URLs -------------------------------------------------------------------------------
test('field values: secrets masked in page, others dropped unless values', async () => {
  for (const values of [false, true]) {
    const s = await setup({ values });
    const p = await s.ctx.newPage(); await p.goto(BASE + '/form?session=abc#id_token=zzz'); const id = s.att.tabIdOf(p);
    await p.fill('#t', 'plain-text-value'); await p.fill('#p', 'pw-SECRET-1'); await p.fill('#tok', 'tok-SECRET-2');
    await p.fill('#otp', '123987'); await p.click('#show'); await p.fill('#sp', 'shown-SECRET-3');
    await sleep(500);
    const t = s.v.text();
    for (const secret of ['pw-SECRET-1', 'tok-SECRET-2', '123987', 'shown-SECRET-3', 'session=abc', 'id_token=zzz']) assert.ok(!t.includes(secret), `${secret} leaked (values=${values})`);
    assert.equal(t.includes('plain-text-value'), values, 'plain value only with values');
    assert.ok(s.v.eventsOf(id).some(e => e.masked), 'masked marker present');
    assert.ok(t.includes('/form?…'), 'query redacted');
    await s.done();
  }
});

test('fullUrls keeps query strings', async () => {
  const s = await setup({ fullUrls: true });
  const p = await s.ctx.newPage(); await p.goto(BASE + '/ok?q=keep');
  await until(() => s.v.text().includes('/ok?q=keep'));
  await s.done();
});

// ---- attach lifecycle --------------------------------------------------------------------------------------------
test('detach stops streaming and closes tabs; re-attach works; double attach throws', async () => {
  const live = createLive({ port: 0 }); await live.listen(); const v = viewer(live.port); await v.open();
  const ctx = await browser.newContext();
  const att = await attachLive(ctx, { live });
  await assert.rejects(attachLive(ctx, { live }), /already attached/);
  const p = await ctx.newPage(); await p.goto(BASE + '/ok'); const id = att.tabIdOf(p);
  await until(() => v.frames.get(id) > 0);
  await att.detach();
  assert.ok(v.msgs.some(m => m.type === 'closed' && m.tabId === id) || (await until(() => v.msgs.some(m => m.type === 'closed' && m.tabId === id)), true));
  const f = v.frames.get(id); const n = v.msgs.length; await sleep(800);
  assert.equal(v.frames.get(id), f); await p.click('h1');
  assert.ok(!v.msgs.slice(n).some(m => m.tabId === id), 'nothing after detach');
  const att2 = await attachLive(ctx, { live }); const id2 = att2.tabIdOf(p);
  assert.notEqual(id2, id);
  await until(() => v.frames.get(id2) > 0, 8000, 're-attached frames');
  await att2.detach(); await ctx.close(); await live.close();
});

test('liveView: attach, second context, close', async () => {
  const view = await liveView(null, { port: 0, open: false, log: () => {} });
  const v = viewer(view.live.port); await v.open();
  const c1 = await browser.newContext(); const c2 = await browser.newContext();
  await view.attach(c1); await view.attach(c2);
  await (await c1.newPage()).goto(BASE + '/ok'); await (await c2.newPage()).goto(BASE + '/other');
  await until(() => v.frames.size >= 2, 8000, 'two tabs');
  await view.close(); await until(() => v.closeCode === 1001);
  await c1.close(); await c2.close();
});

// ---- CLI ---------------------------------------------------------------------------------------------------------
// Async: the test process serves BASE, so a blocking spawnSync would hang the child's page loads.
function exec(args, { env = {}, cwd, timeout = 120000 } = {}) {
  return new Promise(res => {
    const ch = spawn(process.execPath, args, { cwd, env: { ...process.env, E2E_BOT_OPEN: '0', ...env } });
    let stdout = '', stderr = ''; ch.stdout.on('data', d => { stdout += d; }); ch.stderr.on('data', d => { stderr += d; });
    const t = setTimeout(() => ch.kill('SIGKILL'), timeout);
    ch.on('exit', status => { clearTimeout(t); res({ status, stdout, stderr }); });
  });
}
const cli = (args, env = {}) => exec([BIN, ...args], { env });

test('CLI: help, version, errors', async () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  let r = await cli(['--help']); assert.equal(r.status, 0); assert.match(r.stdout, /Usage:/);
  r = await cli(['-v']); assert.equal(r.status, 0); assert.equal(r.stdout.trim(), pkg.version);
  r = await cli([]); assert.equal(r.status, 2);
  for (const [args, re] of [[['nope'], /unknown command/], [['demo', '--bogus'], /unknown option/], [['demo', 'x'], /no arguments/],
    [['open'], /at least one URL/], [['open', 'not a url'], /not a URL/], [['run'], /needs a script/], [['run', 'missing.mjs'], /script not found/],
    [['demo', '--port', '70000'], /invalid port/], [['demo', '--port'], /needs a value/], [['demo', '--no-open=1'], /unknown option/]]) {
    r = await cli(args); assert.equal(r.status, 2, args.join(' ')); assert.match(r.stderr, re);
  }
  r = await cli(['demo'], { E2E_BOT_PORT: 'abc' }); assert.equal(r.status, 2); assert.match(r.stderr, /invalid port/);
});

test('CLI run: script gets args (including option-like ones) and exits 0', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-bot-run-'));
  const script = path.join(dir, 's.mjs');
  fs.writeFileSync(script, `export default async ({ page, args, live }) => { await page.goto(${JSON.stringify(BASE + '/ok')}); console.log('ARGS=' + JSON.stringify(args) + ' PORT=' + live.port); };`);
  const r = await cli(['run', '--port', '0', script, '--block', 'x', '--', 'y']);
  const noDefault = path.join(dir, 'n.mjs'); fs.writeFileSync(noDefault, 'export const x = 1;');
  const bad = await cli(['run', '--port', '0', noDefault]);
  fs.rmSync(dir, { recursive: true });
  assert.equal(bad.status, 1); assert.match(bad.stderr, /default/);
  assert.equal(r.status, 0, r.stderr); assert.match(r.stdout, /ARGS=\["--block","x","--","y"\]/); assert.doesNotMatch(r.stdout, /PORT=8787/);
});

test('CLI demo: streams, keeps the login tab dark, SIGINT closes sockets with 1001 and exits 130', async () => {
  // Port 0 keeps clear of a user's runner on 8787. The demo pages use 8788: skip if taken.
  const busy = await new Promise(r => { const s = http.createServer().once('error', () => r(true)).listen(8788, '127.0.0.1', () => s.close(() => r(false))); });
  if (busy) return void console.log('# skip demo: 127.0.0.1:8788 in use');
  const ch = spawn(process.execPath, [BIN, 'demo', '--port', '0', '--no-open'], { env: { ...process.env } });
  let out = ''; ch.stdout.on('data', d => { out += d; }); ch.stderr.on('data', d => { out += d; });
  await until(() => /ws:\/\/127\.0\.0\.1:(\d+)\/live/.test(out), 30000, 'live server');
  const port = +out.match(/ws:\/\/127\.0\.0\.1:(\d+)\/live/)[1];
  const v = viewer(port); await v.open();
  await until(() => v.msgs.some(m => m.type === 'blocked'), 20000, 'login tab blocked');
  await sleep(3000);
  const loginId = v.msgs.find(m => m.type === 'blocked').tabId;
  const t = v.text();
  assert.ok(!t.includes('/test/login') && !t.includes('demo-user'), 'login page never streamed');
  assert.ok(!t.includes('not-a-secret'), 'password masked even with values');
  assert.equal(v.frames.get(loginId) || 0, 0);
  assert.ok([...v.frames.values()].reduce((a, b) => a + b, 0) > 10, 'frames streamed');
  const code = new Promise(r => ch.on('exit', c => r(c)));
  ch.kill('SIGINT');
  assert.equal(await code, 130, out.slice(-500));
  await until(() => v.closeCode !== null, 3000); assert.equal(v.closeCode, 1001);
});

// ---- Playwright Test fixture -------------------------------------------------------------------------------------
test('fixture: worker 0 streams, other workers warn; disabled with E2E_BOT=0', async () => {
  const dir = fs.mkdtempSync(path.join(ROOT, 'test/.tmp-'));
  try {
    fs.writeFileSync(path.join(dir, 'playwright.config.mjs'), `export default { testDir: '.', reporter: 'line', use: { e2eBot: { port: 0, open: false } } };`);
    const spec = i => `import { test, expect } from 'e2e.bot/test';
test('t${i}', async ({ page, e2eBotLive }) => { await page.goto(${JSON.stringify(BASE + '/ok')}); await page.waitForTimeout(300);
  console.log('W' + test.info().parallelIndex + '=' + (e2eBotLive ? 'live:' + e2eBotLive.live.port : 'off')); expect(1).toBe(1); });`;
    for (const i of [1, 2]) fs.writeFileSync(path.join(dir, `t${i}.spec.mjs`), spec(i));
    const pw = path.join(ROOT, 'node_modules/@playwright/test/cli.js');
    const run = (workers, env = {}) => exec([pw, 'test', '-c', dir, `--workers=${workers}`, '--fully-parallel'], { cwd: dir, env: { CI: '', ...env } });
    let r = await run(1); assert.equal(r.status, 0, r.stdout + r.stderr); assert.equal((r.stdout.match(/W0=live:\d+/g) || []).length, 2, r.stdout);
    r = await run(2); assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /W0=live/); assert.match(r.stdout, /W1=off/); assert.match(r.stdout, /not streamed/);
    r = await run(1, { E2E_BOT: '0' }); assert.equal(r.status, 0); assert.match(r.stdout, /W0=off/);
    r = await run(1, { CI: '1' }); assert.match(r.stdout, /W0=off/);
    r = await run(1, { CI: '1', E2E_BOT: '1' }); assert.match(r.stdout, /W0=live/);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

// ---- dashboard ---------------------------------------------------------------------------------------------------
test('dashboard: English default, Portuguese locale, ?port=, cards, closed cards removed, no console errors', async () => {
  const types = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css' };
  const dash = http.createServer((q, r) => {
    const p = q.url.split('?')[0]; const f = path.join(ROOT, 'site', p === '/' ? 'index.html' : path.basename(p));
    if (!fs.existsSync(f)) return r.writeHead(404).end();
    const csp = fs.readFileSync(path.join(ROOT, 'site/_headers'), 'utf8').match(/Content-Security-Policy: (.*)/)[1];
    r.writeHead(200, { 'content-type': types[path.extname(f)], 'content-security-policy': csp }).end(fs.readFileSync(f));
  });
  await new Promise(r => dash.listen(0, '127.0.0.1', r)); const DASH = `http://127.0.0.1:${dash.address().port}`;
  try {
    // No bot on this port: empty state, English.
    const freePort = await new Promise(r => { const s = http.createServer().listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => r(p)); }); });
    for (const [locale, lang, idle] of [['en-US', 'en', 'No bot running'], ['pt-BR', 'pt', 'Nenhum bot rodando']]) {
      const ctx = await browser.newContext({ locale }); const pg = await ctx.newPage(); const errs = [];
      pg.on('console', m => { if (m.type() === 'error' && !/ERR_CONNECTION_REFUSED|WebSocket connection/.test(m.text())) errs.push(m.text()); });
      pg.on('pageerror', e => errs.push(e.message));
      await pg.goto(`${DASH}/?port=${freePort}`);
      await pg.waitForFunction(() => document.body.dataset.state === 'idle', null, { timeout: 10000 });
      assert.equal(await pg.evaluate(() => document.documentElement.lang), lang);
      const txt = await pg.evaluate(() => document.body.innerText);
      assert.ok(txt.includes(idle), txt);
      assert.ok(txt.includes(`npx e2e.bot demo --port ${freePort}`), 'run command carries the port');
      assert.ok(txt.includes(`127.0.0.1:${freePort}`), 'idle text carries the port');
      if (lang === 'en') assert.ok(!/[ãçõ]/.test(txt), 'no Portuguese in English UI');
      else assert.ok(txt.includes('Esperando o bot em 127.0.0.1:' + freePort), 'pt idle text');
      assert.deepEqual(errs, []);
      await ctx.close();
    }
    // Live: cards and frames, blocked, closed card goes away, socket close -> empty state.
    const live = createLive({ port: 0, origins: DASH }); await live.listen();
    const ctx = await browser.newContext({ locale: 'en-US' }); const pg = await ctx.newPage(); const errs = [];
    pg.on('console', m => { if (m.type() === 'error') errs.push(m.text()); }); pg.on('pageerror', e => errs.push(e.message));
    await pg.goto(`${DASH}/?port=${live.port}`);
    await pg.waitForFunction(() => document.body.dataset.state === 'live');
    const bctx = await browser.newContext(); const att = await attachLive(bctx, { live, block: ['/login'] });
    const a = await bctx.newPage(); await a.goto(BASE + '/ok'); const b = await bctx.newPage(); await b.goto(BASE + '/login');
    live.event(att.tabIdOf(a), { type: 'weird', ts: 'not-a-date' });
    await pg.waitForFunction(() => document.querySelectorAll('.card').length === 2 && document.querySelector('.card:not(.noframe) canvas'), null, { timeout: 10000 });
    assert.equal(await pg.evaluate(() => document.querySelectorAll('.card.blocked').length), 1);
    assert.match(await pg.evaluate(() => document.querySelector('.card.blocked h2').textContent), /blocked/);
    assert.ok((await pg.evaluate(() => document.body.innerText)).includes('--:--:--.--- weird'), 'bad ts guarded');
    await a.close();
    await pg.waitForFunction(() => document.querySelectorAll('.card.closed').length === 1);
    await pg.waitForFunction(() => document.querySelectorAll('.card').length === 1, null, { timeout: 6000 });
    await att.detach(); await bctx.close(); await live.close();
    await pg.waitForFunction(() => document.querySelectorAll('.card').length === 0 && document.body.dataset.state !== 'live');
    assert.deepEqual(errs.filter(e => !/ERR_CONNECTION_REFUSED|WebSocket connection/.test(e)), []);
    await ctx.close();
  } finally { dash.close(); }
});
