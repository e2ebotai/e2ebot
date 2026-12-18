// Test suite: node test/run.mjs (headless Chromium; never opens a dashboard).
import { test, before, after, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, execFileSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import WebSocket, { WebSocketServer } from 'ws';
import { parseInput, issuedInEpoch } from '../src/run-control.mjs';
import net from 'node:net';
import { EventEmitter, getEventListeners } from 'node:events';
import { startHub, readHubInfo, readStopped, readStoppedStrict, HubBusyError, HUB_PORT, HUB_PROTO } from '../src/hub.mjs';
import { parseUiInput, checkRelayInput } from '../src/relay-input.mjs';
import { connectHub, HubProtoError, authMac, clientAuth, checkAuth, serverProof, selectProto } from '../src/hub-auth.mjs';
import { lockName, hubNodeOk, acquireHubLock } from '../src/hub-lock.mjs';
import { writePrivateJson, readPrivateJson, trustedDir } from '../src/state-files.mjs';
import crypto from 'node:crypto';
import { defaultLabel, cleanLabel } from '../src/state-files.mjs';
import { createHubClient, cutJson } from '../src/hub-client.mjs';
import { createControl } from '../src/run-control.mjs';
import { createRunState } from '../src/run-state.mjs';
import * as demoMod from '../demo/demo.mjs';
import { fixtures as e2eFixtures } from '../src/test.mjs';
import { attachLive, liveView, launchChromium, launchPersistentChromium, blockMatcher, cleanUrl, parsePort, envOptions, mergeOptions, splitList } from '../src/index.mjs';

process.env.E2EBOT_OPEN = '0';
delete process.env.E2EBOT_GROUP; // an inherited group would win over groupKey; colors 8 sets it itself
const STATE = fs.mkdtempSync(path.join(os.tmpdir(), 'e2ebot-state-')); process.env.E2EBOT_STATE_DIR = STATE; // never the real ~/.e2ebot
const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const BIN = path.join(ROOT, 'bin/e2ebot.mjs');
const sleep = ms => new Promise(r => setTimeout(r, ms));
const until = async (fn, ms = 8000, what = 'condition') => { const t = Date.now(); while (Date.now() - t < ms) { if (await fn()) return; await sleep(50); } throw new Error('timeout: ' + what); };

// ---- local site --------------------------------------------------------------------------------------------------
let site, BASE; const hits = {};
const html = (b, s = '') => `<!doctype html><meta charset=utf-8><title>t</title><body>${b}${s}`;
const PAGES = {
  '/ok': html('<h1>ok</h1><div id=c></div>', '<script>setInterval(()=>c.textContent=Date.now(),50)</script>'),
  '/other': html('<h1>other</h1><div id=c></div>', '<script>setInterval(()=>c.textContent=Date.now(),50)</script>'),
  '/login': html('<h1>login</h1><input id=u><div id=c></div>', '<script>console.log("SECRET-LOGIN-LOG");setInterval(()=>c.textContent=Date.now(),50)</script>'),
  '/Login': html('<h1>Login caps</h1>'),
  '/host': html('<h1>host</h1><div id=c></div><iframe id=f src="/ok"></iframe>', '<script>setInterval(()=>c.textContent=Date.now(),50)</script>'),
  '/form': html(`<input id=t type=text><input id=u1><input id=u2><input id=p type=password><input id=tok name=api_token type=text>
<input id=otp autocomplete=one-time-code><input id=sp type=password><button id=show onclick="sp.type='text'">show</button>
<input id=pinc name=pinCode><input id=ph placeholder="Access token">
<label for=lab>Access token</label><input id=lab><span id=lbl3>${'help '.repeat(120)}</span><span id=lbl4>Access token</span><input id=al2 aria-labelledby="lbl3 lbl4"><span id=lbl2>One-time code</span><input id=al aria-labelledby=lbl2>`),
  '/titled': '<!doctype html><title>t</title><script>document.title = "Go " + location.origin + "/next?sid=t-SECRET-8 or " + location.origin + "/secret-login/x or about:blank?sid=t-SECRET-9 (" + location.origin + "/secret-login). blob:" + location.origin + "/secret-login/z"</script>',
  '/login-host': html('<h1>login host</h1><iframe id=f src="/login"></iframe>'),
  '/input': html(`<form id=f onsubmit="event.preventDefault();document.title='submitted:'+t.value"><input id=t style="position:absolute;left:20px;top:20px;width:300px;height:40px">
<input type=checkbox id=cb style="position:absolute;left:400px;top:300px;width:40px;height:40px"></form>`, `<script>cb.addEventListener('click',e=>{window.trusted=e.isTrusted})</script>`),
  '/static': html('<h1 style="font-size:80px">static</h1>'),
};
before(async () => {
  site = http.createServer((q, r) => {
    const u = q.url.split('?')[0]; hits[u] = (hits[u] || 0) + 1;
    if (u === '/redirect') return r.writeHead(302, { location: '/login' }).end();
    if (u === '/nocontent') return r.writeHead(204).end();
    if (u === '/sso-redirect') return r.writeHead(302, { location: '/slow-ok' }).end();
    if (u === '/redirect-slow-login') return r.writeHead(302, { location: '/slow-login' }).end();
    if (u === '/slow-ok') return void setTimeout(() => { if (!r.destroyed) r.writeHead(200, { 'content-type': 'text/html' }).end(html('<h1>slow ok</h1>')); }, 2000);
    if (u === '/slow-login') return void setTimeout(() => { if (!r.destroyed) r.writeHead(200, { 'content-type': 'text/html' }).end(html('slow')); }, 2500);
    if (!PAGES[u]) return r.writeHead(404).end('nf');
    r.writeHead(200, { 'content-type': 'text/html' }).end(PAGES[u]);
  });
  await new Promise(r => site.listen(0, '127.0.0.1', r));
  BASE = `http://127.0.0.1:${site.address().port}`;
});
after(() => site.close());

// ---- viewer ------------------------------------------------------------------------------------------------------
// A run on a real hub and a /ui socket on it. `v` keeps the fields of the old per-run viewer (msgs with `type`, frames, last, seq),
// so the test bodies read the same. `live: null` means the only run on the hub (a CLI run). Hub helpers (hubDir, fakeUi, clientOn) are defined further down.
const DIRECTORY = new Set(['runs', 'run-added', 'run-removed']);
async function hubEnv() {
  const dir = hubDir(), hub = await startHub({ dir, port: 0, authMs: 10000, pingMs: 60000 }), views = new Set();
  return { dir, hub, views, async close() { for (const x of views) x.ws.terminate(); await hub.close(); fs.rmSync(dir, { recursive: true, force: true }); } };
}
async function viewer(env, live, o = {}) {
  const frames = new Map(), last = new Map(), seq = new Map(), eps = new Map(); const mapped = new WeakMap(); let u, found = null;
  const id = () => { // the hub's id of this run: from the directory the viewer got
    if (found) return found;
    for (const m of u?.msgs || []) { const r = m.t === 'run-added' ? m : m.t === 'runs' ? m.list.find(x => !live || x.runId === live.runId) : null; if (r && (!live || r.runId === live.runId)) return (found = r.run); }
    return null;
  };
  u = await fakeUi(env.hub, env.dir, { ...o, onFrame: (run, tab, ep, sq, jpeg) => {
    if (!run || run !== id()) return;
    frames.set(tab, (frames.get(tab) || 0) + 1); last.set(tab, jpeg); eps.set(tab, ep);
    if (sq) seq.set(tab, sq); // a view-only run sends no seq (0)
  } });
  const v = {
    u, ws: u.ws, frames, last, seq, eps, status: null, open: async () => {}, run: id,
    get closeCode() { return u.code ?? null; },
    // Same objects per message (indexOf works). A snapshot lists a blocked tab with status 'blocked': that entry is the blocked message of the legacy stream, so it is moved out into one.
    get msgs() {
      const run = id();
      return u.msgs.filter(m => run && m.run === run && !DIRECTORY.has(m.t)).flatMap(m => {
        let x = mapped.get(m);
        if (!x) {
          const { t, ...r } = m;
          x = m.t === 'snapshot' ? [{ type: t, ...r, tabs: m.tabs.filter(k => k.status !== 'blocked') }, ...m.tabs.filter(k => k.status === 'blocked').map(k => ({ type: 'blocked', tabId: k.tabId, url: k.url, ep: k.ep, win: k.win, run: m.run, ...(k.opener && { opener: k.opener }) }))] : [{ type: t, ...r }];
          mapped.set(m, x);
        }
        return x;
      });
    },
  };
  // The lease this viewer holds on a tab: from the take replies, ended by a lost or an ok release reply.
  v.lease = tabId => { let l; for (const m of v.msgs) { if (m.tabId !== tabId) continue; if (m.type === 'take-reply' && m.ok) l = m.lease; else if ((m.type === 'lost' || m.type === 'release-reply' && m.ok) && m.lease === l) l = undefined; } return l; };
  v.text = () => JSON.stringify(v.msgs);
  v.textBut = type => JSON.stringify(v.msgs.filter(m => m.type !== type));
  v.eventsOf = tid => v.msgs.filter(m => m.type === 'event' && m.tabId === tid).map(m => m.ev);
  env.views.add(v);
  await u.wait(m => m.t === 'snapshot' && m.run === id(), 'snapshot of the run');
  return v;
}

// Width and height from a JPEG's SOF marker.
function jpegSize(b) {
  if (!b) return null; // no frame yet
  for (let i = 2; i + 9 < b.length;) {
    if (b[i] !== 0xff) return null;
    const m = b[i + 1];
    if (m >= 0xc0 && m <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(m)) return { h: b.readUInt16BE(i + 5), w: b.readUInt16BE(i + 7) };
    i += 2 + b.readUInt16BE(i + 2);
  }
  return null;
}

let browser;
before(async () => { browser = await launchChromium(); });
after(async () => { await browser?.close(); });

async function setup(opts = {}, liveOpts = {}, ctxOpts = {}) {
  const env = await hubEnv(), live = await clientOn(env.dir, { interactive: false, ...liveOpts });
  const v = await viewer(env, live);
  const ctx = await browser.newContext(ctxOpts);
  const att = await attachLive(ctx, { live, ...opts });
  const s = { live, v, ctx, att, env, done() { unclosed.delete(s); return (s.closing ||= (async () => { await att.detach(); await ctx.close(); await live.close(); await env.close(); })()); } };
  unclosed.add(s); return s;
}
// A bare run on its own hub, for tests that wire the context by hand. `live.env` is the hub environment; close() also closes it.
async function hubLive(co = {}) {
  const env = await hubEnv(), live = await clientOn(env.dir, { interactive: false, ...co }), close = live.close.bind(live);
  live.env = env; live.close = async () => { await close(); await env.close(); };
  return live;
}
// A failing test skips its own s.done(): close what it left open, or the browser keeps the process alive.
const unclosed = new Set();
afterEach(async () => { for (const s of [...unclosed]) await s.done().catch(() => {}); });

// ---- units -------------------------------------------------------------------------------------------------------
test('blockMatcher: prefixes, paths, case, normalisation, regexp, function', () => {
  const m = blockMatcher(['https://Login.Example.com', '/auth/', /secret/, u => u.endsWith('.pdf')]);
  assert.ok(m('https://login.example.com/x'));
  assert.ok(!m('https://login.example.com.evil.test/'), 'origin rule covers that origin only');
  assert.ok(blockMatcher(['https://a.test/app'])('https://a.test/application'), 'path prefix rule');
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
  assert.equal(cleanUrl('mailto:bob@a.test?subject=x'), 'mailto:…'); assert.equal(cleanUrl('tel:+3212345'), 'tel:…');
  assert.equal(cleanUrl('blob:https://a.test/0a1b'), 'blob:https://a.test/0a1b');
  assert.ok(!cleanUrl('custom://alice:secret@a.test/x', true).includes('secret'), 'credentials go even with fullUrls');
  assert.equal(cleanUrl('blob:https://alice:secret@a.test/0a1b?sid=1'), 'blob:https://a.test/0a1b?…');
  assert.ok(!cleanUrl('https://u:p@ss@a.test:99999/x').includes('ss@'), 'unparseable URL: credentials up to the last @');
  assert.ok(!cleanUrl('custom://alice:sec\\ret@a.test:99999/x').includes('sec'), 'unparseable custom URL with a backslash');
  assert.ok(!cleanUrl('blob:null/id#RESET-SECRET?mode=preview').includes('RESET'), 'opaque blob: token fragment');
  assert.ok(!cleanUrl('blob://alice:secret@a.test/id').includes('secret'), 'blob: with an authority');
  assert.ok(!cleanUrl('blob:https://alice:secret@a.test:99999/id').includes('secret'), 'blob: with a malformed inner URL');
  assert.equal(cleanUrl('https://a.test:99999\\users\\alice@example.test'), 'https://a.test:99999\\users\\alice@example.test', 'special scheme: \\ ends the authority');
  const thrower = blockMatcher([u => new URL(u).pathname.startsWith('/login')]);
  assert.equal(thrower('https://a.test]'), true, 'a throwing rule fails closed');
  assert.equal(thrower.lenient('https://a.test]'), false, 'lenient (internal) does not count it');
  assert.deepEqual(['https://a.test]', 'https://a.test/login'].filter(thrower), ['https://a.test]', 'https://a.test/login'], 'unary: safe in filter');
  assert.ok(!cleanUrl('blob:https:///u:p@a.test:99999/id').includes('p@'), 'special scheme: extra slashes');
  assert.ok(!cleanUrl('blob:blob:https://alice:secret@a.test/id').includes('secret'), 'nested blob:');
  assert.ok(!cleanUrl('blob:blob://alice:secret@a.test/id').includes('secret'), 'nested blob: with an authority');
  assert.ok(!cleanUrl('blob:blob://a.test:99999/id#token%3\tdemo').includes('demo'), 'fallback drops tabs like the URL parser');
  const deep = 'blob:'.repeat(20000) + 'https://a.test/x?q=1'; const t0 = Date.now();
  assert.ok(cleanUrl(deep).endsWith('https://a.test/x?…') && Date.now() - t0 < 1000, 'nested blob: is linear');
  assert.ok(!cleanUrl('https://a.test:99999/x#tok=1?a').includes('tok'), 'unparseable URL: fragment before query');
  assert.equal(cleanUrl('https://a.test/x?q=1', true), 'https://a.test/x?q=1');
  assert.equal(cleanUrl('not a url?x=1'), 'not a url?…');
  assert.equal(cleanUrl('not a url#t=1'), 'not a url#…');
  assert.equal(cleanUrl('https://a.test/x#a%3Db'), 'https://a.test/x#…');
  assert.equal(cleanUrl('data:text/html,<b>secret</b>'), 'data:…');
  assert.equal(cleanUrl('javascript:alert(1)'), 'javascript:…');
  assert.equal(cleanUrl('https://u:p@a.test/x?q=1', true), 'https://a.test/x?q=1', 'credentials go even with fullUrls');
});

test('b3 r2 #2a ids issued by newTabId() are identity mappings: open(id) keeps the id and an opener given as an issued id resolves to it', () => clientWith(async (live, hub, dir) => {
  const g = live.newTabId(); live.open(g); live.update(g, { url: 'https://a.test/g', title: 'G' });
  const a = live.newTabId(), b = live.newTabId(); live.open(a); live.update(a, { url: 'https://a.test/a', title: 'A' }); live.open(b, { opener: a }); live.update(b, { url: 'https://a.test/b', title: 'B' });
  const u = await fakeUi(hub, dir); await u.wait(m => m.t === 'snapshot'); const tabs = u.of('snapshot')[0].tabs;
  assert.deepEqual(tabs.map(t => t.tabId).sort(), [g, a, b].sort(), 'the snapshot carries the issued ids'); assert.equal(tabs.find(t => t.tabId === b).opener, a, 'opener is the issued id'); stop(u);
}, { idleMs: 60000 }));

test('b3 r2 #2b control audit events are written under the canonical wire id even when caller ids collide with wire ids', async () => {
  const log = path.join(os.tmpdir(), 'r2-2b-' + process.pid + '.jsonl'); fs.rmSync(log, { force: true });
  const fh = await fhRun((ws, i) => i === 1 && ws.on('message', d => { const m = JSON.parse(d.toString()); if (m.t === 'base') ws.send(JSON.stringify({ t: 'take', viewer: 'v1', rq: 1, tabId: 'tab1', ep: 0 })); if (m.t === 'took' && m.ok) ws.terminate(); }));
  const live = createHubClient({ dir: fh.dir, interactive: true, logFile: log, log: () => {}, timing: fastT, _spawn: () => fakeProc() });
  try {
    live.open('x y'); live.update('x y', { url: 'https://a.test/x', title: 'X' }); live.open('tab1'); live.update('tab1', { url: 'https://a.test/t', title: 'T' }); // wire ids: 'x y' -> tab1, 'tab1' -> tab2
    live.onInput('x y', async ev => (ev.kind === 'prepare' ? 'ok' : true));
    await live.listen(); await until(() => msgsOf(fh).filter(m => m.t === 'run').length > 1, 4000, 'the connection was lost and came back'); await sleep(200); await live.close();
    const rows = fs.readFileSync(log, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l)).filter(l => l.ev?.type === 'node:input');
    assert.ok(rows.length >= 2, 'take and release audited: ' + rows.length); assert.deepEqual([...new Set(rows.map(r => r.tabId))], ['tab1'], 'under the wire id of the leased tab, not re-mapped to tab2');
  } finally { await live.close(); await fh.stop(); fs.rmSync(log, { force: true }); }
});

test('b3 r2 #5 a graceful close drops every frame reference of the connection (last frames, pending frames and bytes, run-state frames and views)', () => clientWith(async live => {
  live.open('tab1'); live.update('tab1', { url: 'https://a.test/', title: 'A' }); live.frame('tab1', Buffer.alloc(1000, 1), null, live.castToken('tab1')); await sleep(100);
  const cn = live._test.lastConn(); assert.ok(cn.last.size > 0, 'a last frame is kept while connected'); assert.ok(live._st.tabs.get('tab1').frame, 'the run state keeps a frame while connected');
  await live.close();
  assert.equal(cn.last.size, 0, 'last frames after close'); assert.equal(cn.pend.size, 0, 'pending frames after close'); assert.equal(cn.pendBytes, 0, 'pending bytes after close');
  assert.equal(live._st.tabs.get('tab1').frame, null, 'run-state frame after close'); assert.equal(live._st.tabs.get('tab1').views.size, 0, 'views after close');
}, { idleMs: 60000 }, { _test: { keepConn: true } }));

// Time from the loss of the first connection ("connecting" after "connected") to the second connection's proof, with a back-off of 700 ms.
const retryDelay = async (first, { T = {}, extra } = {}) => {
  const at = {}; const fh = await fhRun((ws, i) => { if (i === 1) first(ws); if (i === 2) at.second = Date.now(); });
  const live = createHubClient({ dir: fh.dir, interactive: false, log: () => {}, timing: { ...fastT, backoffMs: 700, backoffMax: 700 }, _test: T, _spawn: () => fakeProc() }); let seen = false;
  live.onState(s => { if (s === 'connected') seen = true; if (s === 'connecting' && seen && !at.lost) at.lost = Date.now(); });
  try { await live.listen(); const x = extra?.(live, fh, at); await until(() => at.second, 12000, 'the second connection'); await x; return at.second - at.lost; } finally { await live.close(); await fh.stop(); }
};
test('b3 r2 #7 retry delay by cause: 4010, counter exhaustion and a text backlog rediscover at once; an ordinary loss and hub-bad back off', async () => {
  const fast = 500, slow = 600;
  assert.ok(await retryDelay(ws => setTimeout(() => ws.close(4010), 150)) < fast, '4010');
  assert.ok(await retryDelay(() => {}, { T: { beforeBase: cn => { if (cn.id === 1) cn.n = 0xfffffffd; } }, extra: async live => { await until(() => live.hub.state === 'connected', 4000, 'connected'); live.open('tab1'); live.update('tab1', { url: 'https://a.test/', title: 'A' }); } }) < fast, 'counter');
  const big = 'x'.repeat(3800);
  assert.ok(await retryDelay(ws => { ws._socket.pause(); ws._socket.resume = () => ws._socket; }, { extra: async (live, fh, at) => { await until(() => live.hub.state === 'connected', 4000, 'connected'); live.open('tab1'); live.update('tab1', { url: 'https://a.test/', title: 'A' });
    for (let i = 0; i < 12000 && !at.lost; i++) { live.event('tab1', { type: 'console.log', message: big, ts: i }); if (i % 100 === 0) await sleep(2); } } }) < fast, 'backlog');
  assert.ok(await retryDelay(ws => setTimeout(() => ws.terminate(), 150)) >= slow, 'ordinary loss backs off');
  assert.ok(await retryDelay(ws => setTimeout(() => ws.send('not json'), 150)) >= slow, 'hub-bad backs off');
});

test('b3 r2 #4a adoption keeps the replaced generation G1 as lostGen after a failed base to G2: a G1 stop marker then ends the run (log-only)', async () => {
  const G1 = 'a'.repeat(32), G2 = 'b'.repeat(32), T = { g2: 0 };
  const fh1 = await fhRun(() => {}, { gen: G1 }), fh2 = await fhRun(() => {}, { gen: G2 });
  T.beforeBase = cn => { if (cn.generation === G2) { T.g2++; cn.ws.terminate(); } }; // every adoption to G2 loses its socket before the base
  const live = createHubClient({ dir: fh1.dir, interactive: false, log: () => {}, timing: fastT, _test: T, _spawn: () => fakeProc() });
  try {
    await live.listen(); await until(() => live.hub.state === 'connected' && live.hub.generation === G1, 4000, 'connected to G1');
    fs.copyFileSync(path.join(fh2.dir, 'ui.json'), path.join(fh1.dir, 'ui.json')); for (const c of fh1.wss.clients) c.terminate(); // the hub is replaced by G2
    await until(() => T.g2 >= 1, 4000, 'a failed adoption to G2'); assert.equal(live._test.lostGen(), G1, 'the failed base to G2 did not replace the lost generation');
    writePrivateJson(path.join(fh1.dir, 'stopped.json'), { list: [{ generation: G1, ts: 1 }] });
    await until(() => live.hub.state === 'log-only', 4000, 'G1 stopped: log-only');
  } finally { await live.close(); await fh1.stop(); await fh2.stop(); }
});

test('b3 r2 #4b a bye stop that arrives with the proof is honored even when the adoption fails', async () => {
  const fh = await fhRun(ws => { ws.send(JSON.stringify({ t: 'bye', reason: 'stop' })); }); const T = { beforeBase: cn => cn.ws.terminate() };
  const live = createHubClient({ dir: fh.dir, interactive: false, log: () => {}, timing: { ...fastT, rejoinMs: 60000 }, _test: T, _spawn: () => fakeProc() });
  try {
    await live.listen(); await until(() => live.hub.state === 'log-only', 4000, 'log-only'); await sleep(300);
    assert.equal(msgsOf(fh).filter(m => m.t === 'run').length, 1, 'no second connection after the stop');
  } finally { await live.close(); await fh.stop(); }
});

test('b3 r2 #4c a malformed message that comes with the proof ends the connection and the driver goes on (no false success, no stuck driver)', async () => {
  const fh = await fhRun((ws, i) => { if (i === 1) ws.send('not json'); });
  const live = createHubClient({ dir: fh.dir, interactive: false, log: () => {}, timing: fastT, _spawn: () => fakeProc() });
  try {
    await live.listen(); await until(() => msgsOf(fh).filter(m => m.t === 'run').length >= 2, 4000, 'a second connection'); await until(() => live.hub.state === 'connected', 4000, 'connected again');
  } finally { await live.close(); await fh.stop(); }
});

test('b3 r2 #8 close: the sweep after a pending prepare finishes before close() resolves (inside the close deadline, not raced past it)', async () => {
  const fh = await fhRun((ws, i) => i === 1 && ws.on('message', d => { if (JSON.parse(d.toString()).t === 'base') ws.send(JSON.stringify({ t: 'take', viewer: 'v1', rq: 1, tabId: 'tab1', ep: 0 })); }));
  const live = createHubClient({ dir: fh.dir, interactive: true, log: () => {}, timing: fastT, _spawn: () => fakeProc() }); const at = { prepare: 0, prepDone: 0, rel: [] };
  live.open('tab1'); live.update('tab1', { url: 'https://a.test/', title: 'A' });
  live.onInput('tab1', async ev => { if (ev.kind === 'prepare') { at.prepare++; await sleep(1000); at.prepDone = Date.now(); return 'ok'; } if (ev.kind === 'release') { await sleep(300); at.rel.push(Date.now()); } return true; });
  try {
    await live.listen(); await until(() => at.prepare === 1, 4000, 'a take is preparing');
    await live.close(); const closedAt = Date.now();
    assert.ok(at.prepDone > 0, 'the prepare settled'); assert.ok(at.rel.some(t => t > at.prepDone && t <= closedAt), 'the release after the prepare ended before close() resolved: ' + JSON.stringify({ rel: at.rel.map(t => t - at.prepDone), closed: closedAt - at.prepDone }));
  } finally { await live.close(); await fh.stop(); }
});

test('parsePort, envOptions, splitList', () => {
  assert.equal(parsePort('0'), 0); assert.equal(parsePort(undefined), 0); assert.equal(parsePort('65535'), 65535);
  for (const bad of ['-1', '65536', '1.5', 'abc', '', ' ', '1e3']) assert.throws(() => parsePort(bad));
  assert.deepEqual(splitList(' a, ,b '), ['a', 'b']);
  const e = envOptions({ E2EBOT_BLOCK: '/login,/mfa', E2EBOT_VALUES: '1', CI: 'true' });
  assert.deepEqual(e, { block: ['/login', '/mfa'], values: true });
  assert.deepEqual(envOptions({ E2EBOT_ORIGINS: 'x', E2EBOT_INDEX_PORT: 'x', E2EBOT_OPEN: '0', E2EBOT_PORT: '9000', E2E_BOT_BLOCK: '/old' }), {}, 'only the current names a run reads');
  assert.deepEqual(mergeOptions({ block: ['/b'], values: undefined }, { E2EBOT_PORT: 'bad', E2EBOT_BLOCK: '/a', E2EBOT_VALUES: '1' }), { block: ['/a', '/b'], values: true });
});

// ---- live server -------------------------------------------------------------------------------------------------
test('live: blocked metadata, oversized and unserialisable events are dropped, a closed tab is not resurrected, close ends the run', () => relayHub(async (hub, dir) => {
  const live = await clientOn(dir, { interactive: false }), env = { hub, dir, views: new Set() };
  try {
    const v = await viewer(env, live);
    live.block('tabB', true); live.update('tabB', { url: 'LEAK-URL' }); live.event('tabB', { type: 'LEAK-EVT' });
    live.event('tabY', { type: 'huge', s: 'x'.repeat(5000) });
    const circ = { type: 'circ' }; circ.self = circ; live.event('tabY', circ); live.event('tabY', { type: 'big', n: 1n });
    live.update('tabX', { url: 'u' }); live.closeTab('tabX'); live.update('tabX', { url: 'again' });
    await until(() => v.msgs.some(m => m.type === 'closed'));
    await live.close();
    await v.u.wait(m => m.t === 'run-removed', 'run-removed');
    assert.ok(!v.msgs.some(m => m.type === 'tab' && m.tab.url === 'again'), 'closed tab not resurrected');
    assert.ok(!/LEAK-|huge|circ|"big"/.test(v.text()), 'blocked tab metadata, oversized and unserialisable events dropped');
    assert.equal(live.closed, true);
  } finally { await live.close(); for (const x of env.views) x.ws.terminate(); }
}));

test('live: JSONL log written once per message, mode 600', () => relayHub(async (hub, dir) => {
  const f = path.join(os.tmpdir(), `e2ebot-test-${process.pid}.jsonl`), env = { hub, dir, views: new Set() };
  const live = await clientOn(dir, { interactive: false, logFile: f });
  const v1 = await viewer(env, live), v2 = await viewer(env, live);
  live.event('t1', { type: 'x' }); await sleep(100); await live.close(); v1.ws.terminate(); v2.ws.terminate();
  const lines = fs.readFileSync(f, 'utf8').trim().split('\n').map(l => JSON.parse(l));
  assert.equal(lines.filter(l => l.type === 'event').length, 1);
  assert.ok(!lines.some(l => l.type === 'snapshot'), 'snapshots are not logged');
  assert.equal(fs.statSync(f).mode & 0o777, 0o600); fs.unlinkSync(f);
  // A symlink is not followed: nothing is written through it.
  const target = f + '.target', link = f + '.link'; fs.writeFileSync(target, ''); fs.symlinkSync(target, link);
  const l2 = await clientOn(dir, { interactive: false, logFile: link }); l2.event('t1', { type: 'x' }); await sleep(50); await l2.close();
  assert.equal(fs.readFileSync(target, 'utf8'), ''); fs.unlinkSync(link); fs.unlinkSync(target);
}));

// ---- remote input ------------------------------------------------------------------------------------------------
// Legacy input objects go out in the hub shape: take and release with a rq, input with the lease and, for the pointer, the ep of the last frame.
const sendj = (v, o) => {
  const run = v.run(), lease = v.lease(o.tabId) ?? v.borrowed?.get(o.tabId) ?? 0;
  if (o.type === 'take') return v.u.send({ t: 'take', run, rq: ++v.u.rq, tabId: o.tabId, ep: o.ep ?? v.eps.get(o.tabId) ?? 0, ...(o.w !== undefined && { w: o.w, h: o.h }) });
  if (o.type === 'release') return v.u.send({ t: 'release', run, rq: ++v.u.rq, tabId: o.tabId, lease });
  v.u.send({ t: 'input', run, lease, ...((o.type === 'mouse' || o.type === 'wheel') && { ep: v.eps.get(o.tabId) ?? 0 }), m: o });
};
const lastOf = (v, type, f = () => true) => [...v.msgs].reverse().find(m => m.type === type && f(m));
const setupInteractive = (opts = {}, ctxOpts = {}) => setup(opts, { interactive: true }, { viewport: { width: 800, height: 600 }, ...ctxOpts });
// Takes a tab that has a frame, retrying while the epoch of the last frame is stale; resolves with the lease.
async function takeTab(v, id, extra = {}) {
  await until(() => v.eps.has(id), 8000, 'frame before take');
  for (let n = 0; n < 40; n++) { sendj(v, { type: 'take', tabId: id, ...extra }); await sleep(150); if (v.lease(id)) return v.lease(id); }
  throw new Error('timeout: take of ' + id);
}
// A second dashboard socket: it does not hold the lease. Its input carries the owner's lease, which the hub must not honor for it.
async function joinControl(s, id) {
  const other = await viewer(s.env, s.live); other.borrowed = new Map([[id, s.v.lease(id)]]);
  return other;
}
// Takes the page's tab on viewer v and waits for a frame of it with a seq; returns its tab id.
async function control(s, page, v = s.v) {
  const id = s.att.tabIdOf(page);
  await takeTab(v, id); await until(() => v.seq.has(id), 8000, 'frame with seq');
  return id;
}
const click = (v, id, x, y, seq = v.seq.get(id)) => {
  for (const action of ['move', 'down', 'up']) sendj(v, { type: 'mouse', tabId: id, action, button: action === 'move' ? 'none' : 'left', clicks: 1, x: x / 800, y: y / 600, seq });
};

test('remote input: off by default (messages ignored, no control link, frames unchanged)', async () => {
  const s = await setup();
  assert.equal(s.live.controlUrl, null);
  const p = await s.ctx.newPage(); await p.goto(BASE + '/input'); const id = s.att.tabIdOf(p);
  await until(() => s.v.frames.get(id) > 0, 8000, 'frame');
  assert.equal(s.v.seq.size, 0, 'type 1 frames (no seq)');
  sendj(s.v, { type: 'take', tabId: id }); click(s.v, id, 420, 320, 1);
  await sleep(500);
  assert.ok(!s.v.lease(id) && !lastOf(s.v, 'take-reply', m => m.ok), 'no lease');
  assert.equal(await p.locator('#cb').isChecked(), false);
  assert.equal(s.v.ws.readyState, 1);
  await s.done();
});

test('remote input: trusted click, key presses, Enter submits, composed text', async () => {
  const s = await setupInteractive();
  const p = await s.ctx.newPage(); await p.goto(BASE + '/input');
  const id = await control(s, p);
  click(s.v, id, 420, 320);
  await until(() => p.locator('#cb').isChecked(), 3000, 'checkbox checked');
  assert.equal(await p.evaluate(() => window.trusted), true, 'isTrusted');
  click(s.v, id, 170, 40);
  for (const [action, key] of [['down', 'h'], ['up', 'h'], ['down', 'Shift'], ['down', 'I'], ['up', 'I'], ['up', 'Shift']]) sendj(s.v, { type: 'key', tabId: id, action, key });
  sendj(s.v, { type: 'key', tabId: id, action: 'down', key: 'ç' }); // outside the US layout: typed as text
  sendj(s.v, { type: 'text', tabId: id, text: 'é!' });
  sendj(s.v, { type: 'key', tabId: id, action: 'down', key: 'Enter' }); sendj(s.v, { type: 'key', tabId: id, action: 'up', key: 'Enter' });
  await until(async () => (await p.title()) === 'submitted:hIçé!', 3000, 'submitted: ' + await p.title().catch(() => ''));
  await p.evaluate(() => { document.body.style.height = '3000px'; });
  sendj(s.v, { type: 'wheel', tabId: id, x: 0.5, y: 0.5, dx: 0, dy: 400, seq: s.v.seq.get(id) });
  await until(() => p.evaluate(() => scrollY > 0), 3000, 'wheel scrolled');
  const evs = s.v.eventsOf(id).filter(e => e.type === 'node:input');
  assert.ok(evs.some(e => e.kind === 'click') && evs.some(e => e.kind === 'text'));
  assert.ok(!JSON.stringify(evs).includes('é!'), 'typed text never in events');
  await s.done();
});

test('remote input: a mouse up naming an evicted frame still releases the button; other input on it is dropped', async () => {
  const s = await setupInteractive();
  const p = await s.ctx.newPage(); await p.goto(BASE + '/input');
  const id = await control(s, p);
  await p.evaluate(() => { window.ev = []; for (const t of ['mousedown', 'mouseup', 'wheel']) addEventListener(t, () => window.ev.push(t), true); });
  const old = s.v.seq.get(id), at = (action, extra = {}) => sendj(s.v, { type: 'mouse', tabId: id, action, button: action === 'move' ? 'none' : 'left', clicks: 1, x: 0.5, y: 0.5, seq: old, ...extra });
  at('move'); at('down');
  await until(async () => (await p.evaluate(() => window.ev)).includes('mousedown'), 3000, 'mouse down');
  for (let i = 0; i < 70; i++) s.live.frame(id, Buffer.from('x'), null); // more frames than the geometry cache keeps: seq `old` is gone
  at('up');
  await until(async () => (await p.evaluate(() => window.ev)).includes('mouseup'), 3000, 'mouse up released the button');
  sendj(s.v, { type: 'wheel', tabId: id, x: 0.5, y: 0.5, dx: 0, dy: 100, seq: old }); await sleep(500);
  assert.ok(!(await p.evaluate(() => window.ev)).includes('wheel'), 'a wheel on an evicted frame stays dropped');
  await s.done();
});

test('remote input: the mouse-up fallback needs a seq the server issued in the current block epoch', async () => {
  const s = await setupInteractive();
  const p = await s.ctx.newPage(); await p.goto(BASE + '/input');
  const id = await control(s, p);
  const old = s.v.seq.get(id), up = seq => sendj(s.v, { type: 'mouse', tabId: id, action: 'up', button: 'left', clicks: 1, x: 0.5, y: 0.5, seq });
  const drops = () => s.live.stats.inputsDropped + s.env.hub.stats.inputsDropped; // the run drops most, the hub drops what parseInput refuses
  const dropped = async f => { const n = drops(); f(); await sleep(300); return drops() - n; };
  // The hub run releases a button only when it is down in this lease: each case presses it first, with the seq of the latest frame.
  const down = async () => { sendj(s.v, { type: 'mouse', tabId: id, action: 'down', button: 'left', clicks: 1, x: 0.5, y: 0.5, seq: s.v.seq.get(id) }); await sleep(300); };
  await down();
  for (let i = 0; i < 70; i++) s.live.frame(id, Buffer.from('x'), { epoch: 1, w: 800, h: 600 }); // evicts `old`, sets the latest geometry
  await until(() => s.v.seq.get(id) > old + 60, 5000, 'frames arrived');
  const last = drops();
  up(old); await sleep(300); assert.equal(drops(), last, 'evicted but issued: not dropped');
  await down(); assert.equal(await dropped(() => up(999999)), 1, 'a never-issued seq is dropped');
  s.live.block(id, true); s.live.block(id, false); // new epoch; the owner was released by the block
  await until(() => !s.v.lease(id), 3000, 'the block ended the lease');
  await takeTab(s.v, id); // a new lease after the unblock and retake
  s.live.frame(id, Buffer.from('x'), { epoch: 2, w: 800, h: 600 }); await sleep(300); await down();
  assert.equal(await dropped(() => up(old)), 1, 'a seq from before the block is dropped');
  assert.equal(await dropped(() => up(0)), 1, 'seq 0 was never issued');
  assert.equal(await dropped(() => up(4294967301)), 1, 'a seq above u32 is dropped by parseInput');
  await s.done();
});

test('issuedInEpoch: u32 wraparound, seq 0, never-issued and pre-epoch seqs', () => {
  assert.equal(issuedInEpoch(5, 10, 3), true); assert.equal(issuedInEpoch(2, 10, 3), false); assert.equal(issuedInEpoch(11, 10, 3), false);
  assert.equal(issuedInEpoch(0, 10, 0), false, 'seq 0 never issued');
  // Block at 0xfffffffd: the epoch starts at 0xfffffffe; the counter has wrapped to 2 since.
  assert.equal(issuedInEpoch(0xffffffff, 2, 0xfffffffe), true, 'before the wrap, same epoch');
  assert.equal(issuedInEpoch(1, 2, 0xfffffffe), true, 'after the wrap, same epoch');
  assert.equal(issuedInEpoch(0xfffffffd, 2, 0xfffffffe), false, 'from before the block');
  assert.equal(issuedInEpoch(3, 2, 0xfffffffe), false, 'not issued yet');
});

test('remote input: parseInput drops every malformed message', () => {
  const ok = { type: 'mouse', tabId: 't', action: 'down', button: 'left', clicks: 1, x: 0.5, y: 0.5, seq: 3 };
  assert.ok(parseInput(ok));
  for (const bad of [null, [], 'x', { ...ok, tabId: '' }, { ...ok, tabId: 'x'.repeat(65) }, { ...ok, x: 1.01 }, { ...ok, y: -0.1 }, { ...ok, x: NaN },
    { ...ok, seq: 1.5 }, { ...ok, seq: -1 }, { ...ok, seq: 0x100000000 }, { ...ok, action: "up", seq: 4294967301 }, { ...ok, seq: undefined }, { ...ok, clicks: 4 }, { ...ok, action: 'up', clicks: { a: 1 } }, { ...ok, action: 'up', clicks: 1e9 },
    { ...ok, button: 'none' }, { ...ok, action: 'drag' }, { type: 'key', tabId: 't', action: 'down', key: 'x'.repeat(33) }, { type: 'key', tabId: 't', action: 'press', key: 'a' },
    { type: 'text', tabId: 't', text: '' }, { type: 'text', tabId: 't', text: 'x'.repeat(4097) }, { type: 'wheel', tabId: 't', x: 0, y: 0, seq: 1, dx: Infinity, dy: 0 }, { type: 'eval', tabId: 't' }])
    assert.equal(parseInput(bad), null, JSON.stringify(bad));
  assert.deepEqual(parseInput({ type: 'mouse', tabId: 't', action: 'move', button: 'left', clicks: 9, x: 0, y: 1, seq: 0 }), { kind: 'mouse', tabId: 't', action: 'move', x: 0, y: 1, seq: 0, button: 'none', clicks: 1 });
  assert.equal(parseInput({ type: 'wheel', tabId: 't', x: 0, y: 0, seq: 1, dx: -1e6, dy: 1e6 }).dy, 2000);
});

test('remote input: held keys go up when control ends (release, detach); only the owner socket drives the tab', async () => {
  const s = await setupInteractive();
  const p = await s.ctx.newPage(); await p.goto(BASE + '/input');
  const id = await control(s, p);
  // Another socket of the same dashboard session is not the owner: its input is dropped.
  const other = await joinControl(s, id);
  await until(() => other.seq.has(id), 5000, 'frame on other');
  click(other, id, 420, 320); await sleep(400);
  assert.equal(await p.locator('#cb').isChecked(), false, 'non-owner input dropped');
  other.ws.close();
  // Shift held, then released by giving the tab back: the script's own typing is not shifted.
  await p.click('#t');
  sendj(s.v, { type: 'key', tabId: id, action: 'down', key: 'Shift' }); await sleep(200);
  sendj(s.v, { type: 'release', tabId: id }); await until(() => !s.v.lease(id), 3000, 'released');
  const shifted = async () => {
    await p.evaluate(() => { window.sh = null; addEventListener('keydown', e => { if (e.code === 'KeyZ') window.sh = e.shiftKey; }, { capture: true, once: true }); });
    await p.keyboard.press('KeyZ'); return p.evaluate(() => window.sh);
  };
  await sleep(200); assert.equal(await shifted(), false, 'Shift released on release');
  // Shift held, then the attachment goes away: released too.
  await control(s, p);
  sendj(s.v, { type: 'key', tabId: id, action: 'down', key: 'Shift' }); await sleep(200);
  await s.att.detach(); await sleep(200);
  assert.equal(await shifted(), false, 'Shift released on detach');
  await s.done();
});

test('remote input: control ends when the tab closes; a step in flight stops when the tab gets blocked', async () => {
  const s = await setupInteractive({ block: [BASE + '/login'] });
  const p = await s.ctx.newPage(); await p.goto(BASE + '/input');
  const id = await control(s, p);
  // A mouse press whose move is still in flight when the page navigates to a blocked URL never presses there.
  const move = p.mouse.move.bind(p.mouse); let slow = true;
  p.mouse.move = async (...a) => { if (slow) { slow = false; await sleep(2500); } return move(...a); };
  sendj(s.v, { type: 'mouse', tabId: id, action: 'down', button: 'left', clicks: 1, x: 0.5, y: 0.5, seq: s.v.seq.get(id) });
  await sleep(100); await p.goto(BASE + '/login'); await until(() => s.live.isBlocked(id), 3000, 'blocked');
  await p.evaluate(() => { window.downs = 0; addEventListener('mousedown', () => window.downs++, true); });
  await sleep(3000);
  assert.equal(await p.evaluate(() => window.downs), 0, 'no press on the blocked page');
  p.mouse.move = move;
  const q = await s.ctx.newPage(); await q.goto(BASE + '/input'); const id2 = await control(s, q);
  await q.close();
  await until(() => !s.v.lease(id2), 3000, 'control ended on close'); assert.ok(lastOf(s.v, 'lost', m => m.tabId === id2), 'the viewer was told');
  await s.done();
});

test('remote input: blocked tabs cannot be taken; input on a frame from before a block is dropped', async () => {
  const s = await setupInteractive({ block: [BASE + '/login'] });
  const p = await s.ctx.newPage(); await p.goto(BASE + '/input');
  const id = await control(s, p); const old = s.v.seq.get(id);
  await p.goto(BASE + '/login');
  await until(() => !s.v.lease(id), 3000, 'control lost on block'); assert.ok(lastOf(s.v, 'lost', m => m.tabId === id), 'the viewer was told');
  const takes = s.v.msgs.length;
  sendj(s.v, { type: 'take', tabId: id, ep: s.v.eps.get(id) + 1 }); // the epoch the block opened
  await sleep(800); // the hub drops the run's reply for a blocked tab (stale reply): the viewer gets no grant, and no answer that names the tab
  assert.ok(!s.v.msgs.slice(takes).some(m => m.type === 'take-reply' && m.tabId === id && m.ok), 'blocked tab refused'); assert.ok(!s.v.lease(id));
  await p.click('#u'); click(s.v, id, 100, 100, old); sendj(s.v, { type: 'text', tabId: id, text: 'LEAK' }); await sleep(300);
  assert.equal(await p.locator('#u').inputValue(), '', 'no input reaches a blocked page');
  await p.goto(BASE + '/input');
  await until(() => !s.live.isBlocked(id), 5000, 'unblocked');
  s.v.seq.delete(id); s.v.eps.delete(id); await control(s, p);
  const dropped = s.live.stats.inputsDropped;
  click(s.v, id, 420, 320, old); await sleep(500);
  assert.equal(await p.locator('#cb').isChecked(), false, 'stale frame seq dropped');
  assert.ok(s.live.stats.inputsDropped > dropped);
  click(s.v, id, 420, 320); await until(() => p.locator('#cb').isChecked(), 3000, 'fresh frame works');
  await s.done();
});

// ---- windows, reload, sharper picture ----------------------------------------------------------------------------
const tabMsgs = (v, id) => v.msgs.filter(m => (m.type === 'tab' && m.tab.tabId === id) || (m.type === 'blocked' && m.tabId === id));

test('windows: tabs of a context share win, another context gets another; a popup names its opener; blocked messages carry win', async () => {
  const s = await setup({ block: [BASE + '/login'] });
  const p1 = await s.ctx.newPage(); await p1.goto(BASE + '/ok');
  const p2 = await s.ctx.newPage(); await p2.goto(BASE + '/other');
  const [a, b] = [s.att.tabIdOf(p1), s.att.tabIdOf(p2)];
  const [pop] = await Promise.all([s.ctx.waitForEvent('page'), p1.evaluate(u => { window.open(u); }, BASE + '/ok')]);
  await pop.waitForLoadState(); const c = s.att.tabIdOf(pop);
  const ctx2 = await browser.newContext(); const att2 = await attachLive(ctx2, { live: s.live });
  const q = await ctx2.newPage(); await q.goto(BASE + '/ok'); const d = att2.tabIdOf(q);
  await until(() => [a, b, c, d].every(id => tabMsgs(s.v, id).length), 5000, 'tab messages');
  const win = id => tabMsgs(s.v, id).at(-1).tab?.win;
  assert.match(win(a), /^win\d+$/); assert.equal(win(a), win(b)); assert.equal(win(a), win(c)); assert.notEqual(win(d), win(a));
  assert.equal(tabMsgs(s.v, c).at(-1).tab.opener, a, 'popup opener');
  assert.ok(tabMsgs(s.v, a).every(m => m.tab.opener === undefined) && tabMsgs(s.v, b).every(m => m.tab.opener === undefined), 'no opener key without opener');
  assert.ok(!tabMsgs(s.v, c).some(m => !m.tab.win), 'win on every message of a tab, from the first');
  const late = await viewer(s.env, s.live);
  const snap = late.msgs.find(m => m.type === 'snapshot').tabs.find(t => t.tabId === c); assert.equal(snap.win, win(a)); assert.equal(snap.opener, a);
  late.ws.close();
  await p2.goto(BASE + '/login');
  await until(() => s.v.msgs.some(m => m.type === 'blocked' && m.tabId === b), 5000, 'blocked');
  const bl = s.v.msgs.find(m => m.type === 'blocked' && m.tabId === b); assert.equal(bl.win, win(a)); assert.equal(bl.opener, undefined);
  assert.ok(!JSON.stringify({ win: bl.win }).includes('http'), 'ids only');
  await att2.detach(); await ctx2.close(); await s.done();
});

test('windows: live.open stores win and opener; the first tab message carries them', () => relayHub(async (hub, dir) => {
  const live = await clientOn(dir, { interactive: false }), env = { hub, dir, views: new Set() }, v = await viewer(env, live);
  const w1 = live.newWinId(), w2 = live.newWinId(); assert.notEqual(w1, w2);
  live.open('tabX', { win: w1, opener: 'tabY' }); live.update('tabX', { url: 'https://a.test/' });
  await until(() => tabMsgs(v, 'tabX').length, 3000);
  assert.deepEqual(tabMsgs(v, 'tabX')[0].tab, { tabId: 'tabX', url: 'https://a.test/', title: '', status: 'open', ep: 0, win: w1, opener: 'tabY' });
  await live.close(); for (const x of env.views) x.ws.terminate();
}));

test('remote input: reload by the owner only; parseInput shapes; a blocked tab is not reloaded', async () => {
  assert.deepEqual(parseInput({ type: 'reload', tabId: 't' }), { kind: 'reload', tabId: 't' });
  for (const bad of [{ type: 'reload' }, { type: 'reload', tabId: '' }, { type: 'reload', tabId: 5 }]) assert.equal(parseInput(bad), null);
  const s = await setupInteractive({ block: [BASE + '/login'] });
  const p = await s.ctx.newPage(); await p.goto(BASE + '/input'); const id = s.att.tabIdOf(p);
  await p.evaluate(() => { window.marker = 1; });
  await control(s, p); const other = await joinControl(s, id);
  sendj(other, { type: 'reload', tabId: id }); await sleep(600);
  assert.equal(await p.evaluate(() => window.marker), 1, 'non-owner reload dropped');
  sendj(s.v, { type: 'reload', tabId: id });
  await until(async () => (await p.evaluate(() => window.marker).catch(() => 1)) === undefined, 5000, 'owner reload');
  assert.ok(s.v.eventsOf(id).some(e => e.type === 'node:input' && e.kind === 'reload'));
  // Blocked: control is gone, and a reload sent anyway does not reach the page.
  await p.goto(BASE + '/login'); await until(() => s.live.isBlocked(id), 5000, 'blocked');
  const n = hits['/login']; sendj(s.v, { type: 'reload', tabId: id }); await sleep(600);
  assert.equal(hits['/login'], n, 'blocked tab not reloaded');
  other.ws.close(); await s.done();
});

test('remote input: take with w,h sharpens the picture of the controlled tab; view resizes it; release restores it; bad sizes are dropped', async () => {
  const ok = { type: 'take', tabId: 't', w: 1280, h: 800 };
  assert.deepEqual(parseInput(ok), { kind: 'take', tabId: 't', w: 1280, h: 800 });
  assert.deepEqual(parseInput({ type: 'take', tabId: 't' }), { kind: 'take', tabId: 't' });
  assert.deepEqual(parseInput({ ...ok, w: 10, h: 99999 }), { kind: 'take', tabId: 't', w: 320, h: 1600 }, 'clamped');
  assert.deepEqual(parseInput({ type: 'view', tabId: 't', w: 5000, h: 5 }), { kind: 'view', tabId: 't', w: 2560, h: 240 });
  for (const bad of [{ ...ok, h: undefined }, { ...ok, w: undefined }, { ...ok, w: 1280.5 }, { ...ok, w: NaN }, { ...ok, h: '800' }, { ...ok, w: null }, { ...ok, w: Infinity },
    { type: 'view', tabId: 't' }, { type: 'view', tabId: 't', w: 500 }, { type: 'view', tabId: 't', w: 500, h: 1.5 }, { type: 'view', tabId: 't', w: '500', h: 500 }])
    assert.equal(parseInput(bad), null, JSON.stringify(bad));
  const s = await setupInteractive({}, { viewport: { width: 1280, height: 800 } });
  const p = await s.ctx.newPage(); await p.goto(BASE + '/ok'); const id = s.att.tabIdOf(p);
  const width = () => jpegSize(s.v.last.get(id))?.w;
  await until(() => s.v.last.has(id), 8000, 'frame'); await sleep(500);
  assert.ok(width() > 1000 && width() <= 1600, 'default size ' + width());
  await takeTab(s.v, id, { w: 900, h: 600 });
  await until(() => width() <= 900, 8000, 'controlled size, width ' + width());
  sendj(s.v, { type: 'view', tabId: id, w: 700, h: 500 });
  await until(() => width() > 600 && width() <= 700, 8000, 'view size, width ' + width());
  // Input still maps on the sharper frames (the geometry is the CSS viewport, not the picture size).
  const seq0 = s.v.seq.get(id); await until(() => s.v.seq.get(id) > seq0, 5000);
  sendj(s.v, { type: 'release', tabId: id });
  await until(() => !s.v.lease(id), 3000, 'released');
  await until(async () => { const n = s.v.frames.get(id); await sleep(400); return width() > 1000 && s.v.frames.get(id) > n; }, 8000, 'default size again, width ' + width());
  // A non-owner's view is dropped.
  const other = await joinControl(s, id); other.borrowed.set(id, 1);
  sendj(other, { type: 'view', tabId: id, w: 600, h: 400 }); await sleep(800); assert.ok(width() > 1000, 'non-owner view dropped');
  other.ws.close(); await s.done();
});

test('remote input: a non-owner release is answered mine:false and leaves the owner alone', async () => {
  const s = await setupInteractive();
  const p = await s.ctx.newPage(); await p.goto(BASE + '/input');
  const id = await control(s, p);
  const other = await joinControl(s, id), mine = s.v.lease(id);
  sendj(other, { type: 'release', tabId: id }); await until(() => lastOf(other, 'release-reply', m => m.tabId === id && m.ok === false), 3000, 'non-owner reply');
  assert.equal(other.msgs.filter(m => m.type === 'release-reply').length, 1, 'exactly one reply');
  await sleep(300);
  assert.equal(s.v.lease(id), mine, 'real owner untouched'); assert.ok(!lastOf(s.v, 'lost'), 'and not told of a loss');
  click(s.v, id, 420, 320); await until(async () => await p.locator('#cb').isChecked(), 3000, 'owner still drives');
  other.ws.close(); await s.done();
});

test('remote input: a slow release does not clear the view of a newer owner', async () => {
  const s = await setupInteractive({}, { viewport: { width: 1280, height: 800 } });
  const p = await s.ctx.newPage(); await p.goto(BASE + '/ok'); const id = s.att.tabIdOf(p);
  const width = () => jpegSize(s.v.last.get(id))?.w;
  await takeTab(s.v, id, { w: 900, h: 600 }); await until(() => width() <= 900, 8000, 'controlled size');
  sendj(s.v, { type: 'key', tabId: id, action: 'down', key: 'Shift' }); await sleep(300);
  const up = p.keyboard.up.bind(p.keyboard); p.keyboard.up = async k => { await sleep(3500); return up(k); }; // outlasts the 2 s dispatch timeout
  sendj(s.v, { type: 'release', tabId: id }); await sleep(100);
  sendj(s.v, { type: 'take', tabId: id, w: 700, h: 500 });
  await until(() => width() > 600 && width() <= 700, 8000, 'new owner view');
  await sleep(5000); // the slow release has ended by now
  const n = s.v.frames.get(id); await until(() => s.v.frames.get(id) > n + 2, 5000);
  assert.ok(width() > 600 && width() <= 700, 'view kept, width ' + width());
  await s.done();
});

test('remote input: sharper picture ends with the control (block) and never restarts a blocked tab', async () => {
  const s = await setupInteractive({ block: [BASE + '/login'] }, { viewport: { width: 1280, height: 800 } });
  const p = await s.ctx.newPage(); await p.goto(BASE + '/ok'); const id = s.att.tabIdOf(p);
  await takeTab(s.v, id, { w: 900, h: 600 });
  await until(() => s.v.last.has(id) && jpegSize(s.v.last.get(id)).w <= 900, 8000, 'controlled size');
  await p.goto(BASE + '/login'); await until(() => s.live.isBlocked(id), 5000, 'blocked');
  const n = s.v.frames.get(id) || 0; await sleep(1500);
  assert.equal(s.v.frames.get(id) || 0, n, 'no frames of a blocked tab');
  await p.goto(BASE + '/ok'); await until(() => !s.live.isBlocked(id), 5000, 'unblocked');
  const n2 = s.v.frames.get(id); await until(() => s.v.frames.get(id) > n2 + 1, 8000, 'frames again');
  assert.ok(jpegSize(s.v.last.get(id)).w > 1000, 'default size after the block ended control');
  await s.done();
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
  assert.equal(s.att.tabIdOf(p2), undefined, 'closed page has no tab');
  const p3 = await s.ctx.newPage(); assert.ok(![a, b].includes(s.att.tabIdOf(p3)), 'id not reused');
  await s.done();
});

test('fallback frames of a static page are scaled like the screencast and never change the page\'s metrics', async () => {
  const live = await hubLive(); const v = await viewer(live.env, live);
  const ctx = await browser.newContext({ viewport: { width: 1600, height: 1000 }, deviceScaleFactor: 2 });
  // A scaled Page.captureScreenshot emulates other device metrics while it shoots: a visible --cdp window flickered.
  await ctx.addInitScript(() => { const ev = window.__metricsEv = [], r = t => ev.push(t + ':' + devicePixelRatio);
    addEventListener('resize', () => r('resize')); visualViewport?.addEventListener('resize', () => r('vv'));
    matchMedia('(resolution: 2dppx)').addEventListener('change', () => r('dpr')); });
  const att = await attachLive(ctx, { live });
  const p = await ctx.newPage(); await p.goto(BASE + '/static'); const id = att.tabIdOf(p);
  await until(() => v.frames.get(id) > 0, 8000, 'first frame'); const f0 = v.frames.get(id);
  await until(() => v.frames.get(id) > f0 + 2, 8000, 'fallback frames');
  const size = jpegSize(v.last.get(id));
  assert.ok(size && size.w <= 1600 && size.h <= 1200, JSON.stringify(size));
  assert.deepEqual(await p.evaluate(() => window.__metricsEv), [], 'the page saw its metrics change');
  await att.detach(); await ctx.close(); await live.close();
});

test('unblock: a static page that comes after a block keeps getting frames', async () => {
  const s = await setup({ block: ['/login'] });
  const p = await s.ctx.newPage(); await p.goto(BASE + '/ok'); const id = s.att.tabIdOf(p);
  await until(() => s.v.frames.get(id) > 0, 8000, 'first frame');
  await p.goto(BASE + '/login').catch(() => {});
  await until(() => s.v.msgs.some(m => m.type === 'blocked' && m.tabId === id), 3000, 'blocked');
  await p.goto(BASE + '/static');
  await until(() => s.v.msgs.some(m => m.type === 'tab' && m.tab.tabId === id && m.tab.status === 'open' && m.tab.url === BASE + '/static'), 8000, 'unblocked');
  const f0 = s.v.frames.get(id) || 0;
  // A static page paints nothing after the confirmed paint: only the fallback can show it, again and again.
  await until(() => s.v.frames.get(id) > f0, 5000, 'a frame of the static page');
  const f1 = s.v.frames.get(id);
  await until(() => s.v.frames.get(id) > f1 + 1, 5000, 'more fallback frames');
  await s.done();
});

test('remote input: a controlled tab with a size streams ~30 fps, 10 fps otherwise', async () => {
  const s = await setupInteractive({}, { viewport: { width: 1280, height: 800 } });
  const p = await s.ctx.newPage();
  await p.goto(BASE + '/ok'); await p.evaluate(() => { let n = 0; const f = () => { document.body.style.background = `hsl(${(n += 7) % 360} 80% 60%)`; requestAnimationFrame(f); }; f(); });
  const id = s.att.tabIdOf(p);
  const rate = async () => { await sleep(500); const n = s.v.frames.get(id) || 0; await sleep(2000); return ((s.v.frames.get(id) || 0) - n) / 2; };
  await until(() => s.v.last.has(id), 8000, 'frame');
  const before = await rate();
  await takeTab(s.v, id, { w: 900, h: 600 });
  await until(() => jpegSize(s.v.last.get(id)).w <= 900, 8000, 'controlled size');
  const owned = await rate();
  sendj(s.v, { type: 'release', tabId: id });
  await until(() => jpegSize(s.v.last.get(id)).w > 1000, 8000, 'default size');
  const after = await rate();
  console.log(`# fps before ${before}, owned ${owned}, after release ${after}`);
  assert.ok(before <= 12, 'default rate ' + before); assert.ok(owned > 8 && owned > 1.8 * before, 'owned rate ' + owned + ' vs ' + before); assert.ok(after <= 12, 'rate after release ' + after);
  await s.done();
});

test('page cannot break the server through the binding', async () => {
  const s = await setup();
  const p = await s.ctx.newPage(); await p.goto(BASE + '/ok'); const id = s.att.tabIdOf(p);
  await p.evaluate(async () => {
    const call = o => window.__e2eTap(o)?.catch?.(() => {});
    const o = { type: 'evil', text: 'x'.repeat(5000), nested: { a: 1 }, href: location.href, at: Date.now() }; o.self = o;
    await call(o); await call({ type: 'bigint', n: 10n }); await call({ type: { toString() { return 'x'; } } });
    await call(null); await call('str');
  });
  await until(() => s.v.eventsOf(id).some(e => e.type === 'evil'), 5000, 'sanitised event');
  const ev = s.v.eventsOf(id).find(e => e.type === 'evil');
  assert.equal(ev.text.length, 300); assert.ok(!('self' in ev) && !('nested' in ev));
  const v2 = await viewer(s.env, s.live); assert.ok(v2.msgs.some(m => m.type === 'snapshot'), 'snapshot');
  v2.ws.close(); await s.done();
});

test('blockMatcher.view: origin plus the matching rule, never the page path, query or fragment', () => {
  const m = blockMatcher(['/mfa', 'https://a.test/reset/', 'https://Login.Example.com', /secret/, () => { throw new Error('x'); }]);
  assert.equal(m.view('https://a.test/mfa/482913'), 'https://a.test/mfa…');
  assert.equal(m.view('https://a.test/mfa'), 'https://a.test/mfa');
  assert.equal(m.view('https://a.test/MFA?code=1'), 'https://a.test/mfa…', 'the rule as written, not the page path');
  assert.equal(m.view('https://u:p@a.test/reset/AbCdEfGhIjKlMnOp'), 'https://a.test/reset/…');
  assert.equal(m.view('https://login.example.com/'), 'https://login.example.com');
  assert.equal(m.view('https://login.example.com/x?y=1#z'), 'https://login.example.com/…');
  assert.equal(m.view('https://b.test/secret-482913'), 'https://b.test/…', 'a RegExp rule shows the origin only');
  assert.equal(m.view('https://c.test/other/482913'), 'https://c.test/…', 'a throwing rule shows the origin only');
  assert.equal(m.view('javascript:alert(1)'), '');
  assert.equal(blockMatcher([/^blob:/]).view('blob:https://a.test/0b1c-SECRET'), 'https://a.test/…', 'a blob: URL shows its creator origin');
  assert.equal(blockMatcher(['blob:']).view('blob:https://a.test/0b1c-SECRET'), 'blob:…', 'a URL-prefix rule shows the rule itself');
  assert.equal(blockMatcher([/^blob:/]).view('blob:null/0b1c'), '', 'an opaque blob: origin shows nothing');
  assert.equal(m.view('not a url'), '');
  assert.equal(blockMatcher([]).view('https://a.test/x'), '');
});

test('blocked: the header names the origin and the rule, and follows the tab while blocked', async () => {
  const s = await setup({ block: ['/login', '/slow-login'] });
  const p = await s.ctx.newPage(); await p.goto(BASE + '/ok'); const id = s.att.tabIdOf(p);
  const urls = () => s.v.msgs.filter(m => m.type === 'blocked' && m.tabId === id).map(m => m.url);
  await p.goto(BASE + '/login/482913?sid=SECRET-SID-1#tok=SECRET-TOK-1').catch(() => {});
  await until(() => urls().length, 3000, 'blocked');
  assert.equal(urls()[0], BASE + '/login…');
  const nav = p.goto(BASE + '/slow-login').catch(() => {});
  // /slow-login answers after 2.5 s: the header follows the request, not only the commit.
  await until(() => urls().includes(BASE + '/slow-login'), 1500, 'header follows a blocked-to-blocked navigation');
  await nav;
  await p.evaluate(() => history.pushState({}, '', '/login/482913'));
  await until(() => urls().at(-1) === BASE + '/login…', 3000, 'header follows a same-document change');
  assert.ok(!s.v.text().includes('SECRET') && !s.v.text().includes('482913'), 'no page path, query or fragment sent');
  await p.goto(BASE + '/ok');
  await until(() => s.v.msgs.some(m => m.type === 'tab' && m.tab.tabId === id && m.tab.status === 'open' && m.tab.url === BASE + '/ok'), 8000, 'unblocked');
  await s.done();
});

test('blocked: the header names the newest URL of a blocked-to-blocked redirect', async () => {
  const s = await setup({ block: ['/redirect-slow', '/slow-login'] });
  const p = await s.ctx.newPage(); await p.goto(BASE + '/ok'); const id = s.att.tabIdOf(p);
  const nav = p.goto(BASE + '/redirect-slow-login').catch(() => {});
  // /slow-login answers after 2.5 s: the header names it while its request is still pending.
  await until(() => s.v.msgs.filter(m => m.type === 'blocked' && m.tabId === id).at(-1)?.url === BASE + '/slow-login', 1500, 'redirect target');
  await nav; await s.done();
});

test('blocked: the header clears for a non-http URL and goes back when a blocked main-frame request does not commit', async () => {
  const s = await setup({ block: ['/login', '/nocontent', /^data:/] });
  const p = await s.ctx.newPage(); await p.goto(BASE + '/host'); const id = s.att.tabIdOf(p);
  const last = () => s.v.msgs.filter(m => m.type === 'blocked' && m.tabId === id).at(-1)?.url;
  await p.evaluate(() => new Promise(res => { const f = document.getElementById('f'); f.onload = res; f.src = '/login'; }));
  await until(() => last() === BASE + '/host', 3000, 'iframe block keeps the page URL');
  await p.goto(BASE + '/nocontent').catch(() => {});
  await until(() => s.v.msgs.some(m => m.type === 'blocked' && m.tabId === id && m.url === BASE + '/nocontent'), 3000, 'pending 204');
  await until(() => last() === BASE + '/host', 5000, 'back to the page URL after the 204');
  await p.goto('data:text/html,<p>SECRET-DATA</p>').catch(() => {});
  await until(() => last() === '', 5000, 'a blocked data: URL clears the header');
  assert.ok(!s.v.text().includes('SECRET-DATA'));
  await s.done();
});

test('blocked at attach: a blob: tab shows the origin of its creator', async () => {
  const live = await hubLive(); const v = await viewer(live.env, live);
  const ctx = await browser.newContext(); const p = await ctx.newPage(); await p.goto(BASE + '/ok');
  const blob = await p.evaluate(() => URL.createObjectURL(new Blob(['<p>SECRET-BLOB</p>'], { type: 'text/html' })));
  await p.goto(blob);
  const att = await attachLive(ctx, { live, block: [/^blob:/] }); const id = att.tabIdOf(p);
  await until(() => v.msgs.some(m => m.type === 'blocked' && m.tabId === id), 3000, 'blocked');
  assert.equal(v.msgs.find(m => m.type === 'blocked' && m.tabId === id).url, BASE + '/…');
  assert.ok(!v.text().includes('SECRET-BLOB'));
  await att.detach(); await ctx.close(); await live.close();
});

test('blocked at attach: a rule that stops matching while the header is computed still shows the origin', async () => {
  const live = await hubLive(); const v = await viewer(live.env, live);
  const ctx = await browser.newContext(); const p = await ctx.newPage(); await p.goto(BASE + '/titled?sid=SECRET-FLAKY2');
  let n = 0; const flaky = u => u.includes('/titled') && ++n <= 2;
  const att = await attachLive(ctx, { live, block: [flaky] }); const id = att.tabIdOf(p);
  await until(() => v.msgs.some(m => m.type === 'blocked' && m.tabId === id), 3000, 'blocked');
  assert.equal(v.msgs.find(m => m.type === 'blocked' && m.tabId === id).url, BASE + '/…');
  await att.detach(); await ctx.close(); await live.close();
});

test('blocked: --full-urls does not widen the header of a blocked tab', async () => {
  const s = await setup({ block: ['/login'], fullUrls: true });
  const p = await s.ctx.newPage(); await p.goto(BASE + '/ok'); const id = s.att.tabIdOf(p);
  await p.goto(BASE + '/login/482913?sid=SECRET-SID-2').catch(() => {});
  await until(() => s.v.msgs.some(m => m.type === 'blocked' && m.tabId === id), 3000, 'blocked');
  assert.equal(s.v.msgs.find(m => m.type === 'blocked' && m.tabId === id).url, BASE + '/login…');
  assert.ok(!s.v.text().includes('SECRET') && !s.v.text().includes('482913'));
  await s.done();
});

test('live.block: an unblock without a URL goes back to the URL from before the block', async () => {
  const live = await hubLive(); const v = await viewer(live.env, live);
  const id = live.newTabId(); live.update(id, { url: 'https://a.test/before' });
  live.block(id, true, 'https://a.test/login'); live.block(id, true, 'https://a.test/mfa'); live.block(id, false);
  await until(() => v.msgs.some(m => m.type === 'tab' && m.tab.status === 'open' && m.tab.tabId === id && v.msgs.indexOf(m) > 1), 3000, 'unblock');
  assert.deepEqual(v.msgs.filter(m => m.type === 'blocked').map(m => m.url), ['https://a.test/login', 'https://a.test/mfa']);
  assert.equal(v.msgs.at(-1).tab.url, 'https://a.test/before');
  await live.close();
});

async function assertBlockedOnly(s, id, ms = 1500) {
  const f0 = s.v.frames.get(id) || 0; const e0 = s.v.eventsOf(id).length;
  await sleep(ms);
  assert.equal(s.v.frames.get(id) || 0, f0, 'no frames while blocked');
  assert.equal(s.v.eventsOf(id).length, e0, 'no events while blocked');
}

test('blocked page: no frames, no events, URL only in the blocked message; unblocks after leaving', async () => {
  const s = await setup({ block: [BASE + '/login'] });
  const p = await s.ctx.newPage(); await p.goto(BASE + '/ok'); const id = s.att.tabIdOf(p);
  await until(() => s.v.frames.get(id) > 0, 8000, 'first frames');
  await p.goto(BASE + '/login'); await p.fill('#u', 'someone');
  assert.ok(s.v.msgs.some(m => m.type === 'blocked' && m.tabId === id));
  await assertBlockedOnly(s, id);
  assert.ok(s.v.msgs.some(m => m.type === 'blocked' && m.tabId === id && m.url === BASE + '/login'), 'blocked message names the URL');
  assert.ok(!s.v.textBut('blocked').includes('/login') && !s.v.text().includes('SECRET-LOGIN-LOG'), 'login URL only in the blocked message, log never sent');
  await p.goto(BASE + '/ok');
  await until(() => s.v.msgs.some(m => m.type === 'tab' && m.tab.tabId === id && m.tab.status === 'open'));
  const f = s.v.frames.get(id) || 0; await until(() => (s.v.frames.get(id) || 0) > f, 8000, 'frames after unblock');
  assert.ok(!s.v.textBut('blocked').includes('/login'), 'the unblock message carries the new URL, not the blocked one');
  await s.done();
});

test('blocked: redirect into blocked URL, case-insensitive rule, path rule', async () => {
  const s = await setup({ block: [BASE.toUpperCase().replace('HTTP', 'http') + '/LOGIN', '/Login'] });
  const p = await s.ctx.newPage(); await p.goto(BASE + '/redirect'); const id = s.att.tabIdOf(p);
  assert.ok(s.v.msgs.some(m => m.type === 'blocked' && m.tabId === id));
  await assertBlockedOnly(s, id, 1000);
  assert.ok(s.v.msgs.some(m => m.type === 'blocked' && m.tabId === id && m.url === BASE + '/LOGIN'), 'the redirect target is named by its rule, as written');
  assert.ok(!s.v.textBut('blocked').includes('/login'));
  await s.done();
});

test('blocked: iframe on a blocked URL blocks the whole tab', async () => {
  const s = await setup({ block: [BASE + '/login'] });
  const p = await s.ctx.newPage(); await p.goto(BASE + '/host'); const id = s.att.tabIdOf(p);
  await until(() => s.v.frames.get(id) > 0, 8000, 'host frames');
  await p.evaluate(() => { document.getElementById('f').src = '/login'; });
  await until(() => s.v.msgs.some(m => m.type === 'blocked' && m.tabId === id), 5000, 'iframe block');
  assert.ok(s.v.msgs.filter(m => m.type === 'blocked' && m.tabId === id).every(m => m.url === BASE + '/host'), 'the header keeps the page URL');
  assert.ok(!s.v.text().includes('/login'), 'the blocked iframe URL is not named');
  await assertBlockedOnly(s, id);
  await p.evaluate(() => { document.getElementById('f').src = '/ok'; });
  await until(() => s.v.msgs.some(m => m.type === 'tab' && m.tab.tabId === id && m.tab.status === 'open' && s.v.msgs.indexOf(m) > s.v.msgs.findIndex(x => x.type === 'blocked')), 5000, 'unblock');
  assert.ok(!s.v.text().includes('SECRET-LOGIN-LOG'));
  await s.done();
});

test('blocked: frames resume after a block under page.clock (fixed in the future, then paused)', async () => {
  const s = await setup({ block: ['/login'] });
  const p = await s.ctx.newPage(); const id = s.att.tabIdOf(p);
  for (const fake of [() => p.clock.setFixedTime(new Date('2099-01-01')), () => p.clock.pauseAt(new Date('2099-06-01'))]) {
    await fake();
    await p.goto(BASE + '/login'); await until(() => s.v.msgs.some(m => m.type === 'blocked' && m.tabId === id), 5000, 'blocked');
    await p.goto(BASE + '/other'); const f = s.v.frames.get(id) || 0;
    await until(() => (s.v.frames.get(id) || 0) > f, 8000, 'frames after the block');
  }
  await s.done();
});

test('blocked: superseded and 204 navigations release the hold', async () => {
  const s = await setup({ block: ['/slow-login', '/nocontent', '/sso-redirect'] });
  const p = await s.ctx.newPage(); await p.goto(BASE + '/ok'); const id = s.att.tabIdOf(p);
  await until(() => s.v.frames.get(id) > 0, 8000, 'first frames');
  const state = () => s.v.msgs.filter(m => (m.type === 'blocked' && m.tabId === id) || (m.type === 'tab' && m.tab.tabId === id)).at(-1);
  const isOpen = () => state()?.type === 'tab' && state().tab.status === 'open';
  const nav = p.goto(BASE + '/slow-login').catch(() => {});
  await until(() => state()?.type === 'blocked', 3000, 'held by the slow login');
  await p.goto(BASE + '/other'); await nav;
  await until(isOpen, 5000, 'released after the superseded navigation');
  const f = s.v.frames.get(id) || 0; await until(() => (s.v.frames.get(id) || 0) > f, 8000, 'frames after release');
  // A 204 fails the navigation within milliseconds: look for the blocked message, not the current state.
  const n = s.v.msgs.length; await p.evaluate(() => { location.href = '/nocontent'; });
  await until(() => s.v.msgs.slice(n).some(m => m.type === 'blocked' && m.tabId === id), 3000, 'held by the 204');
  await until(isOpen, 5000, 'released after the 204');
  assert.ok(!s.v.textBut('blocked').includes('slow'), 'slow login never streamed (named only in the blocked message)');
  // A blocked URL redirecting to a slow allowed page stays held until that page commits (not 1 s after the redirect).
  const m0 = s.v.msgs.length; const t0 = Date.now();
  const nav2 = p.goto(BASE + '/sso-redirect').catch(() => {});
  await until(() => s.v.msgs.slice(m0).some(m => m.type === 'blocked' && m.tabId === id), 3000, 'held by the redirect');
  await sleep(1500); assert.equal(state()?.type, 'blocked', 'still held while the destination loads');
  await nav2; await until(isOpen, 5000, 'released after the destination commits');
  assert.ok(Date.now() - t0 >= 1900, 'released only after the slow page');
  await s.done();
});

// Screencast only while a dashboard watches: spies on live.frame and on Page.startScreencast.
async function spied(block) {
  const live = await hubLive();
  const ctx = await browser.newContext(); const sent = [];
  const orig = ctx.newCDPSession.bind(ctx);
  ctx.newCDPSession = async pg => { const c = await orig(pg); const send = c.send.bind(c); c.send = (m, ...a) => { sent.push(m); return send(m, ...a); }; return c; };
  const calls = { n: 0 }; const frame = live.frame; live.frame = (...a) => { calls.n++; return frame.apply(live, a); };
  const att = await attachLive(ctx, { live, block });
  const s = { live, ctx, att, sent, calls, done() { unclosed.delete(s); return (s.closing ||= (async () => { await att.detach(); await ctx.close(); await live.close(); })()); } };
  unclosed.add(s); return s;
}
test('no viewer: no screencast and no frames (even for the 1 s fallback); first viewer starts it, last one stops it', async () => {
  const s = await spied([]); const { live } = s;
  const p = await s.ctx.newPage(); await p.goto(BASE + '/ok'); const id = s.att.tabIdOf(p); await s.att.ready(p);
  await sleep(2500);
  assert.equal(s.calls.n, 0, 'no frame reaches the server'); assert.equal(s.live.stats.framesSent, 0);
  assert.ok(!s.sent.includes('Page.startScreencast'), 'no screencast started');
  let seen = 0; const off = live.onViewers(on => { seen += on ? 1 : -1; });
  const v = await viewer(live.env, live);
  await until(() => v.frames.get(id) > 0, 8000, 'frames once a viewer is open');
  assert.ok(s.sent.includes('Page.startScreencast')); assert.equal(seen, 1);
  const v2 = await viewer(live.env, live); await sleep(200); assert.equal(seen, 1, 'a second viewer is no change');
  v.ws.close(); await until(() => live.viewers() === 1, 3000, 'one viewer left'); await sleep(300);
  const c0 = s.calls.n; await sleep(400); assert.ok(s.calls.n > c0, 'still streaming for the remaining viewer');
  v2.ws.close(); await until(() => live.viewers() === 0, 3000, 'no viewer'); await sleep(600);
  const n = s.calls.n; await sleep(2000); assert.equal(s.calls.n, n, 'no frames after the last viewer left');
  assert.equal(seen, 0); const stops = s.sent.filter(m => m === 'Page.stopScreencast').length; assert.ok(stops > 0, 'screencast stopped');
  const v3 = await viewer(live.env, live); await until(() => v3.frames.get(id) > 0, 8000, 'frames again for a new viewer');
  off(); await s.done();
});
test('no viewer: events and metadata keep flowing; a viewer joining a blocked tab gets no frames until unblocked', async () => {
  const s = await spied(['/login']); const { live } = s;
  const p = await s.ctx.newPage(); await p.goto(BASE + '/login'); const id = s.att.tabIdOf(p); await s.att.ready(p);
  const q = await s.ctx.newPage(); await q.goto(BASE + '/ok'); const qid = s.att.tabIdOf(q); await s.att.ready(q);
  await sleep(1200);
  const v = await viewer(live.env, live);
  await until(() => v.frames.get(qid) > 0, 8000, 'frames of the open tab');
  assert.ok(v.msgs[0].tabs.some(t => t.tabId === id && t.status === 'blocked') || v.msgs.some(m => m.type === 'blocked' && m.tabId === id), 'blocked tab announced');
  await assertBlockedOnly({ v }, id, 1500);
  await p.goto(BASE + '/ok');
  await until(() => v.frames.get(id) > 0, 8000, 'frames after unblock and paint');
  assert.ok(!v.text().includes('SECRET-LOGIN-LOG'));
  await s.done();
});

// Start/stop ordering: Page.startScreencast replies are held back (the command itself runs at once) to force the races.
async function delayed(block) {
  const live = await hubLive();
  const ctx = await browser.newContext(); const g = { hold: true, inflight: 0, waits: [], seq: [] };
  const orig = ctx.newCDPSession.bind(ctx);
  ctx.newCDPSession = async pg => { const c = await orig(pg); const send = c.send.bind(c);
    c.send = async (m, ...a) => {
      if (m === 'Page.startScreencast' || m === 'Page.stopScreencast') g.seq.push(m);
      const r = await send(m, ...a);
      if (m === 'Page.startScreencast' && g.hold) { g.inflight++; await new Promise(res => g.waits.push(res)); g.inflight--; }
      return r; };
    return c; };
  g.release = () => { g.hold = false; for (const r of g.waits.splice(0)) r(); };
  const att = await attachLive(ctx, { live, block, fallbackShots: false });
  const s = { live, ctx, att, g, done() { unclosed.delete(s); return (s.closing ||= (async () => { g.release(); await att.detach(); await ctx.close(); await live.close(); })()); } };
  unclosed.add(s); return s;
}
test('screencast race: last viewer leaves during a start and one rejoins before its reply: frames resume', async () => {
  const s = await delayed([]); const { live, g } = s;
  const p = await s.ctx.newPage(); await p.goto(BASE + '/ok'); const id = s.att.tabIdOf(p); await s.att.ready(p);
  const v = await viewer(live.env, live); await until(() => g.inflight > 0, 8000, 'start in flight');
  v.ws.close(); await until(() => live.viewers() === 0, 3000, 'viewer left');
  const v2 = await viewer(live.env, live); await until(() => live.viewers() === 1, 3000, 'viewer back');
  g.release();
  await until(() => v2.frames.get(id) > 0, 8000, 'frames after the rejoin');
  assert.equal(g.seq.at(-1), 'Page.startScreencast', 'the last command is a start');
  await s.done();
});
test('screencast race: last viewer leaves during a start and nobody returns: stopped, no frames', async () => {
  const s = await delayed([]); const { live, g } = s;
  const p = await s.ctx.newPage(); await p.goto(BASE + '/ok'); await s.att.ready(p);
  const v = await viewer(live.env, live); await until(() => g.inflight > 0, 8000, 'start in flight');
  v.ws.close(); await until(() => live.viewers() === 0, 3000, 'viewer left');
  g.release(); await sleep(1500);
  const n = live.stats.framesSent; await sleep(1500);
  assert.equal(live.stats.framesSent, n, 'no frames'); assert.equal(g.seq.at(-1), 'Page.stopScreencast', 'the last command is a stop');
  await s.done();
});
test('screencast race: block and unblock while a start is pending: no frame of the blocked page, frames after unblock', async () => {
  const s = await delayed(['/login']); const { live, g } = s;
  const p = await s.ctx.newPage(); await p.goto(BASE + '/ok'); const id = s.att.tabIdOf(p); await s.att.ready(p);
  const v = await viewer(live.env, live); await until(() => g.inflight > 0, 8000, 'start in flight');
  await p.goto(BASE + '/login'); await until(() => v.msgs.some(m => m.type === 'blocked' && m.tabId === id), 3000, 'blocked');
  g.release(); await sleep(300);
  const n = v.frames.get(id) || 0; await sleep(1800);
  assert.equal(v.frames.get(id) || 0, n, 'no frame while blocked'); assert.ok(!v.text().includes('SECRET-LOGIN-LOG'));
  await p.goto(BASE + '/ok'); await until(() => (v.frames.get(id) || 0) > n, 8000, 'frames after unblock and paint');
  await s.done();
});
test('screencast race: detach while a start is pending: no unhandled rejection, no frames afterwards', async () => {
  const s = await delayed([]); const { live, g } = s; const bad = []; const h = e => bad.push(e); process.on('unhandledRejection', h);
  try {
    const p = await s.ctx.newPage(); await p.goto(BASE + '/ok'); await s.att.ready(p);
    await viewer(live.env, live); await until(() => g.inflight > 0, 8000, 'start in flight');
    const d = s.att.detach(); await sleep(100); g.release(); await d; await sleep(1500);
    const n = live.stats.framesSent; await sleep(1500);
    assert.equal(live.stats.framesSent, n, 'no frames after detach'); assert.equal(g.seq.at(-1), 'Page.stopScreencast');
    assert.deepEqual(bad, []);
  } finally { process.off('unhandledRejection', h); await s.done(); }
});

// Bounded chain: CDP commands that hang or queue behind a pending stop. `mode`: { hangStarts: 'all'|'first', holdStop }.
async function stuck(block, mode) {
  const s = await delayed(block); s.g.release();
  const orig = s.ctx.newCDPSession; const st = s.st = { starts: 0, stopWaits: [], hung: 0, holdStop: !!mode.holdStop };
  s.ctx.newCDPSession = async pg => { const c = await orig(pg); const send = c.send.bind(c);
    c.send = async (m, ...a) => {
      if (m === 'Page.startScreencast') st.starts++;
      if (m === 'Page.stopScreencast' && st.holdStop) { const r = await send(m, ...a); await new Promise(res => st.stopWaits.push(res)); return r; }
      const r = await send(m, ...a);
      if (m === 'Page.startScreencast' && mode.hangStarts && (mode.hangStarts === 'all' || st.hung === 0)) { st.hung++; await new Promise(() => {}); }
      return r; };
    return c; };
  s.releaseStops = () => { st.holdStop = false; for (const r of st.stopWaits.splice(0)) r(); };
  return s;
}
test('bounded chain: a start that never resolves: detach finishes within the bound, no frames afterwards', async () => {
  const s = await stuck([], { hangStarts: 'all' }); const { live, st } = s; const bad = []; const h = e => bad.push(e); process.on('unhandledRejection', h);
  try {
    const p = await s.ctx.newPage(); await p.goto(BASE + '/ok'); await s.att.ready(p);
    await viewer(live.env, live); await until(() => st.hung > 0, 8000, 'start hung');
    const t0 = Date.now(); await s.att.detach(); assert.ok(Date.now() - t0 < 5000, 'detach did not wait on the hung start');
    await sleep(1000); const n = live.stats.framesSent; await sleep(1500);
    assert.equal(live.stats.framesSent, n, 'no frames after detach'); assert.deepEqual(bad, []);
  } finally { process.off('unhandledRejection', h); await s.done(); }
});
test('bounded chain: block while a start is queued behind a pending stop: the start is never sent while blocked', async () => {
  const s = await stuck(['/login'], { holdStop: false }); const { live, st } = s;
  const p = await s.ctx.newPage(); await p.goto(BASE + '/ok'); const id = s.att.tabIdOf(p); await s.att.ready(p);
  const v = await viewer(live.env, live); await until(() => v.frames.get(id) > 0, 8000, 'frames');
  st.holdStop = true; v.ws.close(); await until(() => live.viewers() === 0, 3000, 'viewer left'); await until(() => st.stopWaits.length > 0, 3000, 'stop pending');
  const v2 = await viewer(live.env, live); await sleep(300); // its start is queued behind the stop
  await p.goto(BASE + '/login'); await until(() => v2.msgs.some(m => m.type === 'blocked' && m.tabId === id), 3000, 'blocked');
  const starts = st.starts; s.releaseStops(); await sleep(1500);
  assert.equal(st.starts, starts, 'no start sent while blocked'); const n = v2.frames.get(id) || 0; await sleep(1000);
  assert.equal(v2.frames.get(id) || 0, n, 'no frame while blocked'); assert.ok(!v2.text().includes('SECRET-LOGIN-LOG'));
  await p.goto(BASE + '/ok'); await until(() => (v2.frames.get(id) || 0) > n, 8000, 'frames after unblock and paint');
  await s.done();
});
test('bounded chain: a start that hangs, then a viewer leaves and rejoins: frames resume after the bound', async () => {
  const s = await stuck([], { hangStarts: 'first' }); const { live, st } = s;
  const p = await s.ctx.newPage(); await p.goto(BASE + '/ok'); const id = s.att.tabIdOf(p); await s.att.ready(p);
  const v = await viewer(live.env, live); await until(() => st.hung > 0, 8000, 'start hung');
  v.ws.close(); await until(() => live.viewers() === 0, 3000, 'viewer left');
  const v2 = await viewer(live.env, live); await until(() => live.viewers() === 1, 3000, 'viewer back');
  await until(() => v2.frames.get(id) > 0, 15000, 'frames after the bound');
  await s.done();
});

test('bounded setup: newCDPSession stalls for a new tab: detach within the bound, late session detached, nothing after', async () => {
  const live = await hubLive(); const ctx = await browser.newContext(); const bad = []; const h = e => bad.push(e); process.on('unhandledRejection', h);
  const orig = ctx.newCDPSession.bind(ctx); const g = { stall: false, release: null, late: null, detaches: 0, sent: [] };
  ctx.newCDPSession = async pg => { if (!g.stall) return orig(pg); await new Promise(r => { g.release = r; }); const c = await orig(pg); g.late = c;
    const d = c.detach.bind(c); c.detach = (...a) => { g.detaches++; return d(...a); }; const send = c.send.bind(c); c.send = (m, ...a) => { g.sent.push(m); return send(m, ...a); }; return c; };
  const att = await attachLive(ctx, { live, fallbackShots: false });
  try {
    g.stall = true; const p = await ctx.newPage(); await until(() => g.release, 8000, 'setup stalled in newCDPSession');
    await viewer(live.env, live);
    const t0 = Date.now(); await att.detach(); assert.ok(Date.now() - t0 < 5000, 'detach did not wait on the stalled setup');
    g.release(); await until(() => g.detaches > 0, 5000, 'late session detached');
    await p.goto(BASE + '/ok'); await sleep(1000); const n = live.stats.framesSent; await sleep(1500);
    assert.equal(live.stats.framesSent, n, 'no frames after detach'); assert.ok(!g.sent.includes('Page.startScreencast'), 'no screencast started');
    assert.deepEqual(bad, []);
  } finally { process.off('unhandledRejection', h); await att.detach(); await ctx.close(); await live.close(); }
});

test('bounded setup: a focus command stalls for a new tab: detach within the bound, setup session detached, nothing sent after', async () => {
  const live = await hubLive(); const ctx = await browser.newContext(); const bad = []; const h = e => bad.push(e); process.on('unhandledRejection', h);
  const orig = ctx.newCDPSession.bind(ctx); const g = { stall: false, release: null, detaches: 0, sent: [], after: [] };
  ctx.newCDPSession = async pg => { const c = await orig(pg); if (!g.stall) return c; const d = c.detach.bind(c); c.detach = (...a) => { g.detaches++; return d(...a); };
    const send = c.send.bind(c); c.send = async (m, ...a) => { g.sent.push(m); if (g.after.length || g.released) g.after.push(m);
      if (m === 'Emulation.setFocusEmulationEnabled') { await new Promise(r => { g.release = r; }); g.released = true; } return send(m, ...a); }; return c; };
  const att = await attachLive(ctx, { live, fallbackShots: false });
  try {
    g.stall = true; const p = await ctx.newPage(); await until(() => g.release, 8000, 'setup stalled in the focus command');
    await viewer(live.env, live);
    const t0 = Date.now(); await att.detach(); assert.ok(Date.now() - t0 < 5000, 'detach did not wait on the stalled setup');
    assert.ok(g.detaches > 0, 'dispose detached the setup session');
    g.release(); await sleep(1000);
    await p.goto(BASE + '/ok').catch(() => {}); await sleep(1000); const n = live.stats.framesSent; await sleep(1500);
    assert.equal(live.stats.framesSent, n, 'no frames after detach');
    assert.ok(!g.sent.includes('Page.setWebLifecycleState'), 'no lifecycle command after detach'); assert.ok(!g.sent.includes('Page.startScreencast'), 'no screencast started');
    assert.deepEqual(bad, []);
  } finally { process.off('unhandledRejection', h); await att.detach(); await ctx.close(); await live.close(); }
});

test('bounded setup: delayed CDP detach: att.detach() waits for it; focus command settling during it detaches once', async () => {
  const live = await hubLive(); const ctx = await browser.newContext(); const bad = []; const h = e => bad.push(e); process.on('unhandledRejection', h);
  const orig = ctx.newCDPSession.bind(ctx); const g = { stall: false, release: null, detaches: 0, settled: false };
  ctx.newCDPSession = async pg => { const c = await orig(pg); if (!g.stall) return c; const d = c.detach.bind(c);
    c.detach = async (...a) => { g.detaches++; await sleep(300); const r = await d(...a).catch(() => {}); g.settled = true; return r; };
    const send = c.send.bind(c); c.send = async (m, ...a) => { if (m === 'Emulation.setFocusEmulationEnabled') await new Promise(r => { g.release = r; }); return send(m, ...a); }; return c; };
  const att = await attachLive(ctx, { live, fallbackShots: false });
  try {
    g.stall = true; await ctx.newPage(); await until(() => g.release, 8000, 'setup stalled in the focus command');
    const done = att.detach(); await until(() => g.detaches > 0, 3000, 'detach started'); g.release(); // the focus command settles while the detach is pending
    await done; assert.ok(g.settled, 'att.detach() resolved before the session detach settled');
    await sleep(1000); assert.equal(g.detaches, 1, 'the setup session is detached exactly once'); assert.deepEqual(bad, []);
  } finally { process.off('unhandledRejection', h); await att.detach(); await ctx.close(); await live.close(); }
});

test('blocked: page already on a blocked URL before attach', async () => {
  const live = await hubLive(); const v = await viewer(live.env, live);
  const ctx = await browser.newContext(); const p = await ctx.newPage(); await p.goto(BASE + '/login');
  const att = await attachLive(ctx, { live, block: ['/login'] }); const id = att.tabIdOf(p);
  await sleep(1500);
  assert.equal(v.frames.get(id) || 0, 0); assert.ok(!v.textBut('blocked').includes('/login'));
  assert.ok(v.msgs.some(m => m.type === 'blocked' && m.tabId === id && m.url === BASE + '/login'));
  const late = await viewer(live.env, live); await until(() => late.msgs.length, 3000, 'snapshot');
  const t = late.msgs.find(x => x.type === 'blocked' && x.tabId === id); // the snapshot's tab with status 'blocked' (see viewer)
  assert.ok(t, 'the snapshot lists the tab as blocked'); assert.equal(t.url, BASE + '/login', 'a viewer joining later sees the blocked URL too');
  late.ws.close();
  await att.detach(); await ctx.close(); await live.close();
});

test('blocked at attach: the header shows the origin only when only an iframe is blocked or a rule stops matching', async () => {
  const live = await hubLive(); const v = await viewer(live.env, live);
  const ctx = await browser.newContext();
  const p1 = await ctx.newPage(); await p1.goto(BASE + '/host?sid=SECRET-HOST');
  await p1.evaluate(() => new Promise(res => { const f = document.getElementById('f'); f.onload = res; f.src = '/login'; }));
  const p2 = await ctx.newPage(); await p2.goto(BASE + '/titled?sid=SECRET-FLAKY');
  // A rule that throws once (counts as a match), then no longer matches: the header must not fall back to the page URL.
  let thrown = false; const flaky = u => { if (!thrown && u.includes('/titled')) { thrown = true; throw new Error('flaky'); } return false; };
  const att = await attachLive(ctx, { live, block: ['/login', flaky], fullUrls: true });
  const first = id => v.msgs.find(m => m.type === 'blocked' && m.tabId === id);
  await until(() => first(att.tabIdOf(p1)) && first(att.tabIdOf(p2)), 3000, 'both blocked');
  assert.equal(first(att.tabIdOf(p1)).url, BASE + '/…', 'iframe-only block at attach: origin only');
  assert.equal(first(att.tabIdOf(p2)).url, BASE + '/…', 'a rule that stopped matching: origin only');
  assert.ok(!JSON.stringify(v.msgs.filter(m => m.type === 'blocked')).match(/SECRET|host|titled/));
  for (const p of [p1, p2]) assert.ok(!v.msgs.some(m => m.type === 'tab' && m.tab.tabId === att.tabIdOf(p) && m.tab.status === 'open' && v.msgs.indexOf(m) < v.msgs.indexOf(first(att.tabIdOf(p)))), 'never shown open before its block');
  await att.detach(); await ctx.close(); await live.close();
});

test('blocked at attach: the origin fallback follows the tab to another origin', async () => {
  const live = await hubLive(); const v = await viewer(live.env, live);
  const ctx = await browser.newContext(); const p = await ctx.newPage(); await p.goto(BASE + '/login');
  const att = await attachLive(ctx, { live, block: ['/login'] }); const id = att.tabIdOf(p);
  const last = () => v.msgs.filter(m => m.type === 'blocked' && m.tabId === id).at(-1)?.url;
  await until(() => last() === BASE + '/login', 3000, 'blocked at attach');
  const other = BASE.replace('127.0.0.1', 'localhost'); // another origin, same server
  await p.goto(other + '/login-host'); await p.frameLocator('#f').locator('h1').waitFor();
  await until(() => last() === other + '/login…', 3000, 'header on the new origin');
  await p.evaluate(() => history.pushState({}, '', '/account')); // only the iframe is blocked now
  await until(() => last() !== other + '/login…', 3000, 'header refreshed');
  assert.equal(last(), other + '/…', 'the current origin, not the one at attach');
  await att.detach(); await ctx.close(); await live.close();
});

test('events: a frame whose URL cannot be read is dropped (fail closed)', async () => {
  const live = await hubLive(); const v = await viewer(live.env, live);
  const ctx = await browser.newContext(); let tap, att;
  try {
    const expose = ctx.exposeBinding.bind(ctx); ctx.exposeBinding = (n, fn) => { tap = fn; return expose(n, fn); };
    att = await attachLive(ctx, { live, block: ['/login'] });
    const p = await ctx.newPage(); await p.goto(BASE + '/form'); await sleep(300);
    tap({ page: p, frame: { url() { return BASE + '/form'; } } }, { type: 'click', tag: 'B', text: 'readable-frame-marker', href: BASE + '/form', at: Date.now() });
    tap({ page: p, frame: { url() { throw new Error('detached'); } } }, { type: 'click', tag: 'B', text: 'unreadable-frame-marker', href: BASE + '/form', at: Date.now() });
    await sleep(500);
    assert.ok(v.text().includes('readable-frame-marker'), 'control event streamed');
    assert.ok(!v.text().includes('unreadable-frame-marker'));
  } finally { await att?.detach(); await ctx.close(); await live.close(); }
});

test('field values: a field whose style or labels cannot be read is masked (fail closed)', async () => {
  const s = await setup({ values: true });
  const p = await s.ctx.newPage(); await p.goto(BASE + '/form'); const id = s.att.tabIdOf(p); await sleep(300);
  await p.fill('#t', 'plain-VALUE-0');
  await p.evaluate(() => { window.__gcs = window.getComputedStyle; window.getComputedStyle = () => { throw new Error('x'); }; });
  await p.fill('#u1', 'style-VALUE-1');
  await p.evaluate(() => { window.getComputedStyle = window.__gcs; Object.defineProperty(HTMLInputElement.prototype, 'labels', { get() { throw new Error('x'); } }); });
  await p.fill('#u2', 'label-VALUE-2');
  await until(() => ['t', 'u1', 'u2'].every(f => s.v.eventsOf(id).some(e => e.type === 'input' && e.id === f)), 5000, 'input events');
  const ev = f => s.v.eventsOf(id).filter(e => e.type === 'input' && e.id === f);
  assert.ok(ev('t').some(e => e.value === 'plain-VALUE-0'), 'control value streamed with values on');
  for (const f of ['u1', 'u2']) assert.ok(ev(f).every(e => e.masked === true && !('value' in e)), f + ' masked');
  assert.ok(!s.v.text().includes('VALUE-1') && !s.v.text().includes('VALUE-2'));
  await s.done();
});

test('events: a fetch whose URL cannot be read is not streamed (fail closed)', async () => {
  const s = await setup();
  const p = await s.ctx.newPage(); await p.goto(BASE + '/form'); const id = s.att.tabIdOf(p);
  await p.evaluate(async () => {
    await fetch('/ok').catch(() => {});
    await fetch({ get url() { throw new Error('x'); }, toString() { return '/ok'; } }).catch(() => {});
  });
  await until(() => s.v.eventsOf(id).some(e => e.type === 'fetch-end'), 5000, 'control fetch');
  await sleep(500);
  const f = s.v.eventsOf(id).filter(e => e.type.startsWith('fetch-'));
  assert.ok(f.length > 0 && f.every(e => e.u), 'every fetch event has a checked URL: ' + JSON.stringify(f));
  await s.done();
});

test('blocked: attaching to a tab whose frame URL cannot be read holds it back (fail closed)', async () => {
  const live = await hubLive(); const v = await viewer(live.env, live);
  const ctx = await browser.newContext(); const p = await ctx.newPage(); await p.goto(BASE + '/host');
  const F = Object.getPrototypeOf(p.mainFrame()); const o = F.url; let att;
  try {
    F.url = function () { if (this !== p.mainFrame()) throw new Error('x'); return o.call(this); };
    att = await attachLive(ctx, { live, block: ['/login'] }); const id = att.tabIdOf(p);
    await until(() => v.msgs.some(m => m.type === 'blocked' && m.tabId === id), 3000, 'held back');
  } finally { F.url = o; await att?.detach(); await ctx.close(); await live.close(); }
});

test('blocked: without block rules, an unreadable redirect chain holds nothing', async () => {
  const s = await setup();
  const p = await s.ctx.newPage(); const res = await p.goto(BASE + '/ok'); const id = s.att.tabIdOf(p);
  const R = Object.getPrototypeOf(res.request()); const o = R.redirectedFrom;
  try { R.redirectedFrom = () => { throw new Error('x'); }; await p.goto(BASE + '/other'); await sleep(500); }
  finally { R.redirectedFrom = o; }
  assert.ok(!s.v.msgs.some(m => m.type === 'blocked' && m.tabId === id));
  await s.done();
});

test('events: an event URL that cannot be parsed is dropped when block rules exist (fail closed)', async () => {
  const s = await setup({ block: ['/login'] });
  const p = await s.ctx.newPage(); await p.goto(BASE + '/form'); const id = s.att.tabIdOf(p);
  await p.evaluate(async () => { await fetch('/ok').catch(() => {}); await fetch('https://a.test:99999/login').catch(() => {}); });
  await until(() => s.v.eventsOf(id).some(e => e.type === 'fetch-end' && /\/ok$/.test(e.u)), 5000, 'control fetch');
  await sleep(500);
  assert.ok(!s.v.text().includes('99999'), 'unparseable URL not streamed');
  await s.done();
});

test('blocked: an iframe whose visibility cannot be read must paint before frames resume (fail closed)', async () => {
  const s = await setup({ block: [BASE + '/login'] });
  const p = await s.ctx.newPage(); await p.goto(BASE + '/host'); const id = s.att.tabIdOf(p);
  await until(() => s.v.frames.get(id) > 0, 8000, 'host frames');
  const F = Object.getPrototypeOf(p.mainFrame()); const fe = F.frameElement, ev = F.evaluate; let probed = 0;
  try {
    F.frameElement = async function () { throw new Error('x'); };
    F.evaluate = function (...a) { if (this !== p.mainFrame()) probed++; return ev.apply(this, a); };
    const blocked = s.v.msgs.length;
    await p.evaluate(() => { document.getElementById('f').src = '/login'; });
    await until(() => s.v.msgs.slice(blocked).some(m => m.type === 'blocked' && m.tabId === id), 5000, 'iframe block');
    await until(() => p.frames().some(f => f !== p.mainFrame() && f.url().endsWith('/login')), 5000, 'iframe on /login');
    const held = s.v.msgs.length;
    await p.evaluate(() => { document.getElementById('f').src = '/ok'; });
    await until(() => s.v.msgs.slice(held).some(m => m.type === 'tab' && m.tab.tabId === id), 5000, 'unblock');
    const n0 = s.v.frames.get(id) || 0;
    await until(() => (s.v.frames.get(id) || 0) > n0, 10000, 'frames resume');
    assert.ok(probed > 0, 'the iframe had to paint before frames resumed');
  } finally { F.frameElement = fe; F.evaluate = ev; }
  await s.done();
});

for (const [name, patch] of [
  ['a frame URL', (R, F, p) => { const o = F.url; F.url = function () { if (this !== p.mainFrame()) throw new Error('x'); return o.call(this); }; return () => { F.url = o; }; }],
  ['whether a request is a navigation', R => { const o = R.isNavigationRequest; R.isNavigationRequest = () => { throw new Error('x'); }; return () => { R.isNavigationRequest = o; }; }],
  ['a redirect chain', R => { const o = R.redirectedFrom; R.redirectedFrom = () => { throw new Error('x'); }; return () => { R.redirectedFrom = o; }; }],
]) test(`blocked: a tab is held back when ${name} cannot be read (fail closed)`, async () => {
  const s = await setup({ block: [BASE + '/login', '/slow-login'] });
  const p = await s.ctx.newPage(); const res = await p.goto(BASE + '/host'); const id = s.att.tabIdOf(p);
  await until(() => s.v.frames.get(id) > 0, 8000, 'host frames');
  const undo = patch(Object.getPrototypeOf(res.request()), Object.getPrototypeOf(p.mainFrame()), p);
  try {
    const n = s.v.msgs.length;
    if (name === 'a frame URL') await p.evaluate(() => { document.getElementById('f').src = '/other'; });
    else p.goto(BASE + (name === 'a redirect chain' ? '/slow-ok' : '/slow-login')).catch(() => {}); // /slow-ok matches no rule
    // /slow-login answers after 2.5 s, /slow-ok after 2 s: the hold must come from the request, before anything commits
    await until(() => s.v.msgs.slice(n).some(m => m.type === 'blocked' && m.tabId === id), 2000, 'held back');
    // the iframe has committed before reads recover: no navigation is left to lift the block, only the recheck
    if (name === 'a frame URL') await p.waitForFunction(() => document.getElementById('f').contentWindow.location.pathname === '/other');
    if (name === 'a redirect chain') { // the allowed page commits: the hold must still end, not strand the tab
      const b = s.v.msgs.length; await p.waitForURL('**/slow-ok', { timeout: 8000 });
      await until(() => s.v.msgs.slice(b).some(m => m.type === 'tab' && m.tab.tabId === id), 12000, 'released');
    }
  } finally { undo(); }
  if (name === 'a frame URL') { // once readable again, the tab is shown again without any navigation
    const b = s.v.msgs.length;
    await until(() => s.v.msgs.slice(b).some(m => m.type === 'tab' && m.tab.tabId === id), 5000, 'recovered');
  }
  await s.done();
});

// ---- events: masking, values, URLs -------------------------------------------------------------------------------
test('field values: secrets masked in page, others dropped unless values', async () => {
  for (const values of [false, true]) {
    const s = await setup({ values, block: ['/secret-login', /auth-1/] });
    const p = await s.ctx.newPage(); await p.goto(BASE + '/form?session=abc#id_token=zzz'); const id = s.att.tabIdOf(p);
    await p.fill('#lab', 'lab-SECRET-6'); await p.fill('#al', 'al-SECRET-7'); await p.fill('#al2', 'al2-SECRET-10');
    // A block rule that matches only past the first 300 characters still applies.
    await p.evaluate(() => fetch('/' + 'a'.repeat(400) + '/auth-1').catch(() => {}));
    await p.fill('#t', 'plain-text-value'); await p.fill('#p', 'pw-SECRET-1'); await p.fill('#tok', 'tok-SECRET-2');
    await p.fill('#otp', '123987'); await p.click('#show'); await p.fill('#sp', 'shown-SECRET-3');
    await p.fill('#pinc', 'pin-SECRET-4'); await p.fill('#ph', 'ph-SECRET-5');
    await sleep(500);
    const t = s.v.text();
    for (const secret of ['pw-SECRET-1', 'tok-SECRET-2', '123987', 'shown-SECRET-3', 'pin-SECRET-4', 'ph-SECRET-5', 'lab-SECRET-6', 'al-SECRET-7', 'al2-SECRET-10', 'session=abc', 'id_token=zzz', 'a'.repeat(50)]) assert.ok(!t.includes(secret), `${secret} leaked (values=${values})`);
    assert.equal(t.includes('plain-text-value'), values, 'plain value only with values');
    assert.ok(s.v.eventsOf(id).some(e => e.masked), 'masked marker present');
    assert.ok(t.includes('/form?…'), 'query redacted');
    // URLs inside titles: query hidden, blocked URL replaced.
    await p.goto(BASE + '/titled');
    await until(() => s.v.msgs.some(m => m.type === 'tab' && m.tab.tabId === id && m.tab.title.startsWith('Go ')), 5000, 'title');
    const t2 = s.v.text(); assert.ok(!t2.includes('t-SECRET-8') && !t2.includes('t-SECRET-9') && !t2.includes('/secret-login'), 'title cleaned'); assert.ok(t2.includes('[blocked]'));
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
  const live = await hubLive(); const v = await viewer(live.env, live);
  const ctx = await browser.newContext();
  const att = await attachLive(ctx, { live });
  await assert.rejects(attachLive(ctx, { live }), /already attached/);
  const ctx2 = await browser.newContext();
  const both = await Promise.allSettled([attachLive(ctx2, { live }), attachLive(ctx2, { live })]);
  assert.deepEqual(both.map(x => x.status).sort(), ['fulfilled', 'rejected'], 'concurrent attach: one wins');
  await both.find(x => x.status === 'fulfilled').value.detach(); await ctx2.close();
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

test('liveView: attach, second context, close', () => relayHub(async (hub, dir) => {
  const prev = process.env.E2EBOT_STATE_DIR; process.env.E2EBOT_STATE_DIR = dir;
  const env = { hub, dir, views: new Set() };
  try {
    const view = await liveView(null, { open: false, log: () => {} });
    const v = await viewer(env, view.live);
    const c1 = await browser.newContext(); const c2 = await browser.newContext();
    await view.attach(c1); await view.attach(c2);
    await (await c1.newPage()).goto(BASE + '/ok'); await (await c2.newPage()).goto(BASE + '/other');
    await until(() => v.frames.size >= 2, 8000, 'two tabs');
    await view.close(); await until(() => v.u.msgs.some(m => m.t === 'run-removed'), 5000, 'run-removed');
    await assert.rejects(view.attach(c1), /closed/);
    await c1.close(); await c2.close();
  } finally { if (prev === undefined) delete process.env.E2EBOT_STATE_DIR; else process.env.E2EBOT_STATE_DIR = prev; for (const x of env.views) x.ws.terminate(); }
}));

// ---- CLI ---------------------------------------------------------------------------------------------------------
// Async: the test process serves BASE, so a blocking spawnSync would hang the child's page loads.
function exec(args, { env = {}, cwd, timeout = 120000 } = {}) {
  return new Promise(res => {
    const ch = spawn(process.execPath, args, { cwd, env: { ...process.env, E2EBOT_OPEN: '0', ...env } });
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
  for (const [args, re] of [[['open', '--cdp-port', '0', 'http://127.0.0.1:1/'], /--cdp-port needs a port from 1 to 65535/], [['open', '--cdp-port', 'x', 'http://127.0.0.1:1/'], /--cdp-port needs a port from 1 to 65535/], [['run', '--cdp-port', '9', 'x.mjs'], /--cdp-port works only with open/], [['demo', '--cdp-port', '9'], /--cdp-port works only with open/], [['--cdp-port', '9'], /--cdp-port works only with open/]]) {
    r = await cli(args); assert.equal(r.status, 2, args.join(' ')); assert.match(r.stderr, re);
  }
  r = await cli(['--values']); assert.equal(r.status, 2); assert.match(r.stderr, /only --no-open and --port/); // bare command: any other known option
  for (const [args, re] of [[['watch'], /unknown command: watch/], [['nope'], /unknown command: nope/], [['open', '--port', '1', 'http://127.0.0.1:1/'], /unknown option: --port/], [['run', '--bogus', 'x.mjs'], /unknown option: --bogus/], [['--bogus'], /unknown option: --bogus/], [['stop', '--bogus'], /unknown option: --bogus/], [['stop', '--no-open'], /unknown option: --no-open/], [['stop', '--port', '1'], /unknown option: --port/], [['watch', '--help'], /unknown command: watch/], [['--no-open', 'demo', '--help'], /unknown option: --no-open/], [['--bogus', '--version'], /unknown option: --bogus/], [['nope', '-h'], /unknown command: nope/]]) {
    r = await cli(args); assert.equal(r.status, 2, args.join(' ')); assert.match(r.stderr, re); assert.match(r.stderr, /Usage:\n/, 'the full help follows'); assert.equal(r.stdout, '');
  }
  for (const [args, re] of [[['nope'], /unknown command/], [['demo', '--bogus'], /unknown option/], [['demo', 'x'], /no arguments/],
    [['open'], /at least one URL/], [['open', 'not a url'], /not a URL/], [['run'], /needs a script/], [['run', 'missing.mjs'], /not readable/],
    [['run', ROOT], /not a file/], [['demo', '--port', '70000'], /unknown option: --port/], [['demo', '--port'], /unknown option: --port/], [['demo', '--port='], /unknown option: --port=/],
    [['demo', '--block', '--no-ui'], /needs a value/], [['demo', '--block', ' , '], /at least one rule/], [['demo', '--no-open=1'], /unknown option: --no-open=1/]]) {
    r = await cli(args); assert.equal(r.status, 2, args.join(' ')); assert.match(r.stderr, re);
  }
});

test('CLI: --no-open is accepted by demo, open and run (not before the command)', async () => {
  for (const [args, re] of [[['demo', '--no-open', 'x'], /demo takes no arguments/], [['open', '--no-open'], /open needs at least one URL/], [['run', '--no-open'], /run needs a script/], [['run', '--no-open', ROOT], /not a file/]]) {
    const r = await cli(args); assert.equal(r.status, 2, args.join(' ')); assert.match(r.stderr, re); assert.doesNotMatch(r.stderr, /unknown option/);
  }
  const r = await cli(['--no-open', 'demo']); assert.equal(r.status, 2); assert.match(r.stderr, /unknown option: --no-open/);
  assert.match((await cli(['--help'])).stdout, /--no-open +Do not open the e2ebot window by itself \(open, demo: Enter does\)\. +Env: E2EBOT_OPEN=0 \(CI sets it\)/);
});

test('auto-open: the open rule (flag, E2EBOT_OPEN, CI)', async () => {
  const { noWindow } = await import('../src/cli-window.mjs');
  assert.equal(noWindow({ noOpen: true, env: { E2EBOT_OPEN: '1' } }), true); // the flag always wins
  assert.equal(noWindow({ env: {} }), false);
  assert.equal(noWindow({ env: { E2EBOT_OPEN: '0' } }), true);
  assert.equal(noWindow({ env: { CI: 'true' } }), true);
  assert.equal(noWindow({ env: { CI: 'true', E2EBOT_OPEN: '1' } }), false); // E2EBOT_OPEN=1 wins over CI
  assert.equal(noWindow({ noOpen: false, env: { E2EBOT_OPEN: '1' } }), false);
});

const fakeLive = (viewers = 0, state = 'connecting') => {
  const cbs = new Set(); let st = state, v = viewers;
  return { hub: { get state() { return st; } }, closed: false, onState: cb => { cbs.add(cb); return () => cbs.delete(cb); }, waitViewer: async () => v > 0,
    set: s => { st = s; for (const cb of [...cbs]) cb(s); } };
};

test('auto-open: no window while the run is not connected; a viewer means no show; no viewer means one show, once across a reconnect', async () => {
  const { autoOpen } = await import('../src/cli-window.mjs');
  const run = async (live, o) => { const said = []; let shows = 0; autoOpen(live, { show: async () => { shows++; return { state: 'open' }; }, say: m => said.push(m), ...o }); return { said, shows: () => shows }; };
  let live = fakeLive(0), r = await run(live); await sleep(30); assert.equal(r.shows(), 0); assert.deepEqual(r.said, []); // log-only or still connecting
  live.set('connected'); await sleep(30); assert.equal(r.shows(), 1); assert.deepEqual(r.said, ['opened the e2ebot window']);
  live.set('connecting'); live.set('connected'); await sleep(30); assert.equal(r.shows(), 1); assert.equal(r.said.length, 1); // a reconnect does not open it again
  live = fakeLive(1); r = await run(live); live.set('connected'); await sleep(30);
  assert.equal(r.shows(), 0); assert.deepEqual(r.said, ['the e2ebot window is already open: the run shows there']);
  live = fakeLive(0, 'connected'); r = await run(live); await sleep(30); assert.equal(r.shows(), 1); // already connected when it starts
  live = fakeLive(0); r = await run(live, { link: true }); live.set('connected'); await sleep(30);
  assert.equal(r.shows(), 0); assert.deepEqual(r.said, ['--no-open: watch it with "npx e2ebot"']);
  live = fakeLive(1); r = await run(live, { raise: true }); live.set('connected'); await sleep(30); // started in a terminal
  assert.equal(r.shows(), 1); assert.deepEqual(r.said, ['showed the e2ebot window']);
  live = fakeLive(0); r = await run(live, { link: true, raise: true }); live.set('connected'); await sleep(30); // --no-open wins
  assert.equal(r.shows(), 0); assert.deepEqual(r.said, ['--no-open: watch it with "npx e2ebot"']);
});

test('auto-open: a failing show prints the link line; a throwing show prints one line; neither throws', async () => {
  const { autoOpen } = await import('../src/cli-window.mjs');
  for (const [show, re] of [[async () => ({ state: 'failed', why: 'no browser', url: 'http://127.0.0.1:1/#t=x' }), /^could not open the e2ebot window: no browser\n\[e2ebot\] open this link once \(single use, 60 s\): http:\/\/127\.0\.0\.1:1\/#t=x$/], [async () => { throw new Error('boom\nstack'); }, /^could not open the e2ebot window: boom$/], [async () => undefined, /^the hub did not answer the window request; if no window shows up, run "npx e2ebot"$/], [async () => ({ state: 'failed', why: 'page.goto: net::ERR_ABORTED at http://127.0.0.1:1/#t=abcdefghijklmnopqrstuA', url: 'http://127.0.0.1:1/#t=x' }), /^could not open the e2ebot window: page\.goto: net::ERR_ABORTED at http:\/\/127\.0\.0\.1:1\/#t=…\n/]]) {
    const said = []; const live = fakeLive(0, 'connected'); autoOpen(live, { show, say: m => said.push(m) }); await sleep(30);
    assert.equal(said.length, 1); assert.match(said[0], re);
  }
});

test('closed hint: only when the last viewer leaves a run that still streams', async () => {
  const { closedHint } = await import('../src/cli-window.mjs');
  const make = () => { const cbs = new Set(), scbs = new Set(); const live = { hub: { state: 'connected' }, closed: false, n: 0, viewers: () => live.n, onViewers: cb => { cbs.add(cb); return () => cbs.delete(cb); }, onState: cb => { scbs.add(cb); return () => scbs.delete(cb); }, fire: w => { live.n = w ? 1 : 0; for (const cb of [...cbs]) cb(w); }, set: st => { live.hub.state = st; for (const cb of [...scbs]) cb(st); } }; const said = []; closedHint(live, m => said.push(m), 20); return { live, said }; };
  let { live, said } = make(); live.fire(true); live.fire(false); await sleep(60);
  assert.deepEqual(said, ['the e2ebot window was closed; run "npx e2ebot" to open it again']);
  ({ live, said } = make()); live.fire(true); live.fire(false); live.set('connecting'); await sleep(60); assert.deepEqual(said, []); // hub lost: the reconnect line says it
  ({ live, said } = make()); live.fire(true); live.fire(false); live.set('connecting'); live.set('connected'); await sleep(60); assert.deepEqual(said, []); // a fast reconnect too
  ({ live, said } = make()); live.fire(true); live.fire(false); live.closed = true; await sleep(60); assert.deepEqual(said, []); // the run is closing
  ({ live, said } = make()); live.fire(true); live.fire(false); live.fire(true); await sleep(60); assert.deepEqual(said, []); // a viewer came back (reload)
});

test('enter shows: each Enter asks for the window once at a time, only while connected; stop detaches', async () => {
  const { enterShows } = await import('../src/cli-window.mjs');
  const { EventEmitter } = await import('node:events');
  const input = new EventEmitter(), signals = new EventEmitter(), said = [], live = { closed: false, hub: { state: 'connected' } }; let shows = 0, release;
  const stop = enterShows(live, { input, signals, foreground: () => true, say: m => said.push(m), show: () => { shows++; return new Promise(r => { release = () => r({ state: 'open' }); }); } });
  input.emit('data', 'abc'); assert.equal(shows, 0); // no Enter yet
  input.emit('data', '\n'); input.emit('data', '\n'); assert.equal(shows, 1); // one request at a time
  release(); await sleep(10); assert.deepEqual(said, ['the e2ebot window is open']);
  live.hub.state = 'connecting'; input.emit('data', '\n'); assert.equal(shows, 1); assert.match(said[1], /^not connected to the e2ebot hub/);
  live.hub.state = 'connected'; stop(); input.emit('data', '\n'); assert.equal(shows, 1); assert.equal(input.listenerCount('data'), 0);
  assert.equal(signals.listenerCount('SIGCONT'), 0);
  live.closed = true; enterShows(live, { input, signals, foreground: () => true, say: m => said.push(m), show: async () => { shows++; } }); input.emit('data', '\n'); assert.equal(shows, 1); // a closing run
});

test('enter shows: a background job never reads the terminal; SIGCONT checks again', async () => {
  const { enterShows, terminalJob } = await import('../src/cli-window.mjs');
  const { EventEmitter } = await import('node:events');
  const input = new EventEmitter(), signals = new EventEmitter(); let fg = false;
  enterShows({ closed: false, hub: { state: 'connected' } }, { input, signals, foreground: () => fg, say: () => {}, show: async () => ({ state: 'open' }) });
  assert.equal(input.listenerCount('data'), 0); // started with &
  fg = true; signals.emit('SIGCONT'); assert.equal(input.listenerCount('data'), 1); // fg
  signals.emit('SIGCONT'); assert.equal(input.listenerCount('data'), 1); // no double listener
  fg = false; signals.emit('SIGCONT'); assert.equal(input.listenerCount('data'), 0); // Ctrl-Z then bg
  assert.ok(['fg', 'bg', null].includes(terminalJob())); // depends on the terminal that runs the suite
  const path0 = process.env.PATH; process.env.PATH = '/nonexistent';
  try { assert.equal(terminalJob(), null); } finally { process.env.PATH = path0; } // no ps: cannot tell
});

test('enter shows: fg of a running job (no SIGCONT) is caught by the poll', async () => {
  const { enterShows } = await import('../src/cli-window.mjs');
  const { EventEmitter } = await import('node:events');
  const input = new EventEmitter(), signals = new EventEmitter(); let fg = false, checks = 0;
  const stop = enterShows({ closed: false, hub: { state: 'connected' } }, { input, signals, every: 20, foreground: () => { checks++; return fg; }, say: () => {}, show: async () => ({ state: 'open' }) });
  assert.equal(input.listenerCount('data'), 0);
  fg = true; await new Promise(r => setTimeout(r, 80));
  assert.equal(input.listenerCount('data'), 1);
  const n = checks; await new Promise(r => setTimeout(r, 80)); assert.equal(checks, n); // no poll while it reads
  fg = false; signals.emit('SIGCONT'); assert.equal(input.listenerCount('data'), 0);
  stop(); const m = checks; await new Promise(r => setTimeout(r, 80)); assert.equal(checks, m); // stop ends the poll
});

test('enter shows: a log-only run stops reading and polling for good', async () => {
  const { enterShows } = await import('../src/cli-window.mjs');
  const { EventEmitter } = await import('node:events');
  const input = new EventEmitter(), signals = new EventEmitter(), cbs = new Set(); let fg = false, checks = 0;
  const live = { closed: false, hub: { state: 'connected' }, onState: cb => { cbs.add(cb); return () => cbs.delete(cb); } };
  enterShows(live, { input, signals, every: 20, foreground: () => { checks++; return fg; }, say: () => {}, show: async () => ({ state: 'open' }) });
  for (const cb of [...cbs]) cb('log-only'); // npx e2ebot stop
  const n = checks; fg = true; await new Promise(r => setTimeout(r, 80)); signals.emit('SIGCONT');
  assert.equal(checks, n); assert.equal(input.listenerCount('data'), 0); assert.equal(signals.listenerCount('SIGCONT'), 0); assert.equal(cbs.size, 0);
});

test('auto-open: a run that streams nothing settles at once and prints nothing', async () => {
  const { autoOpen } = await import('../src/cli-window.mjs');
  for (const st of ['log-only', 'closed']) {
    const said = []; let shows = 0; const live = fakeLive(0, st); const t = Date.now();
    await autoOpen(live, { show: async () => { shows++; }, say: m => said.push(m) }).done; assert.ok(Date.now() - t < 500); assert.equal(shows, 0); assert.deepEqual(said, []);
  }
  const said = []; const live = fakeLive(0, 'connecting'); const job = autoOpen(live, { show: async () => { throw new Error('no'); }, say: m => said.push(m) });
  live.set('log-only'); await job.done; live.set('connected'); await sleep(30); assert.deepEqual(said, []);
});

test('auto-open: no show and no line when the run closed or stopped streaming while waiting for a viewer', async () => {
  const { autoOpen } = await import('../src/cli-window.mjs');
  for (const end of [live => { live.closed = true; }, live => live.set('log-only')]) {
    const said = []; let shows = 0, release; const live = fakeLive(0, 'connected'); live.waitViewer = () => new Promise(r => { release = r; });
    const job = autoOpen(live, { show: async () => { shows++; return { state: 'open' }; }, say: m => said.push(m) });
    end(live); release(false); await job.done; assert.equal(shows, 0); assert.deepEqual(said, []);
  }
});

test('auto-open: showWindow sends the focus flag; the run asks without focus', async () => {
  const { showWindow } = await import('../src/cli-window.mjs');
  const dir = hubDir(); const seen = [];
  const hub = await startHub({ dir, port: 0, _window: { headless: true, openUrl: () => {}, launch: async () => { throw new Error('x'); } } });
  try {
    process.env.E2EBOT_CHROME_EXE = process.execPath; const orig = hub.window.show; hub.window.show = async (...a) => { seen.push(a); return orig.apply(hub.window, a); };
    await showWindow(dir, () => {}, false); await showWindow(dir, () => {});
  } finally { delete process.env.E2EBOT_CHROME_EXE; await hub.close(); fs.rmSync(dir, { recursive: true, force: true }); }
  assert.deepEqual(seen.map(a => a[0]), [false, true]);
});

test('CLI open: the loaded line cleans the URL (and --full-urls keeps it); the streaming line follows within 2 s (--no-ui and --no-open)', async () => {
  const env = { E2EBOT_STATE_DIR: fs.mkdtempSync(path.join(os.tmpdir(), 'e2ebot-openurl-')), E2EBOT_OPEN: '0' };
  const url = 'data:text/html,review#access_token=phase-e-review-secret';
  for (const [extra, secret] of [[['--no-ui'], false], [['--no-ui', '--full-urls'], true], [['--no-open'], false]]) {
    let tLoaded = 0, tStream = 0;
    const out = await new Promise(res => { const c = spawn(process.execPath, [BIN, 'open', ...extra, url], { env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'] }); let o = ''; c.stdout.on('data', d => { o += d; if (!tLoaded && /loaded/.test(o)) tLoaded = Date.now(); if (!tStream && /streaming/.test(o)) { tStream = Date.now(); c.kill('SIGINT'); } }); c.on('close', () => res(o)); });
    assert.match(out, /loaded data:/); assert.equal(out.includes('phase-e-review-secret'), secret); assert.match(out, /streaming 1 tab/);
    assert.ok(tStream - tLoaded < 2000, extra.join(' ') + ' gap ' + (tStream - tLoaded) + ' ms'); console.log('  gap ' + extra.join(' ') + ': ' + (tStream - tLoaded) + ' ms');
  }
  await cliOut(['stop'], { ...process.env, ...env }).catch(() => {});
});

test('CLI (hub mode): --port on demo/open/run is an unknown option; E2EBOT_PORT is not read; a script arg named --port is still the script\'s', async () => {
  const hub = { E2EBOT_STATE_DIR: fs.mkdtempSync(path.join(os.tmpdir(), 'e2ebot-cliport-')) };
  const script = path.join(hub.E2EBOT_STATE_DIR, 's.mjs'); fs.writeFileSync(script, 'export default async ({ args }) => { console.log("ARGS " + JSON.stringify(args)); };\n');
  for (const args of [['run', '--port', '1', script], ['open', '--port=0', 'http://127.0.0.1:1/'], ['demo', '--port', '3000'], ['demo', '--port'], ['--port', '1', 'run', script], ['--no-open', 'open', 'http://127.0.0.1:1/']]) {
    const r = await cli(args, hub); assert.equal(r.status, 2, args.join(' ')); assert.match(r.stderr, /^e2ebot: unknown option: --(port|no-open)/); assert.match(r.stderr, /Usage:/);
  }
  const ok = await cli(['run', '--no-ui', script, '--port', '1'], hub); assert.equal(ok.status, 0, ok.stderr); assert.match(ok.stdout, /ARGS \["--port","1"\]/);
  const env = await cli(['run', '--no-ui', script], { ...hub, E2EBOT_PORT: 'abc', E2E_BOT_PORT: 'abc' }); assert.equal(env.status, 0, 'E2EBOT_PORT is not read'); assert.doesNotMatch(env.stderr, /port|deprecated/i);
  assert.deepEqual(fs.readdirSync(hub.E2EBOT_STATE_DIR).filter(f => f === 'ui.json'), [], '--no-ui starts no hub');
});

test('CLI run: script gets args (including option-like ones) and exits 0', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'e2ebot-run-'));
  const script = path.join(dir, 's.mjs');
  fs.writeFileSync(script, `export default async ({ page, args, live }) => { await page.goto(${JSON.stringify(BASE + '/ok')}); console.log('ARGS=' + JSON.stringify(args) + ' PORT=' + live.port); };`);
  const hd = hubDir(), he = cliHub(hd); // its own hub, stopped below
  const r = await cli(['run', script, '--block', 'x', '--', 'y'], he); await cliOut(['stop'], { ...process.env, ...he }).catch(() => {});
  const noDefault = path.join(dir, 'n.mjs'); fs.writeFileSync(noDefault, 'export const x = 1;');
  const bad = await cli(['run', noDefault], he); await cliOut(['stop'], he).catch(() => {});
  fs.rmSync(dir, { recursive: true });
  assert.equal(bad.status, 1); assert.match(bad.stderr, /default/);
  assert.equal(r.status, 0, r.stderr); assert.match(r.stdout, /ARGS=\["--block","x","--","y"\]/); assert.match(r.stdout, /PORT=null/, 'a run has no port of its own');
});

test('CLI demo: streams, keeps the login tab dark, SIGINT ends the run (run-removed) and exits 130', async () => {
  const dir = hubDir(), env = cliHub(dir);
  const ch = spawn(process.execPath, [BIN, 'demo'], { env });
  let out = ''; ch.stdout.on('data', d => { out += d; }); ch.stderr.on('data', d => { out += d; });
  const views = new Set();
  try {
  await until(() => /connected to the e2ebot hub on 127\.0\.0\.1:(\d+)/.test(out), 30000, 'hub line');
  const port = +out.match(/connected to the e2ebot hub on 127\.0\.0\.1:(\d+)/)[1];
  const v = await viewer({ hub: { port }, dir, views }, null);
  await until(() => v.msgs.some(m => m.type === 'blocked'), 20000, 'login tab blocked');
  await sleep(3000);
  const loginId = v.msgs.find(m => m.type === 'blocked').tabId;
  const t = v.textBut('blocked');
  assert.ok(v.msgs.find(m => m.type === 'blocked').url.endsWith('/test/login'), 'the blocked message names the login URL');
  assert.ok(!t.includes('/test/login') && !v.text().includes('demo-user'), 'login page never streamed');
  assert.ok(!t.includes('not-a-secret'), 'password masked even with values');
  assert.equal(v.frames.get(loginId) || 0, 0);
  assert.ok([...v.frames.values()].reduce((a, b) => a + b, 0) > 10, 'frames streamed');
  const code = new Promise(r => ch.on('exit', c => r(c)));
  ch.kill('SIGINT');
  assert.equal(await code, 130, out.slice(-500));
  await until(() => v.u.msgs.some(m => m.t === 'run-removed'), 3000, 'run-removed');
  } finally { for (const x of views) x.ws.terminate(); ch.kill('SIGKILL'); await cliOut(['stop'], env).catch(() => {}); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('launchPersistentChromium: a profile keeps its storage between launches; a profile in use is refused; CLI --profile', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'e2ebot-prof-'));
  try {
    const profile = path.join(dir, 'p', 'q'); // created when missing
    const exits = process.listenerCount('exit');
    let ctx = await launchPersistentChromium(profile);
    try {
      assert.equal(ctx.pages().length, 1, 'blank first page');
      const pg = ctx.pages()[0]; await pg.goto(BASE + '/ok'); await pg.evaluate(() => localStorage.setItem('k', 'kept'));
      await assert.rejects(launchPersistentChromium(profile), e => e.code === 'PROFILE_IN_USE' && /is in use by another browser/.test(e.message));
    } finally { await ctx.close(); }
    ctx = await launchPersistentChromium(profile);
    try { const pg = ctx.pages()[0]; await pg.goto(BASE + '/ok'); assert.equal(await pg.evaluate(() => localStorage.getItem('k')), 'kept'); } finally { await ctx.close(); }
    assert.equal(process.listenerCount('exit'), exits, 'a closed context leaves no exit listener behind');
    let r = await cli(['open', '--profile']); assert.equal(r.status, 2); assert.match(r.stderr, /--profile needs a value/);
    const script = path.join(dir, 's.mjs');
    fs.writeFileSync(script, `export default async ({ context, page }) => { await page.goto(${JSON.stringify(BASE + '/ok')}); console.log('PAGES=' + context.pages().length + ' KEPT=' + await page.evaluate(() => localStorage.getItem('k'))); };`);
    const hd = hubDir(), he = cliHub(hd); // its own hub, stopped in the finally
    r = await cli(['run', '--profile', profile, script], he);
    assert.equal(r.status, 0, r.stderr); assert.match(r.stdout, /PAGES=1 KEPT=kept/, 'the blank first page is reused, the profile is the one given');
    r = await cli(['run', script], { ...he, E2EBOT_PROFILE: profile }); assert.equal(r.status, 0, r.stderr); assert.match(r.stdout, /KEPT=kept/, 'E2EBOT_PROFILE');
    const busy = await launchPersistentChromium(profile);
    try { r = await cli(['run', '--profile', profile, script], he); assert.equal(r.status, 1); assert.match(r.stderr, /is in use by another browser/); } finally { await busy.close(); await cliOut(['stop'], { ...process.env, ...he }).catch(() => {}); }
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('launchPersistentChromium: a browser that closes by itself releases the profile lock and the exit listener', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'e2ebot-close-'));
  const exits = process.listenerCount('exit');
  const ctx = await launchPersistentChromium(dir);
  try {
    const cdp = await ctx.newCDPSession(ctx.pages()[0]);
    await Promise.all([ctx.waitForEvent('close', { timeout: 10000 }), cdp.send('Browser.close').catch(() => {})]);
    assert.equal(fs.existsSync(path.join(dir, '.e2ebot.lock')), false, 'lock released');
    assert.equal(process.listenerCount('exit'), exits, 'exit listener removed');
    const again = await launchPersistentChromium(dir); await again.close(); // the same process can launch the profile again
  } finally { await ctx.close().catch(() => {}); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('launchPersistentChromium: lock is atomic; a stale lock (dead pid) is taken over; a symlinked lock is refused', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'e2ebot-lock-'));
  try {
    const profile = path.join(dir, 'p'); const lock = path.join(profile, '.e2ebot.lock');
    const first = await launchPersistentChromium(profile);
    try {
      const [a, b] = await Promise.allSettled([launchPersistentChromium(profile), launchPersistentChromium(profile)]);
      for (const r of [a, b]) { assert.equal(r.status, 'rejected'); assert.equal(r.reason.code, 'PROFILE_IN_USE'); }
      assert.equal(fs.readFileSync(lock, 'utf8'), String(process.pid), 'the holder keeps its lock');
    } finally { await first.close(); }
    assert.ok(!fs.existsSync(lock), 'lock removed on close');
    const dead = spawn(process.execPath, ['-e', '']); await new Promise(r => dead.on('exit', r));
    fs.writeFileSync(lock, String(dead.pid));
    const again = await launchPersistentChromium(profile); // stale: taken over
    try { assert.equal(fs.readFileSync(lock, 'utf8'), String(process.pid)); } finally { await again.close(); }
    for (const junk of ['', 'garbage', ' ']) { // an empty or unparseable lock is never stale: fail closed
      fs.writeFileSync(lock, junk);
      await assert.rejects(launchPersistentChromium(profile), e => e.code === 'PROFILE_IN_USE', JSON.stringify(junk));
      assert.equal(fs.readFileSync(lock, 'utf8'), junk, 'the unreadable lock is left alone'); fs.unlinkSync(lock);
    }
    assert.deepEqual(fs.readdirSync(profile).filter(f => f.startsWith('.e2ebot.lock.')), [], 'no temp file left behind');
    const target = path.join(dir, 'target'); fs.writeFileSync(target, String(dead.pid)); fs.symlinkSync(target, lock);
    await assert.rejects(launchPersistentChromium(profile), e => e.code === 'PROFILE_IN_USE');
    assert.equal(fs.readFileSync(target, 'utf8'), String(dead.pid), 'symlink target untouched'); assert.ok(fs.lstatSync(lock).isSymbolicLink(), 'symlink not removed');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('launchPersistentChromium: two processes racing for one new profile: exactly one wins, the other gets PROFILE_IN_USE', { timeout: 60000 }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'e2ebot-race-'));
  const idx = pathToFileURL(path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'src', 'index.mjs')).href;
  const child = `import fs from 'node:fs'; import { launchPersistentChromium } from ${JSON.stringify(idx)};
    const [profile, go] = process.argv.slice(1); while (!fs.existsSync(go)) await new Promise(r => setTimeout(r, 2));
    try { const c = await launchPersistentChromium(profile); console.log('RESULT=OK'); await new Promise(r => setTimeout(r, 1500)); await c.close(); }
    catch (e) { console.log('RESULT=' + (e.code || e.message)); }`;
  try {
    for (let round = 0; round < 3; round++) {
      const profile = path.join(dir, 'p' + round), go = path.join(dir, 'go' + round);
      const run = () => new Promise(res => { let out = ''; const ch = spawn(process.execPath, ['--input-type=module', '-e', child, profile, go], { stdio: ['ignore', 'pipe', 'inherit'] }); ch.stdout.on('data', d => out += d); ch.on('exit', () => res(out)); });
      const both = Promise.all([run(), run()]);
      await sleep(1500); fs.writeFileSync(go, '');
      const outs = (await both).map(o => /RESULT=(\S+)/.exec(o)?.[1]).sort();
      assert.deepEqual(outs, ['OK', 'PROFILE_IN_USE'], `round ${round}: ${outs}`);
    }
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

// ---- Playwright Test fixture -------------------------------------------------------------------------------------
// ---- labels ---
const mode = f => fs.statSync(f).mode & 0o777;
test('cleanLabel strips control characters, trims and caps', () => {
  assert.equal(cleanLabel('  a\u0000b\n c '), 'ab c');
  assert.equal(cleanLabel('x'.repeat(300)).length, 120);
  assert.equal(cleanLabel(undefined), '');
});

test('defaultLabel: repo branch, worktree, detached HEAD, no repo, never throws', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'e2ebot-lab-'));
  try {
    const repo = path.join(root, 'shop'); fs.mkdirSync(path.join(repo, '.git'), { recursive: true }); fs.mkdirSync(path.join(repo, 'src/deep'), { recursive: true });
    fs.writeFileSync(path.join(repo, '.git/HEAD'), 'ref: refs/heads/feature/x\n');
    assert.equal(defaultLabel(path.join(repo, 'src/deep')), 'deep · feature/x');
    assert.equal(defaultLabel(repo), 'shop · feature/x');
    const gd = path.join(repo, '.git/worktrees/wt'); fs.mkdirSync(gd, { recursive: true }); fs.writeFileSync(path.join(gd, 'HEAD'), 'ref: refs/heads/wt-branch\n');
    const wt = path.join(root, 'wt'); fs.mkdirSync(wt); fs.writeFileSync(path.join(wt, '.git'), `gitdir: ${gd}\n`);
    assert.equal(defaultLabel(wt), 'wt · wt-branch');
    fs.writeFileSync(path.join(repo, '.git/HEAD'), '0123456789abcdef0123456789abcdef01234567\n');
    assert.equal(defaultLabel(repo), 'shop · 0123456');
    fs.writeFileSync(path.join(repo, '.git/HEAD'), 'garbage');
    assert.equal(defaultLabel(repo), 'shop');
    fs.rmSync(path.join(repo, '.git'), { recursive: true }); // no repo above (the temp dir is outside any checkout)
    assert.equal(defaultLabel(repo), 'shop');
    assert.equal(defaultLabel(path.join(root, 'missing')), 'missing');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

// ---- hub ---------------------------------------------------------------------------------------------------------
const hubDirs = new Set([fs.realpathSync(STATE)]);
const hubDir = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'e2ebot-hub-')); fs.chmodSync(d, 0o700); hubDirs.add(fs.realpathSync(d)); return d; };
// No `__hub-serve` of this suite (its --state-dir is one of our temp dirs) may outlive the suite: signal it, wait for it to exit (SIGKILL after 3 s), and report what was left.
async function endOfSuiteScan() {
  const scan = () => execFileSync('ps', ['-axo', 'pid=,command='], { encoding: 'utf8' }).split('\n').filter(l => l.includes('__hub-serve')).map(l => ({ pid: Number(l.trim().split(/\s+/)[0]), cmd: l })).filter(x => { const m = x.cmd.match(/--state-dir[= ](\S+)/); if (!m) return false; try { return hubDirs.has(fs.realpathSync(m[1])); } catch { return hubDirs.has(m[1]); } });
  const left = scan(); for (const x of left) { try { process.kill(x.pid); } catch {} }
  const gone = async ms => { const t0 = Date.now(); while (Date.now() - t0 < ms) { if (!left.some(x => { try { process.kill(x.pid, 0); return true; } catch { return false; } })) return true; await new Promise(r => setTimeout(r, 50)); } return false; };
  if (!await gone(3000)) { for (const x of left) { try { process.kill(x.pid, 'SIGKILL'); } catch {} } await gone(3000); }
  return left.map(x => x.cmd);
}
// Watchdog: the suite always ends. A hung test (a promise that never settles, a server left open) would keep the process alive for ever; it still runs the scan first.
setTimeout(async () => { console.error('test/run.mjs: suite watchdog (30 min): a test hangs'); const left = await endOfSuiteScan().catch(() => []); if (left.length) console.error('test/run.mjs: __hub-serve left behind and killed: ' + left.join(' | ')); process.exit(1); }, 30 * 60 * 1000).unref();
after(async () => { assert.deepEqual(await endOfSuiteScan(), [], 'a real __hub-serve of this suite outlived it'); });

const hubGet = (port, { method = 'GET', url = '/', headers = {}, host = `127.0.0.1:${port}` } = {}) => new Promise((res, rej) => {
  const r = http.request({ host: '127.0.0.1', port, method, path: url, headers: { ...headers, host } }, m => { let b = ''; m.on('data', d => { b += d; }); m.on('end', () => res({ status: m.statusCode, headers: m.headers, body: b })); });
  r.on('error', rej); r.end();
});
const hubListening = port => new Promise(r => { const s = net.connect(port, '127.0.0.1'); s.on('connect', () => { s.destroy(); r(true); }); s.on('error', () => r(false)); });
const hubWith = async (fn, opts = {}) => {
  const dir = hubDir(); let hub;
  try { hub = await startHub({ dir, port: 0, ...opts }); await fn(hub, dir); }
  finally { await hub?.close(); fs.rmSync(dir, { recursive: true, force: true }); }
};

test('hub: starts, writes a private ui.json, answers /status, close cleans up', () => hubWith(async (hub, dir) => {
  const f = path.join(dir, 'ui.json');
  if (process.platform !== 'win32') assert.equal(fs.statSync(f).mode & 0o777, 0o600);
  const info = readHubInfo(dir);
  assert.ok(info); assert.equal(info.port, hub.port); assert.equal(info.pid, process.pid); assert.equal(info.generation, hub.generation);
  const r = await hubGet(hub.port, { url: '/status' });
  assert.equal(r.status, 200); assert.equal(JSON.parse(r.body).generation, hub.generation); assert.equal(JSON.parse(r.body).app, 'e2ebot-hub');
  assert.equal(r.headers['cache-control'], 'no-store');
  const realSet = globalThis.setTimeout; let deadline = null;
  globalThis.setTimeout = (fn, ms, ...r) => { const h = realSet(fn, ms, ...r); if (ms === 5000) deadline = h; return h; };
  try { await hub.close(); } finally { globalThis.setTimeout = realSet; }
  try { assert.ok(!deadline || deadline._destroyed, 'the window deadline timer is cleared'); } finally { if (deadline) clearTimeout(deadline); }
  assert.ok(!fs.existsSync(f)); assert.equal(await hubListening(hub.port), false);
}));

test('hub: a second start on the same dir is refused; a stale ui.json is overwritten', () => hubWith(async (hub, dir) => {
  await assert.rejects(startHub({ dir, port: 0 }), HubBusyError, 'live hub');
  await assert.rejects(startHub({ dir, port: hub.port }), HubBusyError);
  assert.equal(readHubInfo(dir).generation, hub.generation, 'the holder keeps its record');
  await hub.close();
  fs.writeFileSync(path.join(dir, 'ui.json'), JSON.stringify({ app: 'e2ebot-hub', pid: 99999999, port: 4000, key: 'A'.repeat(43), version: '1', proto: 1, generation: 'b'.repeat(32) }), { mode: 0o600 });
  const h2 = await startHub({ dir, port: 0 });
  try { assert.equal(readHubInfo(dir).generation, h2.generation); assert.equal(readHubInfo(dir).pid, process.pid); } finally { await h2.close(); }
}));

test('hub: invalid options are a TypeError even while another hub holds the dir; a failure after the lock frees it', async () => {
  const dir = hubDir(), hub = await startHub({ dir, port: 0, idleMs: 60000 });
  try {
    for (const o of [{ idleMs: -1 }, { pingMs: 0 }, { closeGraceMs: 1.5 }]) await assert.rejects(startHub({ dir, port: 0, ...o }), e => e instanceof TypeError && !(e instanceof HubBusyError), JSON.stringify(o));
    await hub.close();
    await assert.rejects(startHub({ dir, port: 0, _afterLock: () => { throw new Error('init boom'); } }), /init boom/);
    const h2 = await startHub({ dir, port: 0 }); await h2.close();
    await assert.rejects(startHub({ dir, port: 0, _genKey: () => { throw new Error('key boom'); } }), /key boom/); // key generation never sits between taking the lock and the protected block
    const h3 = await startHub({ dir, port: 0 }); await h3.close();
    // the socket layer started, a later step throws, and a cleanup step throws too: the lock is still released, and the first error is the one reported
    await assert.rejects(startHub({ dir, port: 0, _afterSockets: () => { throw new Error('late boom'); }, _inCleanup: () => { throw new Error('cleanup boom'); } }), /cleanup boom|late boom/);
    const h4 = await startHub({ dir, port: 0 }); await h4.close();
  } finally { await hub.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('hub: Node floor for the Linux abstract lock', () => {
  for (const [v, ok] of [['20.7.0', false], ['20.8.0', true], ['22.0.0', true], ['18.19.0', false]]) assert.equal(hubNodeOk('linux', v), ok, v);
  assert.equal(hubNodeOk('darwin', '20.0.0'), true); assert.equal(hubNodeOk('win32', '20.0.0'), true);
});

test('hub lock: the Node floor decision is taken by acquireHubLock itself', async () => {
  await assert.rejects(acquireHubLock('/nonexistent', { _platform: 'linux', _version: '20.7.0' }), /Node >= 20\.8 on Linux/);
  const dir = hubDir();
  try { const l = await acquireHubLock(dir, { _platform: 'darwin', _version: '18.0.0' }); await l.release(); } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('hub lock: a failing fchmod closes the fd, so a retry takes the lock', { skip: process.platform !== 'darwin' && process.platform !== 'freebsd' }, async () => {
  const dir = hubDir();
  try {
    await assert.rejects(acquireHubLock(dir, { _fchmod: () => { throw new Error('fchmod boom'); } }), /fchmod boom/);
    const l = await acquireHubLock(dir); // a leaked fd would still hold the flock: HubBusyError
    try { await assert.rejects(acquireHubLock(dir), HubBusyError, 'the lock is really held now'); } finally { await l.release(); }
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('hub: lock names per platform', () => {
  const sha = s => crypto.createHash('sha256').update(s).digest('hex').slice(0, 32);
  assert.equal(lockName('darwin', '/d', 501), path.join('/d', 'hub.lock')); assert.equal(lockName('freebsd', '/d', 1), path.join('/d', 'hub.lock'));
  assert.equal(lockName('linux', '/d', 1000), `\0e2ebot-hub-1000-${sha('/d')}`);
  assert.equal(lockName('win32', 'C:\\d', 'bob'), `\\\\.\\pipe\\e2ebot-hub-${sha('bobc:\\d')}`);
  assert.equal(lockName('win32', 'C:\\Users\\Bob', 'bob'), lockName('win32', 'c:\\users\\BOB', 'bob'), 'case variants of the dir: one name');
  assert.equal(lockName('linux', '/D', 1) === lockName('linux', '/d', 1), false, 'linux is case-sensitive');
  assert.notEqual(lockName('linux', '/d', 1), lockName('linux', '/e', 1)); assert.notEqual(lockName('linux', '/d', 1), lockName('linux', '/d', 2));
  assert.notEqual(lockName('win32', 'C:\\d', 'a'), lockName('win32', 'C:\\d', 'b'));
  assert.equal(lockName('aix', '/d', 1), null);
});

// Hubs as child processes: the lock is held by the process and the kernel frees it.
const hubChild = dir => {
  const p = spawn(process.execPath, [path.join(ROOT, 'bin/e2ebot.mjs'), '__hub-serve', '--port', '0'], { env: { ...process.env, E2EBOT_STATE_DIR: dir }, stdio: ['ignore', 'ignore', 'pipe'] });
  const c = { p, err: '', exited: new Promise(r => p.on('exit', (code, sig) => r({ code, sig }))) };
  p.stderr.on('data', d => { c.err += d; });
  c.up = () => /hub on http/.test(c.err); c.busy = () => /already runs/.test(c.err);
  return c;
};
const settled = c => until(() => c.up() || c.busy(), 10000, 'hub or busy line');
const killAll = cs => Promise.all(cs.map(async c => { c.p.kill('SIGKILL'); await c.exited; }));

test('hub: two processes started together: one holds the lock, the other exits 75 busy', async () => {
  const dir = hubDir(); const cs = [hubChild(dir), hubChild(dir)];
  try {
    await Promise.all(cs.map(settled));
    const up = cs.filter(c => c.up()), busy = cs.filter(c => c.busy());
    assert.equal(up.length, 1); assert.equal(busy.length, 1);
    assert.deepEqual(await busy[0].exited, { code: 75, sig: null });
    assert.equal(readHubInfo(dir).pid, up[0].p.pid, 'ui.json is the holder\'s');
    assert.equal(up[0].p.exitCode, null, 'the holder keeps running');
  } finally { await killAll(cs); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('hub: after SIGKILL of the holder a new hub starts at once', async () => {
  const dir = hubDir(); const a = hubChild(dir); let b;
  try {
    await settled(a); assert.ok(a.up());
    a.p.kill('SIGKILL'); await a.exited;
    assert.ok(readHubInfo(dir), 'the dead hub left its ui.json'); // stale, overwritten below
    const t = Date.now(); b = hubChild(dir); await settled(b);
    assert.ok(b.up(), b.err); assert.ok(Date.now() - t < 5000, 'no wait');
    assert.equal(readHubInfo(dir).pid, b.p.pid);
  } finally { await killAll([a, ...(b ? [b] : [])]); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('hub: a hub stopped while another starts: the second ends up the only one with its record', { skip: process.platform === 'win32' && 'SIGTERM kills a Windows process without a graceful stop' }, async () => {
  const dir = hubDir(); const a = hubChild(dir); const all = [a];
  try {
    await settled(a); assert.ok(a.up());
    a.p.kill('SIGTERM');
    let b; // retried while a still holds the lock (busy exits 0)
    for (let i = 0; i < 100; i++) { b = hubChild(dir); all.push(b); await settled(b); if (b.up()) break; await b.exited; await sleep(20); }
    assert.ok(b.up(), 'second hub started'); assert.deepEqual(await a.exited, { code: 0, sig: null });
    const info = readHubInfo(dir); assert.equal(info.pid, b.p.pid);
    const st = JSON.parse((await hubGet(info.port, { url: '/status' })).body);
    assert.equal(st.generation, info.generation);
    assert.equal(all.filter(c => c.p.exitCode === null && c.p.signalCode === null).length, 1, 'one hub left');
  } finally { await killAll(all); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('hub: a start under umask 0777 still writes a readable 0600 ui.json', { skip: process.platform === 'win32' }, async () => {
  const dir = hubDir(); const um = process.umask(0o777); let hub;
  try { hub = await startHub({ dir, port: 0 }); process.umask(um); assert.equal(mode(path.join(dir, 'ui.json')), 0o600); assert.equal(readHubInfo(dir).pid, process.pid); }
  finally { process.umask(um); await hub?.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('hub: constants', async () => {
  assert.equal(HUB_PORT, 3223); assert.equal(HUB_PROTO, 2);
  await hubWith(async hub => assert.equal(JSON.parse((await hubGet(hub.port, { url: '/status' })).body).proto, HUB_PROTO));
});

test('hub: a held preferred port falls back to a free one', async () => {
  const hold = http.createServer(); await new Promise(r => hold.listen(0, '127.0.0.1', r));
  try { await hubWith(async (hub, dir) => { assert.notEqual(hub.port, hold.address().port); assert.equal(readHubInfo(dir).port, hub.port); }, { port: hold.address().port }); }
  finally { await new Promise(r => hold.close(r)); }
});

test('hub: HTTP checks (Host, Origin, Fetch Metadata, methods, static map, headers)', () => hubWith(async hub => {
  const p = hub.port, o = `http://127.0.0.1:${p}`;
  assert.equal((await hubGet(p, { host: 'evil.test' })).status, 421);
  assert.equal((await hubGet(p, { host: `localhost:${p}` })).status, 421);
  assert.equal((await hubGet(p, { headers: { origin: 'https://evil.test' } })).status, 403);
  assert.equal((await hubGet(p, { headers: { 'sec-fetch-site': 'cross-site' } })).status, 403);
  assert.equal((await hubGet(p, { headers: { origin: o, 'sec-fetch-site': 'same-origin' } })).status, 200);
  assert.equal((await hubGet(p, { method: 'POST' })).status, 405);
  for (const u of ['/../package.json', '/src/hub.mjs', '/%2e%2e/package.json', '/local.html', '/__proto__', '/constructor']) assert.equal((await hubGet(p, { url: u })).status, 404, u);
  const r = await hubGet(p);
  assert.equal(r.status, 200); assert.match(r.headers['content-type'], /^text\/html; charset=utf-8$/);
  assert.match(r.headers['content-security-policy'], /default-src 'none'.*connect-src 'self' ws:\/\/127\.0\.0\.1:\d+.*frame-ancestors 'none'/);
  for (const [k, v] of [['x-content-type-options', 'nosniff'], ['referrer-policy', 'no-referrer'], ['cache-control', 'no-store'], ['cross-origin-resource-policy', 'same-origin'], ['cross-origin-opener-policy', 'same-origin']]) assert.equal(r.headers[k], v);
  assert.equal((await hubGet(p, { url: '/dashboard.js?v=1' })).status, 200);
  assert.match((await hubGet(p, { url: '/dashboard.css' })).headers['content-type'], /^text\/css/);
  assert.ok((await hubGet(p, { url: '/nope' })).headers['content-security-policy'], 'errors carry the headers');
  const sec = h => Object.fromEntries(SEC.map(k => [k, h[k.toLowerCase()]]));
  const want = sec(r.headers);
  for (const [k, v] of Object.entries(want)) assert.ok(v, k);
  for (const [name, x] of [['404', await hubGet(p, { url: '/nope' })], ['405', await hubGet(p, { method: 'POST' })], ['421', await hubGet(p, { host: 'evil.test' })], ['status', await hubGet(p, { url: '/status' })]]) assert.deepEqual(sec(x.headers), want, name);
  assert.equal((await hubGet(p, { host: 'evil.test' })).body, ''); assert.equal((await hubGet(p, { method: 'HEAD' })).body, '');
  assert.equal((await hubGet(p, { method: 'HEAD' })).status, 200);
}));

const SEC = ['Content-Security-Policy', 'X-Content-Type-Options', 'Referrer-Policy', 'Cache-Control', 'Cross-Origin-Resource-Policy', 'Cross-Origin-Opener-Policy'];
// Raw TCP: sends `text`, returns everything the hub writes until it closes the socket (or `ms` pass).
const rawHttp = (port, text, ms = 3000) => new Promise(res => {
  const s = net.connect(port, '127.0.0.1'); let out = ''; const t0 = Date.now();
  const done = () => { clearTimeout(t); s.destroy(); res({ out, ms: Date.now() - t0, closed }); }; let closed = false;
  const t = setTimeout(done, ms);
  s.on('connect', () => s.write(text)); s.on('data', d => { out += d; }); s.on('error', () => {});
  s.on('close', () => { closed = true; done(); });
});
const rawStatus = r => Number(/^HTTP\/1\.1 (\d+)/.exec(r.out)?.[1]);

test('hub: raw HTTP edges answer with the security headers', () => hubWith(async hub => {
  const p = hub.port, host = `Host: 127.0.0.1:${p}\r\n`;
  const cases = [
    ['no Host', `GET / HTTP/1.1\r\n\r\n`, 421],
    ['two Host', `GET / HTTP/1.1\r\n${host}${host}\r\n`, 421],
    ['60 headers', `GET / HTTP/1.1\r\n${host}${Array.from({ length: 60 }, (_, i) => `X-${i}: 1\r\n`).join('')}\r\n`, 431],
    ['Expect', `POST / HTTP/1.1\r\n${host}Expect: 100-continue\r\nContent-Length: 1\r\n\r\n`, 417],
    ['CONNECT', `CONNECT 127.0.0.1:80 HTTP/1.1\r\n${host}\r\n`, 405],
    ['garbage', `\x01\x02 not http\r\n\r\n`, 400],
    ['two Origin', `GET / HTTP/1.1\r\n${host}Origin: http://127.0.0.1:${p}\r\nOrigin: http://127.0.0.1:${p}\r\n\r\n`, 403],
    ['two Sec-Fetch-Site', `GET / HTTP/1.1\r\n${host}Sec-Fetch-Site: none\r\nSec-Fetch-Site: none\r\n\r\n`, 403],
  ];
  for (const [name, text, code] of cases) {
    const r = await rawHttp(p, text); assert.equal(rawStatus(r), code, name + ': ' + r.out.slice(0, 80));
    assert.doesNotMatch(r.out, /HTTP\/1\.1 100/, name);
    assertSec(r.out, name, p, { close: ['Expect', 'CONNECT', 'garbage'].includes(name) });
  }
  const r = await rawHttp(p, `GET / HTTP/1.1\r\n${host}\r\n`, 1000); assert.equal(rawStatus(r), 200, 'control request');
}));

// The hub's security headers, exact values, each exactly once (and `Connection: close` unless `close` is false).
const secWant = port => ({
  'Content-Security-Policy': `default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' blob: data:; connect-src 'self' ws://127.0.0.1:${port}; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`,
  'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer', 'Cache-Control': 'no-store',
  'Cross-Origin-Resource-Policy': 'same-origin', 'Cross-Origin-Opener-Policy': 'same-origin',
});
const assertSec = (out, name, port, { close = true } = {}) => {
  const lines = out.split('\r\n\r\n')[0].split('\r\n').slice(1);
  const values = k => lines.filter(l => l.toLowerCase().startsWith(k.toLowerCase() + ':')).map(l => l.slice(k.length + 1).trim());
  for (const [k, v] of Object.entries(secWant(port))) assert.deepEqual(values(k), [v], `${name}: ${k} once, exact`);
  if (close) assert.deepEqual(values('Connection'), ['close'], `${name}: Connection`);
};

test('hub: an incomplete request is closed within about 6 s with a 408', async () => hubWith(async hub => {
  const r = await rawHttp(hub.port, `GET / HTTP/1.1\r\nHost: 127.0.0.1:${hub.port}\r\n`, 9000);
  assert.ok(r.closed, 'closed by the hub'); assert.ok(r.ms < 7000, `closed after ${r.ms} ms`);
  assert.equal(rawStatus(r), 408, r.out.slice(0, 80)); assertSec(r.out, '408', hub.port);
}));

test('hub: Expect on HTTP/1.0 and an unknown expectation answer 417; a header line over the limit answers 431', () => hubWith(async hub => {
  const host = `Host: 127.0.0.1:${hub.port}\r\n`;
  for (const [name, text, code] of [
    ['1.0 Expect', `GET / HTTP/1.0\r\n${host}Expect: 100-continue\r\n\r\n`, 417],
    ['1.1 Expect: foo', `GET / HTTP/1.1\r\n${host}Expect: foo\r\n\r\n`, 417],
    ['long header', `GET / HTTP/1.1\r\n${host}X: ${'a'.repeat(70000)}\r\n\r\n`, 431],
  ]) { const r = await rawHttp(hub.port, text); assert.equal(rawStatus(r), code, name + ': ' + r.out.slice(0, 80)); assert.doesNotMatch(r.out, /HTTP\/1\.[01] 100/, name); assertSec(r.out, name, hub.port); }
}));

test('hub: a reset on a CONNECT socket does not crash the hub', () => {
  const held = []; let connects = 0; // the hook withholds the reply, so the reset reaches a socket the hub has not answered yet
  return hubWith(async hub => {
    for (let i = 0; i < 5; i++) {
      const s = net.connect(hub.port, '127.0.0.1'); s.on('error', () => {});
      await new Promise(r => s.on('connect', r)); s.write(`CONNECT 127.0.0.1:80 HTTP/1.1\r\nHost: 127.0.0.1:${hub.port}\r\n\r\n`);
      await until(() => connects === i + 1 && held.length === i + 1, 3000, 'CONNECT dispatched');
      assert.equal(held[i].destroyed, false, 'the hub has not answered yet'); s.resetAndDestroy();
      await until(() => held[i].destroyed, 3000, 'hub socket closed after the reset');
    }
    assert.equal((await hubGet(hub.port, { url: '/status' })).status, 200);
  }, { _test: { connect: () => { connects++; }, holdReject: sock => { held.push(sock); return true; } } });
});

test('hub: fails closed on an unsafe state dir and a bad ui.json', async () => {
  const base = hubDir();
  try {
    const real = path.join(base, 'real'); fs.mkdirSync(real, { mode: 0o700 });
    const link = path.join(base, 'link'); fs.symlinkSync(real, link);
    const good = { app: 'e2ebot-hub', pid: process.pid, port: 4000, key: 'A'.repeat(43), version: '1.0.0', proto: 1, generation: 'b'.repeat(32) };
    const put = (v, mode = 0o600) => { const f = path.join(real, 'ui.json'); fs.rmSync(f, { force: true }); fs.writeFileSync(f, typeof v === 'string' ? v : JSON.stringify(v), { mode }); fs.chmodSync(f, mode); };
    put(good); assert.ok(readHubInfo(real), 'baseline valid');
    fs.rmSync(path.join(real, 'ui.json')); fs.symlinkSync(path.join(base, 'target.json'), path.join(real, 'ui.json'));
    fs.writeFileSync(path.join(base, 'target.json'), JSON.stringify(good), { mode: 0o600 });
    assert.equal(readHubInfo(real), null, 'symlink');
    if (process.platform !== 'win32') { put(good, 0o644); assert.equal(readHubInfo(real), null, 'mode 0644'); }
    const bad = { app: 'x', pid: 0, port: 80, key: 'short', version: 'v'.repeat(33), proto: 0, generation: 'ZZ' };
    for (const [k, v] of Object.entries(bad)) { put({ ...good, [k]: v }); assert.equal(readHubInfo(real), null, 'bad ' + k); }
    for (const k of Object.keys(good)) { const g = { ...good }; delete g[k]; put(g); assert.equal(readHubInfo(real), null, 'missing ' + k); }
    put({ ...good, pad: 'x'.repeat(5000) }); assert.equal(readHubInfo(real), null, 'bigger than 4096');
    put('[1]'); assert.equal(readHubInfo(real), null, 'not an object');
  } finally { fs.rmSync(base, { recursive: true, force: true }); }
});

test('hub: state dir trust: aliases resolve once, unsafe dirs are refused and never chmodded', { skip: process.platform === 'win32' }, async () => {
  const base = hubDir();
  try {
    const real = fs.realpathSync(base) + '/real'; fs.mkdirSync(real, { mode: 0o700 });
    const link = path.join(base, 'link'); fs.symlinkSync(real, link);
    const aliasDir = path.join(base, 'aliasdir'); fs.symlinkSync(base, aliasDir);
    for (const d of [real, real + '/', link, link + '/', path.join(aliasDir, 'real'), path.join(base, 'real', '..', 'real')]) assert.equal(trustedDir(d), real, d);
    const h = await startHub({ dir: link + '/', port: 0 });
    try { assert.equal(readHubInfo(link).pid, process.pid); assert.ok(fs.existsSync(path.join(real, 'ui.json'))); } finally { await h.close(); }
    const open = path.join(base, 'open'); fs.mkdirSync(open); fs.chmodSync(open, 0o777);
    await assert.rejects(startHub({ dir: open, port: 0 }), /writable by group or others/); assert.equal(mode(open), 0o777, 'not chmodded');
    assert.equal(readHubInfo(open), null);
    const kid = path.join(open, 'kid'); fs.mkdirSync(kid, { mode: 0o700 });
    await assert.rejects(startHub({ dir: kid, port: 0 }), /writable by group or others/, 'unsafe ancestor');
    fs.chmodSync(open, 0o1777); await assert.rejects(startHub({ dir: open, port: 0 }), /writable/, 'the last dir may not be group/other writable even with sticky');
    assert.doesNotThrow(() => trustedDir(kid), 'sticky ancestor passes'); // 0700 kid in a sticky 1777 parent
    fs.chmodSync(open, 0o755); assert.equal(trustedDir(open), fs.realpathSync(open), '0755 passes'); assert.equal(mode(open), 0o755);
    const made = path.join(base, 'a', 'b'); trustedDir(made, { create: true }); assert.equal(mode(made), 0o700, 'created 0700');
    assert.throws(() => trustedDir(path.join(base, 'missing')), /cannot be resolved/);
  } finally { fs.rmSync(base, { recursive: true, force: true }); }
});

test('hub: a directory made between the check and the mkdir is not chmodded and is refused', { skip: process.platform === 'win32' }, () => {
  const base = hubDir();
  try {
    const target = path.join(base, 'racy');
    const hook = p => { fs.mkdirSync(p, { mode: 0o775 }); fs.chmodSync(p, 0o775); };
    assert.throws(() => trustedDir(target, { create: true, _beforeMkdir: hook }), /writable by group or others/);
    assert.equal(mode(target), 0o775, 'not chmodded');
    const deep = path.join(base, 'x', 'y', 'z');
    assert.throws(() => trustedDir(deep, { create: true, _beforeMkdir: p => { if (p.endsWith('y')) hook(p); } }), /writable by group or others/);
    assert.equal(mode(path.join(base, 'x', 'y')), 0o775); assert.ok(!fs.existsSync(deep), 'nothing made inside the refused dir');
    assert.equal(mode(path.join(base, 'x')), 0o700, 'a dir this call made is 0700');
    const open = path.join(base, 'open'); fs.mkdirSync(open); fs.chmodSync(open, 0o777);
    assert.throws(() => trustedDir(path.join(open, 'kid'), { create: true }), /writable by group or others/, 'unsafe nearest ancestor'); assert.ok(!fs.existsSync(path.join(open, 'kid')));
  } finally { fs.rmSync(base, { recursive: true, force: true }); }
});

test('hub: dirs this call made are 0700 under a restrictive umask; one made by someone else is never chmodded', { skip: process.platform === 'win32' }, () => {
  const base = hubDir(), um = process.umask(0o277); // mkdir(0700) gives 0500 here: only the chmod makes it 0700
  try {
    trustedDir(path.join(base, 'a', 'b'), { create: true });
    const racy = path.join(base, 'racy'); trustedDir(racy, { create: true, _beforeMkdir: p => fs.mkdirSync(p, { mode: 0o755 }) });
    process.umask(um);
    assert.equal(mode(path.join(base, 'a')), 0o700); assert.equal(mode(path.join(base, 'a', 'b')), 0o700);
    assert.equal(mode(racy), 0o500, 'a dir that existed (EEXIST) is not chmodded');
  } finally { process.umask(um); fs.rmSync(base, { recursive: true, force: true }); }
});

test('hub: the Windows profile check covers the nearest ancestor and each resolved dir before the next is made', () => {
  const base = hubDir(), home = path.join(base, 'home'), out = path.join(base, 'out'); fs.mkdirSync(home); fs.mkdirSync(out);
  try {
    assert.throws(() => trustedDir(path.join(out, 'x', 'y'), { create: true, _win: home }), /outside your user profile/);
    assert.ok(!fs.existsSync(path.join(out, 'x')), 'nothing made outside the profile');
    const link = p => { if (p.endsWith(path.join('home', 'a'))) fs.symlinkSync(out, p); }; // 'a' becomes a link out of the profile
    assert.throws(() => trustedDir(path.join(home, 'a', 'b', 'c'), { create: true, _win: home, _beforeMkdir: link }), /outside your user profile/);
    assert.ok(!fs.existsSync(path.join(out, 'b')), 'nothing made through the link');
    const ok = path.join(home, 'ok', 'deeper'); assert.equal(trustedDir(ok, { create: true, _win: home }), fs.realpathSync(ok));
  } finally { fs.rmSync(base, { recursive: true, force: true }); }
});

test('hub: a lock file left at mode 000 is repaired; a symlink is not', { skip: process.platform !== 'darwin' && process.platform !== 'freebsd' }, async () => {
  const dir = hubDir();
  try {
    const f = path.join(dir, 'hub.lock'); fs.writeFileSync(f, '', { mode: 0 }); fs.chmodSync(f, 0);
    const hub = await startHub({ dir, port: 0 });
    try { assert.equal(mode(f), 0o600); } finally { await hub.close(); }
    fs.rmSync(f); fs.writeFileSync(path.join(dir, 'target'), '', { mode: 0 }); fs.chmodSync(path.join(dir, 'target'), 0); fs.symlinkSync(path.join(dir, 'target'), f);
    await assert.rejects(startHub({ dir, port: 0 }), e => !(e instanceof HubBusyError)); assert.equal(mode(path.join(dir, 'target')), 0, 'the link target is untouched');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('readPrivateJson: a swap between lstat and open is refused, the control record is read', { skip: process.platform === 'win32' && 'needs symlinks and FIFOs' }, () => {
  const base = hubDir();
  try {
    const f = path.join(base, 'x.json'), other = path.join(base, 'other.json'), prep = path.join(base, 'prepared');
    const put = o => { fs.rmSync(f, { force: true }); fs.writeFileSync(f, JSON.stringify(o), { mode: 0o600 }); fs.chmodSync(f, 0o600); };
    // Each swap is prepared outside the hook; the hook only renames the prepared path into place.
    const kinds = {
      symlink: { make: () => { fs.writeFileSync(other, '{"a":2}', { mode: 0o600 }); fs.symlinkSync(other, prep); }, is: st => st.isSymbolicLink() },
      fifo: { make: () => execFileSync('mkfifo', [prep]), is: st => st.isFIFO() },
      bigger: { make: () => fs.writeFileSync(prep, JSON.stringify({ a: 'x'.repeat(100) }), { mode: 0o600 }), is: st => st.isFile() && st.size > 50 },
    };
    for (const [name, k] of Object.entries(kinds)) {
      put({ a: 1 }); assert.deepEqual(readPrivateJson(f, 50, { private: true }), { a: 1 }, name + ' control');
      put({ a: 1 }); fs.rmSync(prep, { force: true }); k.make();
      let swapped = false;
      assert.equal(readPrivateJson(f, 50, { private: true, _afterLstat: () => { fs.renameSync(prep, f); swapped = true; } }), null, name);
      assert.ok(swapped && k.is(fs.lstatSync(f)), name + ': the swap happened');
    }
    put({ a: 1 }); fs.chmodSync(f, 0o644);
    assert.equal(readPrivateJson(f, 50, { private: true }), null, 'group/other readable, private'); assert.deepEqual(readPrivateJson(f, 50), { a: 1 }, 'not private');
  } finally { fs.rmSync(base, { recursive: true, force: true }); }
});

test('hub: close() keeps a ui.json of another generation', async () => {
  const dir = hubDir(); const hub = await startHub({ dir, port: 0 });
  try {
    writePrivateJson(path.join(dir, 'ui.json'), { ...readHubInfo(dir), generation: 'c'.repeat(32) });
    await hub.close();
    assert.equal(readHubInfo(dir)?.generation, 'c'.repeat(32));
  } finally { await hub.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('hub: closes itself when idle; /status polls do not keep it alive', () => hubWith(async (hub, dir) => {
  const t0 = performance.now(); let ok = 0;
  const poll = setInterval(() => hubGet(hub.port, { url: '/status' }).then(r => { if (r.status === 200 && performance.now() - t0 < 500) ok++; }, () => {}), 50);
  try { await Promise.race([hub.closed, sleep(5000).then(() => { throw new Error('still running'); })]); } finally { clearInterval(poll); }
  const took = performance.now() - t0;
  assert.ok(ok >= 3, `${ok} successful polls before the deadline`); assert.ok(took >= 450 && took < 500 + 500, `closed after ${took} ms`);
  assert.ok(!fs.existsSync(path.join(dir, 'ui.json'))); assert.equal(await hubListening(hub.port), false);
}, { idleMs: 500, checkMs: 50 }));

test('hub: port validation', async () => {
  const dir = hubDir();
  try { for (const port of [80, 1023, 65536, -1, 1.5, '3223']) await assert.rejects(startHub({ dir, port }), TypeError, String(port)); }
  finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('hub: CLI __hub-serve starts, stops on SIGTERM and stays out of --help', { skip: process.platform === 'win32' && 'SIGTERM kills a Windows process without a graceful stop' }, async () => {
  const dir = hubDir();
  const p = spawn(process.execPath, [path.join(ROOT, 'bin/e2ebot.mjs'), '__hub-serve', '--port', '0'], { env: { ...process.env, E2EBOT_STATE_DIR: dir }, stdio: ['ignore', 'ignore', 'pipe'] });
  let err = ''; p.stderr.on('data', d => { err += d; }); const exited = new Promise(r => p.on('exit', (c, s) => r({ c, s })));
  try {
    await until(() => /\[e2ebot\] hub on http:\/\/127\.0\.0\.1:\d+\/ \(pid \d+\)/.test(err), 8000, 'hub line');
    assert.ok(readHubInfo(dir)); assert.equal(readHubInfo(dir).pid, p.pid);
    p.kill('SIGTERM');
    assert.deepEqual(await exited, { c: 0, s: null }); assert.ok(!fs.existsSync(path.join(dir, 'ui.json')));
    assert.doesNotMatch(execFileSync(process.execPath, [path.join(ROOT, 'bin/e2ebot.mjs'), '--help'], { encoding: 'utf8' }), /__hub/);
  } finally { p.kill('SIGKILL'); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('b3 r3 #1 the shipped CLI ignores E2EBOT_HUB_TRACE: a hub started with it writes no trace file, however much it relays', { skip: process.platform === 'win32' && 'SIGTERM' }, async () => {
  const dir = hubDir(), file = path.join(dir, '..', 'trace-' + process.pid + '.txt'); fs.rmSync(file, { force: true });
  const p = spawn(process.execPath, [BIN, '__hub-serve', '--port', '0'], { env: { ...process.env, E2EBOT_STATE_DIR: dir, E2EBOT_HUB_TRACE: file }, stdio: ['ignore', 'ignore', 'pipe'] });
  let err = ''; p.stderr.on('data', d => { err += d; }); const exited = new Promise(r => p.on('exit', (c, s) => r({ c, s })));
  try {
    await until(() => /\[e2ebot\] hub on http/.test(err), 8000, 'hub line'); const hub = { port: readHubInfo(dir).port };
    const r = await fakeRun(hub, dir, { tabs: [tabRec('t1')] }); r.send({ t: 'event', n: 1, tabId: 't1', ep: 0, ev: { type: 'SECRET-PAYLOAD' } });
    const k = await connectHub({ dir, role: 'ctl', path: '/ctl', onMessage: () => {} }); k.ws.send('{"t":"ticket"}'); await sleep(300); k.ws.close(); r.ws.close();
    assert.equal(fs.existsSync(file), false, 'no trace file: ' + (fs.existsSync(file) ? fs.readFileSync(file, 'utf8').slice(0, 200) : ''));
    p.kill('SIGTERM'); await exited;
  } finally { p.kill('SIGKILL'); fs.rmSync(file, { force: true }); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('b3 r3 #1 the inbound hook gets only the role and an allowlisted kind: "?" for anything else, "binary" for binary; /run and /ctl each have a positive control', () => relayHub(async (hub, dir) => {
  const seen = []; inboundSeen = (role, kind) => seen.push([role, kind]);
  const runOnce = async raw => { const r = await fakeRun(hub, dir, { hello: false }); r.ws.send(raw, { binary: raw instanceof Buffer }); await within(r.closed, 3000, 'closed'); };
  await runOnce('{"t":{"a":1}}'); await runOnce('{"t":5}'); await runOnce('{"t":"x\\n y"}'); await runOnce('{"t":"nope"}'); await runOnce('{"x":1}'); await runOnce(Buffer.from([1, 2, 3]));
  assert.deepEqual(seen.splice(0), [['run', '?'], ['run', '?'], ['run', '?'], ['run', '?'], ['run', '?'], ['run', 'binary']], 'never the raw value');
  const r = await fakeRun(hub, dir, { tabs: [tabRec('t1')] }); await until(() => seen.length >= 2, 3000, 'run positive control');
  assert.deepEqual(seen.splice(0).map(x => x.join(' ')), ['run run', 'run base'], '/run alone produces its lines'); r.ws.close(); await r.closed; seen.length = 0;
  const k = await connectHub({ dir, role: 'ctl', path: '/ctl', onMessage: () => {} }); k.ws.send('{"t":"ticket"}'); await until(() => seen.length === 1, 3000, 'ctl positive control');
  assert.deepEqual(seen.splice(0), [['ctl', 'ticket']], '/ctl alone produces its line'); k.ws.send('{"t":["x"]}'); await until(() => seen.length === 1, 3000, 'ctl bad kind');
  assert.deepEqual(seen, [['ctl', '?']]); const u = await fakeUi(hub, dir); u.send({ t: 'nope' }); await sleep(200); assert.ok(seen.every(x => x[0] !== 'ui'), 'the UI role is never reported'); inboundSeen = null;
}, { _test: { inbound: (role, kind) => inboundSeen?.(role, kind) } }));
let inboundSeen;

// ---- hub sockets -------------------------------------------------------------------------------------------------
const WSKEY = 'dGhlIHNhbXBsZSBub25jZQ==';
const keyOf = dir => Buffer.from(readHubInfo(dir).key, 'base64url');
// Raw upgrade request: returns the hub's first status line number, or 101 with the open raw socket (`sock`).
const upgradeRaw = (port, { p = '/run', headers = [], host = `127.0.0.1:${port}`, version = '13', key = WSKEY } = {}) => new Promise(res => {
  const s = net.connect(port, '127.0.0.1'); let out = '';
  s.on('error', () => {}); s.on('close', () => res({ status: Number(/^HTTP\/1\.1 (\d+)/.exec(out)?.[1]) || 0, closed: true, out }));
  s.on('data', d => { out += d; if (out.includes('\r\n\r\n')) { s.removeAllListeners('data'); s.removeAllListeners('close'); res({ status: Number(/^HTTP\/1\.1 (\d+)/.exec(out)[1]), sock: s, out }); } });
  const h = [`Host: ${host}`, 'Upgrade: websocket', 'Connection: Upgrade', ...(version ? [`Sec-WebSocket-Version: ${version}`] : []), ...(key ? [`Sec-WebSocket-Key: ${key}`] : []), ...headers];
  s.on('connect', () => s.write(`GET ${p} HTTP/1.1\r\n${h.join('\r\n')}\r\n\r\n`));
});
const uiOrigin = hub => `Origin: http://127.0.0.1:${hub.port}`;
// A ws client that keeps every message and the close code; `opts` go to ws. Rejects with the HTTP status when the upgrade fails.
const wsOpen = (hub, p, opts = {}) => new Promise((res, rej) => {
  const ws = new WebSocket(`ws://127.0.0.1:${hub.port}${p}`, { perMessageDeflate: false, ...opts });
  const c = { ws, msgs: [], waiters: [], code: undefined };
  c.closed = new Promise(r => ws.on('close', code => { c.code = code; r(code); }));
  ws.on('message', d => { const m = JSON.parse(d.toString()); const w = c.waiters.shift(); if (w) w(m); else c.msgs.push(m); });
  c.next = (ms = 3000) => c.msgs.length ? Promise.resolve(c.msgs.shift()) : new Promise((r, j) => { c.waiters.push(r); setTimeout(() => j(new Error('no message')), ms).unref(); });
  ws.on('open', () => res(c)); ws.on('unexpected-response', (rq, r) => { r.resume(); rej(Object.assign(new Error('http ' + r.statusCode), { status: r.statusCode })); }); ws.on('error', () => {});
});
// Reads the hello and sends `mut(auth message)`. Returns the client, the hello and the auth that was sent.
const authAs = async (hub, dir, p, { mut = m => m, role = p.slice(1), cp = [1, 1] } = {}) => {
  const c = await wsOpen(hub, p), hello = await c.next();
  const a = clientAuth(keyOf(dir), { role, path: p, gen: hello.gen, sn: hello.sn, sp: hello.sp, cp });
  const msg = mut(a.msg); c.ws.send(typeof msg === 'string' ? msg : JSON.stringify(msg));
  return { c, hello, a, msg };
};
const wsUi = (hub, first) => wsOpen(hub, '/ui', { headers: { Origin: `http://127.0.0.1:${hub.port}` } }).then(c => { if (first) c.ws.send(JSON.stringify(first)); return c; });
const ticketOf = async (hub, dir) => { const k = await connectHub({ dir, role: 'ctl', path: '/ctl', onMessage: () => {} }); const m = new Promise(r => { k.ws.once('message', d => r(JSON.parse(d.toString()))); }); k.ws.send('{"t":"ticket"}'); const t = await m; k.ws.close(); return t.v; };
const withStderr = async fn => { const lines = [], orig = console.error; console.error = (...a) => lines.push(a.join(' ')); try { await fn(lines); } finally { console.error = orig; } };
const closeAll = cs => { for (const c of cs) c.ws?.terminate?.(); };
// A peer that upgrades and then never reads or answers anything (not even a close frame).
const deadPeer = async (hub, p = '/run') => { const r = await upgradeRaw(hub.port, { p, headers: p === '/ui' ? [uiOrigin(hub)] : [] }); assert.equal(r.status, 101); r.sock.on('error', () => {}); r.sock.pause(); return r.sock; };

test('hub auth: fixed HMAC vectors for the client, ok and reject transcripts', () => {
  const key = Buffer.alloc(32, 7), gen = 'ab'.repeat(16), f = { role: 'run', path: '/run', gen, sn: 'A'.repeat(22), cn: 'B'.repeat(22), cp: [1, 2], sp: [1, 1], sel: 1, conn: 'r1' };
  const lit = (t) => crypto.createHmac('sha256', key).update(t).digest('base64url');
  const tail = `/run|${gen}|${'A'.repeat(22)}|${'B'.repeat(22)}|1-2|1-1`;
  assert.equal(authMac(key, 'c', f), lit('e2ebot/c|run|' + tail)); assert.equal(authMac(key, 'c', f), '4ZmL0yYidF0KVmxIUQXWfNURuXYrsw1325QGda-t4Ac');
  assert.equal(authMac(key, 's', f), lit('e2ebot/s|run|' + tail + '|1|r1')); assert.equal(authMac(key, 's', f), 'p9JACP7x7thzXwue7Zyw9Sg-AuXhdaCI_NoEJt0xGkQ');
  assert.equal(authMac(key, 'x', f), lit('e2ebot/x|run|' + tail)); assert.equal(authMac(key, 'x', f), 'AnFwmegQxapBar4hz_HVddIixlDZ9wRFZveiMotVpsg');
  assert.equal(selectProto([1, 3], [1, 2]), 2); assert.equal(selectProto([2, 3], [1, 1]), 0);
});

test('hub sockets: a good run and ctl handshake; the hub counts conn ids', () => hubWith(async (hub, dir) => {
  const a = await connectHub({ dir, role: 'run', path: '/run' }), b = await connectHub({ dir, role: 'ctl', path: '/ctl' }), c = await connectHub({ dir, role: 'run', path: '/run' });
  try { assert.equal(a.conn, 'r1'); assert.equal(b.conn, 'k1'); assert.equal(c.conn, 'r2'); assert.equal(a.proto, 2); assert.equal(a.info.generation, hub.generation); }
  finally { closeAll([a, b, c]); }
}, { idleMs: 60000 }));

test('hub sockets: a bad mac, a wrong role, a replayed auth and a server proof used as a client proof close 4401', () => hubWith(async (hub, dir) => {
  const flip = m => ({ ...m, mac: (m.mac[0] === 'A' ? 'B' : 'A') + m.mac.slice(1) });
  for (const [name, p, o] of [['bad mac', '/run', { mut: flip }], ['wrong role', '/run', { role: 'ctl' }], ['wrong role ctl', '/ctl', { role: 'run' }]]) {
    const { c } = await authAs(hub, dir, p, o);
    assert.equal(await c.closed, 4401, name); assert.deepEqual(c.msgs, [], name + ': nothing else sent');
  }
  const first = await authAs(hub, dir, '/run'); assert.equal((await first.c.next()).t, 'ok'); first.c.ws.close();
  const again = await wsOpen(hub, '/run'); await again.next(); again.ws.send(JSON.stringify(first.msg));
  assert.equal(await again.closed, 4401, 'replay on a new connection (new sn)');
  const k = await authAs(hub, dir, '/ctl'); const ok = await k.c.next(); k.c.ws.close();
  const swap = await authAs(hub, dir, '/ctl', { mut: m => ({ ...m, mac: ok.mac }) });
  assert.equal(await swap.c.closed, 4401, 'server proof as client proof');
}, { idleMs: 60000 }));

test('hub sockets: a bad field, bad JSON and a wrong path are rejected; invalid JSON is terminated, a wrong schema is 4401', () => hubWith(async (hub, dir) => {
  const fields = { t: 'x', role: 'RUN', cn: 'short', proto: [1], mac: 'x'.repeat(43), extra: 1 };
  const base = (await (async () => { const { msg, c } = await authAs(hub, dir, '/run'); c.ws.terminate(); return msg; })());
  for (const [k, v] of Object.entries(fields)) {
    const { c } = await authAs(hub, dir, '/run', { mut: m => ({ ...m, [k]: v }) });
    assert.equal(await c.closed, 4401, 'field ' + k);
  }
  for (const [k, v] of [['cn', 'B'.repeat(22)], ['proto', [2, 1]], ['proto', [0, 1]], ['proto', [1, 1001]], ['proto', '1']]) {
    const { c } = await authAs(hub, dir, '/run', { mut: m => ({ ...m, [k]: v }) }); assert.equal(await c.closed, 4401, `${k}=${JSON.stringify(v)}`);
  }
  { const { c } = await authAs(hub, dir, '/run', { mut: m => { const o = { ...m }; delete o.mac; return o; } }); assert.equal(await c.closed, 4401, 'missing mac'); }
  for (const [name, send] of [['invalid json', ws => ws.send('{nope')], ['2 KiB', ws => ws.send(JSON.stringify({ t: 'auth', pad: 'x'.repeat(2048) }))], ['binary', ws => ws.send(Buffer.from([1, 2, 3]))]]) {
    const c = await wsOpen(hub, '/ctl'); await c.next(); send(c.ws);
    assert.equal(await c.closed, 1006, name + ': terminated, no close frame');
  }
  for (const v of ['[]', '1', 'null', '"x"']) { const c = await wsOpen(hub, '/ctl'); await c.next(); c.ws.send(v); assert.equal(await c.closed, 4401, v); }
  assert.ok(base.mac);
}, { idleMs: 60000 }));

test('hub sockets: no auth in time closes the socket', () => hubWith(async hub => {
  const t0 = Date.now(), c = await wsOpen(hub, '/run'); await c.next();
  assert.equal(await c.closed, 4401); assert.ok(Date.now() - t0 < 1500);
  const t1 = Date.now(), u = await wsUi(hub); assert.equal(await u.closed, 4401, 'ui'); const e = Date.now() - t1;
  assert.ok(e >= 150 && e < 1000, `ui auth timeout follows authMs (200 ms), not 5 s: ${e} ms`);
}, { authMs: 200, idleMs: 60000 }));

test('hub sockets: upgrade checks (Origin, Host, path, headers) answer before any WebSocket', () => hubWith(async hub => {
  const p = hub.port, o = uiOrigin(hub), st = async (opts, want, name) => { const r = await upgradeRaw(p, opts); assert.equal(r.status, want, name); r.sock?.destroy(); return r; };
  await st({ p: '/run', headers: [o] }, 403, 'origin on /run'); await st({ p: '/ctl', headers: ['Origin: https://evil.test'] }, 403, 'origin on /ctl');
  await st({ p: '/ui' }, 403, 'ui without Origin'); await st({ p: '/ui', headers: ['Origin: https://evil.test'] }, 403, 'ui wrong Origin');
  await st({ p: '/ui', headers: [o, o] }, 403, 'ui two Origins'); await st({ p: '/ui', headers: ['Origin: null'] }, 403, 'null');
  await st({ p: '/ui', headers: [o, 'Sec-Fetch-Site: cross-site'] }, 403, 'cross-site');
  const good = await st({ p: '/ui', headers: [o, 'Sec-Fetch-Site: same-origin'] }, 101, 'ui good'); assert.match(good.out, /^HTTP\/1\.1 101 /);
  await st({ p: '/run', host: 'evil.test' }, 421, 'wrong Host'); await st({ p: '/nope' }, 404, 'unknown path'); await st({ p: '/status' }, 404, 'no upgrade on /status');
  await st({ p: '/run', version: '12' }, 400, 'version'); await st({ p: '/run', version: null }, 400, 'no version'); await st({ p: '/run', key: 'short' }, 400, 'key'); await st({ p: '/run', key: null }, 400, 'no key');
  const r = await upgradeRaw(p, { p: '/run', host: 'evil.test' }); assert.match(r.out, /Content-Security-Policy/, 'rejections carry the security headers');
  const m = await upgradeRaw(p, { p: '/run', version: '12' }); assert.equal(m.status, 400); assertSec(m.out, 'malformed upgrade', p);
  const mp = await upgradeRaw(p, { p: '/ui', headers: [o, 'Sec-WebSocket-Protocol: bad proto,,'] }); assert.equal(mp.status, 400, 'malformed subprotocol offer on /ui'); assertSec(mp.out, 'malformed subprotocol on /ui', p);
  await st({ p: '/run', headers: ['Sec-WebSocket-Protocol: chat'] }, 400, 'subprotocol offer'); await st({ p: '/ctl', headers: ['Sec-WebSocket-Protocol: chat'] }, 400, 'subprotocol offer on /ctl');
  await st({ p: '/run', headers: ['Sec-WebSocket-Extensions: permessage-deflate'] }, 400, 'extension offer on /run'); await st({ p: '/ctl', headers: ['Sec-WebSocket-Extensions: x-foo'] }, 400, 'extension offer on /ctl');
  const b = await st({ p: '/ui', headers: [o, 'Sec-WebSocket-Extensions: permessage-deflate'] }, 101, 'browsers offer deflate on /ui; ws does not negotiate it'); assert.ok(!/Sec-WebSocket-Extensions/i.test(b.out));
}, { idleMs: 60000 }));

test('hub sockets: no common protocol: a signed reject, then 4426; the client raises HubProtoError', () => hubWith(async (hub, dir) => {
  const { c, a, hello } = await authAs(hub, dir, '/run', { cp: [3, 4] });
  const m = await c.next(); assert.deepEqual(Object.keys(m).sort(), ['mac', 't', 'why']); assert.equal(m.t, 'reject');
  assert.equal(m.mac, authMac(keyOf(dir), 'x', { ...a.f, sp: hello.sp })); assert.equal(await c.closed, 4426);
  await assert.rejects(connectHub({ dir, role: 'run', path: '/run', proto: [3, 4] }), HubProtoError);
}, { idleMs: 60000 }));

// ---- client side against fake hubs ----
const fakeHub = async (behave, { key = crypto.randomBytes(32), gen = 'c'.repeat(32) } = {}) => {
  const dir = hubDir(), got = [];
  const wss = new WebSocketServer({ port: 0, host: '127.0.0.1', perMessageDeflate: false });
  await new Promise(r => wss.on('listening', r));
  wss.on('connection', ws => { ws.on('message', d => got.push(d.toString())); behave(ws, { key, gen }); });
  writePrivateJson(path.join(dir, 'ui.json'), { app: 'e2ebot-hub', pid: process.pid, port: wss.address().port, key: key.toString('base64url'), version: '1', proto: 1, generation: gen });
  return { dir, got, wss, stop: async () => { for (const c of wss.clients) c.terminate(); await new Promise(r => wss.close(r)); fs.rmSync(dir, { recursive: true, force: true }); } };
};
const hello = (ws, gen, sn = 'S'.repeat(21) + 'A', sp = [1, 1]) => { ws.send(JSON.stringify({ t: 'hello', gen, sn, sp })); return sn; };
const rejectsIn = async (pr, ms, name) => { const t = Date.now(); await assert.rejects(pr, /hub absent/, name); assert.ok(Date.now() - t < ms, `${name}: ${Date.now() - t} ms`); };

test('hub client: a wrong server proof or another generation is "hub absent" and nothing is sent after auth', async () => {
  const sentProof = []; // each fake verified the client's auth and then sent the bad proof it was built for
  const wrongMac = await fakeHub((ws, { key, gen }) => {
    const sn = hello(ws, gen);
    ws.on('message', d => { const f = checkAuth(key, JSON.parse(d.toString()), { path: '/run', gen, sn, sp: [1, 1] }); if (f) { sentProof.push('wrong mac'); ws.send(JSON.stringify({ ...serverProof(key, f, 1, 'r1'), mac: 'A'.repeat(43) })); } });
  });
  const otherGen = await fakeHub(ws => hello(ws, 'd'.repeat(32)));
  const wrongConn = await fakeHub((ws, { key, gen }) => { const sn = hello(ws, gen); ws.on('message', d => { const f = checkAuth(key, JSON.parse(d.toString()), { path: '/run', gen, sn, sp: [1, 1] }); if (f) { sentProof.push('wrong conn'); ws.send(JSON.stringify({ ...serverProof(key, f, 1, 'r1'), conn: 'r2' })); } }); });
  const tampered = await fakeHub((ws, { key, gen }) => { // a middlebox widened the hello range; the hub signed what it really sent
    const sn = hello(ws, gen, undefined, [1, 2]); ws.on('message', d => { const f = checkAuth(key, JSON.parse(d.toString()), { path: '/run', gen, sn, sp: [1, 2] }); if (f) { sentProof.push('tampered range'); ws.send(JSON.stringify(serverProof(key, { ...f, sp: [1, 1] }, 1, 'r1'))); } });
  });
  const forged = await fakeHub((ws, { key, gen }) => { const sn = hello(ws, gen); ws.on('message', d => { if (checkAuth(key, JSON.parse(d.toString()), { path: '/run', gen, sn, sp: [1, 1] })) { sentProof.push('forged reject'); ws.send(JSON.stringify({ t: 'reject', why: 'proto', mac: 'A'.repeat(43) })); } }); });
  try {
    for (const [name, h] of [['wrong mac', wrongMac], ['wrong conn', wrongConn], ['tampered range', tampered], ['forged reject', forged]]) {
      await assert.rejects(connectHub({ dir: h.dir, role: 'run', path: '/run' }), e => e.message === 'hub absent' && !(e instanceof HubProtoError), name);
      await sleep(100); assert.equal(h.got.length, 1, name + ': exactly one message (the auth)');
      assert.equal(JSON.parse(h.got[0]).t, 'auth');
    }
    assert.deepEqual(sentProof, ['wrong mac', 'wrong conn', 'tampered range', 'forged reject'], 'every fake verified the auth and sent its bad proof');
    await assert.rejects(connectHub({ dir: otherGen.dir, role: 'run', path: '/run' }), /hub absent/);
    await sleep(100); assert.equal(otherGen.got.length, 0, 'gen mismatch: the client sent zero messages');
  } finally { await Promise.all([wrongMac, wrongConn, tampered, forged, otherGen].map(h => h.stop())); }
});

test('hub client: one deadline covers silence at every step; messages sent with ok are not lost', async () => {
  const dir = hubDir(); const silent = net.createServer(() => {}); await new Promise(r => silent.listen(0, '127.0.0.1', r));
  writePrivateJson(path.join(dir, 'ui.json'), { app: 'e2ebot-hub', pid: process.pid, port: silent.address().port, key: 'A'.repeat(43), version: '1', proto: 1, generation: 'c'.repeat(32) });
  const noHello = await fakeHub(() => {}), noOk = await fakeHub((ws, { gen }) => hello(ws, gen));
  const both = await fakeHub((ws, { key, gen }) => {
    const sn = hello(ws, gen);
    ws.on('message', d => { const f = checkAuth(key, JSON.parse(d.toString()), { path: '/run', gen, sn, sp: [1, 1] }); const sock = ws._socket; sock.cork(); ws.send(JSON.stringify(serverProof(key, f, 1, 'r1'))); ws.send('{"t":"x"}'); sock.uncork(); });
  });
  try {
    await rejectsIn(connectHub({ dir, role: 'run', path: '/run', timeoutMs: 300 }), 500, 'silent listener');
    await rejectsIn(connectHub({ dir: noHello.dir, role: 'run', path: '/run', timeoutMs: 300 }), 500, 'no hello');
    await rejectsIn(connectHub({ dir: noOk.dir, role: 'run', path: '/run', timeoutMs: 300 }), 500, 'no ok');
    const seen = []; const r = await connectHub({ dir: both.dir, role: 'run', path: '/run', onMessage: d => seen.push(d.toString()) });
    await sleep(50); assert.deepEqual(seen, ['{"t":"x"}']); r.ws.close();
  } finally { silent.close(); fs.rmSync(dir, { recursive: true, force: true }); await Promise.all([noHello, noOk, both].map(h => h.stop())); }
});

test('hub client: a server proof later than the deadline fails the connect; the same server completes with a longer deadline', async () => {
  const seen = []; // the fake verified the auth and scheduled the proof
  const slow = await fakeHub((ws, { key, gen }) => {
    const sn = hello(ws, gen);
    ws.on('message', d => {
      const f = checkAuth(key, JSON.parse(d.toString()), { path: '/run', gen, sn, sp: [1, 1] }); if (!f) return; seen.push('verified');
      setTimeout(() => { if (ws.readyState === WebSocket.OPEN) { seen.push('proof'); ws.send(JSON.stringify(serverProof(key, f, 1, 'r1'))); } }, 500); seen.push('scheduled');
    });
  });
  try {
    await rejectsIn(connectHub({ dir: slow.dir, role: 'run', path: '/run', timeoutMs: 250 }), 450, 'proof after the deadline');
    assert.deepEqual(seen, ['verified', 'scheduled'], 'auth verified, proof scheduled, not yet sent when the client gave up');
    const r = await connectHub({ dir: slow.dir, role: 'run', path: '/run', timeoutMs: 3000 }); assert.equal(r.conn, 'r1'); r.ws.close();
    assert.deepEqual(seen.filter(x => x === 'proof'), ['proof'], 'the second proof arrived');
  } finally { await slow.stop(); }
});

test('hub client: connectHub with no hub is "hub absent"; a wrong role for the path throws', async () => {
  const dir = hubDir();
  try { await assert.rejects(connectHub({ dir, role: 'run', path: '/run' }), /hub absent/); assert.throws(() => connectHub({ dir, role: 'ctl', path: '/run' }), TypeError); }
  finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

// ---- admission ----
test('hub sockets: more than 16 sockets that did not authenticate get HTTP 503, and a slot returns when one closes', () => hubWith(async hub => {
  const open = []; try {
    for (let i = 0; i < 16; i++) open.push(await wsOpen(hub, '/run'));
    await assert.rejects(wsOpen(hub, '/run'), e => e.status === 503);
    const r = await upgradeRaw(hub.port, { p: '/ctl' }); assert.equal(r.status, 503); assert.match(r.out, /Content-Security-Policy/);
    for (let i = 0; i < 50; i++) assert.equal((await upgradeRaw(hub.port, { p: i % 2 ? '/ctl' : '/run' })).status, 503, 'overflow connect ' + i);
    assert.equal((await hubGet(hub.port, { url: '/status' })).status, 200, 'the hub still answers');
    open[0].ws.terminate(); await open[0].closed; await sleep(50);
    const again = await wsOpen(hub, '/run'); open.push(again);
  } finally { closeAll(open); }
}, { idleMs: 60000, authMs: 5000 }));

test('hub sockets: the ctl cap (4) and the run cap (64) answer 503', () => hubWith(async (hub, dir) => {
  const cs = []; try {
    for (let i = 0; i < 4; i++) cs.push(await connectHub({ dir, role: 'ctl', path: '/ctl' }));
    await assert.rejects(wsOpen(hub, '/ctl'), e => e.status === 503);
    closeAll(cs); cs.length = 0;
    for (let i = 0; i < 64; i++) cs.push(await connectHub({ dir, role: 'run', path: '/run' }));
    await assert.rejects(wsOpen(hub, '/run'), e => e.status === 503);
  } finally { closeAll(cs); }
}, { idleMs: 60000 }));

test('hub sockets: a big or fragmented frame before auth is cut at the socket; 50 connects leave the hub answering', () => hubWith(async hub => {
  const r = await upgradeRaw(hub.port, { p: '/run' }); assert.equal(r.status, 101);
  const closed = new Promise(res => { r.sock.on('close', res); r.sock.on('error', () => {}); });
  r.sock.write(Buffer.concat([Buffer.from([0x81, 0xff]), Buffer.from([0, 0, 0, 0, 0, 0x10, 0, 0]), Buffer.alloc(4), Buffer.alloc(5 * 1024)])); // 1 MiB announced, 5 KiB sent
  await Promise.race([closed, sleep(2000).then(() => { throw new Error('not destroyed'); })]);
  const socks = []; for (let i = 0; i < 50; i++) { const s = net.connect(hub.port, '127.0.0.1'); s.on('error', () => {}); socks.push(s); }
  await sleep(100);
  try { assert.equal((await hubGet(hub.port, { url: '/status' })).status, 200); } finally { for (const s of socks) s.destroy(); }
}, { idleMs: 60000 }));

// ---- UI ----
test('hub ui: ticket, session, ready; the same ticket twice is refused with one warning and the session survives', () => hubWith(async (hub, dir) => {
  await withStderr(async lines => {
    const t = await ticketOf(hub, dir);
    const u = await wsUi(hub, { t: 'ticket', v: t }); const s = await u.next(), ready = await u.next();
    assert.equal(s.t, 'session'); assert.equal(s.v.length, 43); assert.deepEqual(ready, { t: 'ready', gen: hub.generation });
    const second = await wsUi(hub, { t: 'ticket', v: t }); assert.equal(await second.closed, 4401);
    const third = await wsUi(hub, { t: 'ticket', v: t }); assert.equal(await third.closed, 4401);
    assert.equal(lines.filter(l => /used twice/.test(l)).length, 1, 'the warning once per ticket');
    assert.ok(lines.some(l => l === '[e2ebot] hub: a UI link was used twice; if you did not open it twice, stop the hub (npx e2ebot stop)'));
    const re = await wsUi(hub, { t: 'session', v: s.v }); assert.deepEqual(await re.next(), { t: 'ready', gen: hub.generation });
    assert.equal(await u.closed, 4409, 'a reconnect replaces the old socket'); re.ws.close();
  });
}, { idleMs: 60000 }));

test('hub ui: expired, unknown, spent-looking and malformed first messages are refused', () => hubWith(async (hub, dir) => {
  const t = await ticketOf(hub, dir); await sleep(250);
  assert.equal(await (await wsUi(hub, { t: 'ticket', v: t })).closed, 4401, 'expired');
  for (const [name, m] of [['unknown ticket', { t: 'ticket', v: 'A'.repeat(22) }], ['unknown session', { t: 'session', v: 'A'.repeat(43) }], ['wrong length', { t: 'ticket', v: 'A'.repeat(43) }], ['wrong type', { t: 'x', v: 'A'.repeat(22) }], ['extra key', { t: 'ticket', v: 'A'.repeat(22), x: 1 }], ['no v', { t: 'ticket' }]]) assert.equal(await (await wsUi(hub, m)).closed, 4401, name);
  const g = await wsUi(hub); g.ws.send('"garbage"'); assert.equal(await g.closed, 4401, 'valid JSON, wrong schema');
  const j = await wsUi(hub); j.ws.send('garbage{'); assert.equal(await j.closed, 1006, 'invalid JSON is terminated');
  const b = await wsUi(hub); b.ws.send(Buffer.from('{"t":"ticket"}')); assert.equal(await b.closed, 1006, 'binary is terminated');
}, { idleMs: 60000, ticketMs: 200 }));

test('hub ui: two redemptions of one ticket at once make one session; the ninth session evicts the oldest at once', () => hubWith(async (hub, dir) => {
  const t = await ticketOf(hub, dir);
  const [a, b] = await Promise.all([wsUi(hub), wsUi(hub)]); a.ws.send(JSON.stringify({ t: 'ticket', v: t })); b.ws.send(JSON.stringify({ t: 'ticket', v: t }));
  const res = await Promise.all([Promise.race([a.next(), a.closed]), Promise.race([b.next(), b.closed])]);
  assert.equal(res.filter(r => r?.t === 'session').length, 1, 'one session'); assert.equal(res.filter(r => r === 4401).length, 1, 'one refusal');
  const ui = [res[0]?.t === 'session' ? a : b], tokens = [(res[0]?.t === 'session' ? res[0] : res[1]).v];
  for (let i = 0; i < 7; i++) { const u = await wsUi(hub, { t: 'ticket', v: await ticketOf(hub, dir) }); tokens.push((await u.next()).v); ui.push(u); }
  try {
    assert.equal(ui[0].code, undefined, 'eight sessions: the first is still open');
    const u9 = await wsUi(hub, { t: 'ticket', v: await ticketOf(hub, dir) }); ui.push(u9); assert.equal((await u9.next()).t, 'session');
    assert.equal(await ui[0].closed, 4401, 'oldest evicted');
    assert.equal(await (await wsUi(hub, { t: 'session', v: tokens[0] })).closed, 4401, 'its token is refused');
    assert.deepEqual(await (await wsUi(hub, { t: 'session', v: tokens[1] })).next(), { t: 'ready', gen: hub.generation }, 'the next one still works');
  } finally { closeAll(ui); }
}, { idleMs: 60000 }));

// ---- ctl commands, shutdown, heartbeat, idle ----
test('hub ctl: other commands close 4400, a ctl socket lives at most ctlMs', () => hubWith(async (hub, dir) => {
  const k = await connectHub({ dir, role: 'ctl', path: '/ctl', onMessage: () => {} });
  for (const m of ['{"t":"ticket","x":1}', '{"t":"show"}', '{"t":"stop"}', '{"t":"stop","reason":"x"}', '{"t":"nope"}', 'not json']) {
    const c = await connectHub({ dir, role: 'ctl', path: '/ctl' }); const closed = new Promise(r => c.ws.on('close', r)); c.ws.send(m); assert.equal(await closed, 4400, m);
  }
  assert.equal(await new Promise(r => k.ws.on('close', r)), 1000, 'closed after ctlMs');
}, { idleMs: 60000, ctlMs: 400 }));

test('hub ctl: stop says bye, tells the runs, closes the UI 4000, writes the marker, frees the lock, and a peer that ignores close frames does not hold it', () => hubWith(async (hub, dir) => {
  const runGot = []; await connectHub({ dir, role: 'run', path: '/run', onMessage: d => runGot.push(d.toString()) });
  const ui = await wsUi(hub, { t: 'ticket', v: await ticketOf(hub, dir) }); await ui.next();
  const dead = await deadPeer(hub, '/run'), deadUi = await deadPeer(hub, '/ui');
  const k = await connectHub({ dir, role: 'ctl', path: '/ctl' }); const kg = []; k.ws.on('message', d => kg.push(d.toString()));
  const t0 = Date.now(); k.ws.send('{"t":"stop","reason":"cli"}');
  await hub.closed; assert.ok(Date.now() - t0 < 300 + 500, `closed in ${Date.now() - t0} ms`);
  assert.deepEqual(kg, ['{"t":"bye"}']); assert.deepEqual(runGot, ['{"t":"bye","reason":"stop"}']); assert.equal(await ui.closed, 4000);
  assert.ok(!fs.existsSync(path.join(dir, 'ui.json'))); assert.ok(readStopped(dir).has(hub.generation), 'stopped.json lists the generation');
  assert.equal(mode(path.join(dir, 'stopped.json')), 0o600);
  dead.destroy(); deadUi.destroy();
  const h2 = await startHub({ dir, port: 0 }); try { assert.ok(readStopped(dir).has(hub.generation), 'the list survives a new start'); assert.ok(!readStopped(dir).has(h2.generation)); assert.notEqual(h2.generation, hub.generation); } finally { await h2.close(); }
}, { idleMs: 60000, closeGraceMs: 300 }));

test('hub: an idle exit and a direct close() are not held by a peer that ignores close frames', async () => {
  for (const how of ['idle', 'close']) {
    const dir = hubDir(); const hub = await startHub({ dir, port: 0, closeGraceMs: 300, idleMs: how === 'idle' ? 300 : 60000, checkMs: 50 });
    try {
      const peers = [await deadPeer(hub, '/run'), await deadPeer(hub, '/ui'), await deadPeer(hub, '/ctl')];
      const t0 = Date.now(); if (how === 'close') hub.close();
      await Promise.race([hub.closed, sleep(5000).then(() => { throw new Error(how + ': still open'); })]);
      assert.ok(Date.now() - t0 < 300 + 500 + (how === 'idle' ? 400 : 0), `${how}: ${Date.now() - t0} ms`);
      for (const s of peers) s.destroy();
      const h2 = await startHub({ dir, port: 0 }); await h2.close();
    } finally { await hub.close(); fs.rmSync(dir, { recursive: true, force: true }); }
  }
});

test('hub: after close() new upgrades are refused and the start lock is free', async () => {
  const dir = hubDir(); const hub = await startHub({ dir, port: 0 });
  try { const p = hub.close(); const r = await upgradeRaw(hub.port, { p: '/run' }).catch(() => ({ status: 0 })); assert.ok([0, 503].includes(r.status)); r.sock?.destroy(); await p; await (await startHub({ dir, port: 0 })).close(); }
  finally { await hub.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('hub heartbeat: a peer that does not answer pings is terminated, so is one sending unsolicited pongs; a healthy one survives', () => hubWith(async (hub, dir) => {
  const silent = await connectHub({ dir, role: 'run', path: '/run' }); silent.ws._receiver.removeAllListeners('ping'); // never pongs
  const noisy = await connectHub({ dir, role: 'run', path: '/run' }); noisy.ws._receiver.removeAllListeners('ping');
  const healthy = await connectHub({ dir, role: 'run', path: '/run' });
  const closed = ws => new Promise(r => ws.on('close', () => r(Date.now()))); const t0 = Date.now();
  const sc = closed(silent.ws), nc = closed(noisy.ws); const spam = setInterval(() => { try { noisy.ws.pong(crypto.randomBytes(8)); noisy.ws.pong(Buffer.alloc(8)); } catch {} }, 20);
  try { assert.ok(await sc - t0 < 450, 'silent'); assert.ok(await nc - t0 < 450, 'unsolicited pongs do not count'); await sleep(550); assert.equal(healthy.ws.readyState, WebSocket.OPEN, 'healthy peer survives 5+ intervals'); }
  finally { clearInterval(spam); closeAll([silent, noisy, healthy]); }
}, { idleMs: 60000, pingMs: 100 }));

test('hub idle: an authenticated run keeps the hub alive, a pre-auth socket does not, a ticket holds it until it expires', async () => {
  const dir = hubDir(); const hub = await startHub({ dir, port: 0, idleMs: 300, checkMs: 50, ticketMs: 800, authMs: 10000 });
  try {
    const pre = await wsOpen(hub, '/run'); const run = await connectHub({ dir, role: 'run', path: '/run' });
    run.ws.send(JSON.stringify({ t: 'run', runId: 'idle', label: 'idle', interactive: false })); run.ws.send(JSON.stringify({ t: 'base', n: 0, tabs: [], events: [] })); // the relay closes a run that sends nothing
    await sleep(700); assert.ok(readHubInfo(dir), 'a run keeps it alive past idleMs');
    run.ws.close(); await until(() => run.ws.readyState === WebSocket.CLOSED, 2000, 'run closed'); const t0 = Date.now();
    await ticketOf(hub, dir);
    await hub.closed; const took = Date.now() - t0; assert.ok(took >= 700, `the ticket held it ${took} ms`); assert.ok(took < 800 + 300 + 800, `then it exited (${took} ms)`);
    pre.ws.terminate();
  } finally { await hub.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('hub: child process with sockets: ctl ticket, ui redeem, run connect, stop exits 0 and leaves the marker', async () => {
  const dir = hubDir(); const c = hubChild(dir);
  try {
    await settled(c); assert.ok(c.up());
    const info = readHubInfo(dir), hub = { port: info.port };
    const run = await connectHub({ dir, role: 'run', path: '/run', onMessage: () => {} });
    const ui = await wsUi(hub, { t: 'ticket', v: await ticketOf(hub, dir) }); assert.equal((await ui.next()).t, 'session');
    const k = await connectHub({ dir, role: 'ctl', path: '/ctl' }); k.ws.send('{"t":"stop","reason":"cli"}');
    assert.deepEqual(await c.exited, { code: 0, sig: null }); assert.ok(!fs.existsSync(path.join(dir, 'ui.json')), 'ui.json gone');
    assert.ok(readStopped(dir).has(info.generation)); run.ws.terminate();
  } finally { c.p.kill('SIGKILL'); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('hub: a stopped.json that is not ours or malformed is not read', () => {
  const dir = hubDir(); const f = path.join(dir, 'stopped.json');
  try {
    const G = 'a'.repeat(32), none = d => assert.equal(readStopped(d).size, 0);
    none(dir);
    writePrivateJson(f, { list: [{ generation: G, ts: 5 }] }); assert.deepEqual([...readStopped(dir)], [G]);
    for (const v of [{ generation: G, ts: 5 }, { list: [{ generation: 'zz', ts: 5 }] }, { list: [{ generation: G, ts: 'x' }] }, { list: [{ generation: G, ts: 5, x: 1 }] }, { list: [], x: 1 }, { list: Array.from({ length: 17 }, () => ({ generation: G, ts: 5 })) }, []]) { writePrivateJson(f, v); none(dir); }
    writePrivateJson(f, { list: [{ generation: G, ts: 5 }] }); fs.chmodSync(f, 0o644); if (process.platform !== 'win32') none(dir);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('hub: a key that is not canonical base64url is refused by readHubInfo', () => {
  const dir = hubDir();
  try {
    const good = { app: 'e2ebot-hub', pid: process.pid, port: 4000, version: '1', proto: 1, generation: 'b'.repeat(32) };
    writePrivateJson(path.join(dir, 'ui.json'), { ...good, key: 'a'.repeat(43) }); assert.equal(readHubInfo(dir), null, 'last char has stray bits');
    writePrivateJson(path.join(dir, 'ui.json'), { ...good, key: 'A'.repeat(43) }); assert.ok(readHubInfo(dir));
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

// ---- B2a fixes: pre-auth, shutdown and bookkeeping gaps ----
// A masked client frame (mask key 0, so the payload is as is).
const wsFrame = (op, payload, fin = true) => { const b = Buffer.from(payload), n = b.length; return Buffer.concat([Buffer.from([(fin ? 0x80 : 0) | op, n < 126 ? 0x80 | n : 0x80 | 126, ...(n < 126 ? [] : [n >> 8, n & 255]), 0, 0, 0, 0]), b]); };
// Opens /ui over a raw socket: the upgrade request and `tail` go out in ONE write (tail = the head ws gets).
const rawUi = (hub, tail = Buffer.alloc(0)) => {
  const s = net.connect(hub.port, '127.0.0.1'); let out = ''; s.on('error', () => {}); s.on('data', d => { out += d; });
  const r = { sock: s, out: () => out, closed: new Promise(c => s.on('close', c)), opened: until(() => out.includes('\r\n\r\n'), 3000, 'upgrade reply').catch(() => {}) };
  s.on('connect', () => s.write(Buffer.concat([Buffer.from(`GET /ui HTTP/1.1\r\nHost: 127.0.0.1:${hub.port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: ${WSKEY}\r\nOrigin: http://127.0.0.1:${hub.port}\r\n\r\n`), tail])));
  return r;
};
const within = (pr, ms, what) => Promise.race([pr, sleep(ms).then(() => { throw new Error(what + ': not within ' + ms + ' ms'); })]);
const redeems = async (hub, t) => assert.equal((await (await wsUi(hub, { t: 'ticket', v: t })).next()).t, 'session', 'the ticket still redeems on a fresh socket');

test('hub sockets: frames buffered behind a bad frame never act (the ticket stays redeemable)', () => hubWith(async (hub, dir) => {
  const tk = JSON.stringify({ t: 'ticket', v: '' });
  for (const how of ['in the request bytes', 'in the next write']) {
    const t = await ticketOf(hub, dir), both = Buffer.concat([wsFrame(2, 'xx'), wsFrame(1, tk.replace('""', JSON.stringify(t)))]);
    const r = rawUi(hub, how === 'in the request bytes' ? both : undefined);
    if (how !== 'in the request bytes') { await r.opened; r.sock.write(both); }
    await within(r.closed, 2000, how); assert.ok(!/session/.test(r.out()), how + ': no session sent');
    await redeems(hub, t);
  }
}, { idleMs: 60000 }));

const heads = []; // the head length of every upgrade the hub saw (test hook)
test('hub sockets: the pre-auth byte budget counts the request bytes and fragments, and a valid frame inside the excess never authenticates', () => hubWith(async (hub, dir) => {
  const mk = t => JSON.stringify({ t: 'ticket', v: t });
  { // one write: the request and over 4 KiB behind it
    const t = await ticketOf(hub, dir), n0 = heads.length, r = rawUi(hub, Buffer.concat([wsFrame(1, mk(t)), wsFrame(2, Buffer.alloc(4500))]));
    await within(r.closed, 2000, 'over-budget head'); assert.equal(r.out(), '', 'no upgrade answer at all, so no ok and no session');
    assert.ok(heads.slice(n0).some(h => h > 4096), `the hub saw the excess bytes in the upgrade head: ${heads.slice(n0)}`); await redeems(hub, t);
  }
  { // 2.5 KiB in the request bytes, 2.5 KiB later
    const t = await ticketOf(hub, dir), r = rawUi(hub, wsFrame(1, mk(t) + ' '.repeat(2500), false)); await r.opened;
    r.sock.write(wsFrame(0, ' '.repeat(2500))); await within(r.closed, 2000, 'head + fragment'); assert.ok(!/session/.test(r.out())); await redeems(hub, t);
  }
  { // only the budget can close this one: no message completes. 3 KiB in the request bytes (counted once), 1.2 KiB later
    const r = rawUi(hub, wsFrame(1, ' '.repeat(3000), false)); await r.opened;
    r.sock.write(wsFrame(0, ' '.repeat(900), false)); await sleep(150); assert.equal(r.sock.destroyed, false, '3 KiB + 0.9 KiB is under 4 KiB');
    r.sock.write(wsFrame(0, ' '.repeat(300), false)); await within(r.closed, 2000, 'head counted once, then the budget');
  }
  { // two fragments of 2.5 KiB after the upgrade
    const t = await ticketOf(hub, dir), r = rawUi(hub); await r.opened;
    r.sock.write(wsFrame(1, mk(t) + ' '.repeat(2500), false)); await sleep(50); assert.equal(r.sock.destroyed, false, 'under budget so far');
    r.sock.write(wsFrame(0, ' '.repeat(2500))); await within(r.closed, 2000, 'two fragments'); assert.ok(!/session/.test(r.out())); await redeems(hub, t);
  }
}, { idleMs: 60000, _test: { upgrade: x => heads.push(x.head) } }));

test('hub ui: at most 8 replaced sockets wait for their close reply: the ninth forces the oldest closed, and a later replacement still gets 4409', () => hubWith(async (hub, dir) => {
  const socks = [], sess = /"v":"([\w-]{43})"/, got4409 = r => r.out().includes('\u0002\u00119'); // close frame 88 02 11 39
  try {
    const r1 = rawUi(hub, wsFrame(1, JSON.stringify({ t: 'ticket', v: await ticketOf(hub, dir) }))); socks.push(r1);
    await until(() => sess.test(r1.out()), 3000, 'session'); const token = sess.exec(r1.out())[1];
    const next = async () => { const r = rawUi(hub, wsFrame(1, JSON.stringify({ t: 'session', v: token }))); socks.push(r); await until(() => r.out().includes('"ready"'), 3000, 'ready'); return r; };
    for (let i = 0; i < 8; i++) await next(); // r2..r9: r1..r8 wait for a close reply that raw sockets never send
    await until(() => got4409(socks[7]), 3000, 'r8 told 4409'); await sleep(100);
    assert.deepEqual(socks.map(r => r.sock.destroyed), Array(9).fill(false), 'eight waiting: none cut yet (the close timeout is 30 s)');
    const r10 = await next(); // the ninth retiring socket: the oldest is cut now
    await within(socks[0].closed, 2000, 'oldest cut by the cap'); await sleep(100);
    assert.deepEqual(socks.slice(1).map(r => r.sock.destroyed), Array(9).fill(false), 'only the oldest was cut');
    const r11 = await next(); await until(() => got4409(r10), 3000, 'replaced socket told 4409 after an older close event fired');
    assert.ok(got4409(r1) && got4409(socks[1]), 'the others were told too'); assert.ok(r11.out().includes('"ready"'));
  } finally { for (const r of socks) r.sock.destroy(); }
}, { idleMs: 60000, closeGraceMs: 30000 }));

test('hub: a rejected upgrade whose reply write is still pending is destroyed by close() and the lock is free', async () => {
  const held = [], dir = hubDir();
  const hub = await startHub({ dir, port: 0, closeGraceMs: 300, idleMs: 60000, _test: { holdReject: (sock, code) => { held.push({ sock, code }); return true; } } });
  const s = net.connect(hub.port, '127.0.0.1'); s.on('error', () => {});
  try {
    s.on('connect', () => s.write(`GET /run HTTP/1.1\r\nHost: evil.test\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: ${WSKEY}\r\n\r\n`));
    await until(() => held.length === 1, 3000, 'reject dispatched'); const h = held[0].sock;
    assert.equal(held[0].code, 421); assert.ok(!h.destroyed && !h.writableEnded, 'the reply write is still pending when close() starts');
    const t0 = Date.now(); hub.close(); await within(hub.closed, 300 + 500, 'shutdown');
    assert.ok(h.destroyed, 'the pending socket was destroyed'); assert.ok(Date.now() - t0 < 800);
    const h2 = await startHub({ dir, port: 0 }); await h2.close();
  } finally { s.destroy(); await hub.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('hub: a rejected upgrade whose peer stops reading does not hold the shutdown; a new hub takes the lock', async () => {
  const dir = hubDir(), hub = await startHub({ dir, port: 0, closeGraceMs: 300, idleMs: 60000 }), socks = [];
  try {
    for (const host of ['evil.test', `127.0.0.1:${hub.port}`]) { const s = net.connect(hub.port, '127.0.0.1'); s.on('error', () => {}); s.pause(); s.on('connect', () => s.write(`GET ${host === 'evil.test' ? '/run' : '/nope'} HTTP/1.1\r\nHost: ${host}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: ${WSKEY}\r\n\r\n`)); socks.push(s); }
    socks.push(net.connect(hub.port, '127.0.0.1').on('error', () => {})); // a bare connection that sent nothing
    await sleep(100); const t0 = Date.now(); hub.close();
    await within(hub.closed, 300 + 500, 'shutdown'); assert.ok(Date.now() - t0 < 800);
    const h2 = await startHub({ dir, port: 0 }); await h2.close();
  } finally { for (const s of socks) s.destroy(); await hub.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('hub ui: twenty fast replacements of one session with withheld close replies leave the hub healthy', () => hubWith(async (hub, dir) => {
  const first = await wsUi(hub, { t: 'ticket', v: await ticketOf(hub, dir) }), tok = (await first.next()).v; await first.next();
  const all = [first]; first.ws._socket.pause();
  try {
    for (let i = 0; i < 20; i++) { const n = await wsUi(hub, { t: 'session', v: tok }); assert.deepEqual(await n.next(), { t: 'ready', gen: hub.generation }); n.ws._socket.pause(); all.push(n); }
    const k = await connectHub({ dir, role: 'ctl', path: '/ctl' }); k.ws.close();
    const cur = all.at(-1); cur.ws._socket.resume(); await sleep(150); assert.equal(cur.ws.readyState, WebSocket.OPEN); assert.equal(cur.code, undefined, 'the current socket stays attached');
    for (let i = 0; i < 8; i++) { const u = await wsUi(hub, { t: 'ticket', v: await ticketOf(hub, dir) }); await u.next(); all.push(u); }
    assert.equal(await (await wsUi(hub, { t: 'session', v: tok })).closed, 4401, 'the evicted token is refused at once');
  } finally { closeAll(all); }
}, { idleMs: 60000 }));

test('hub ctl: a stop whose marker cannot be written says error, keeps the hub running and logs one line; an unreadable stopped.json never blocks a start', async () => {
  const dir = hubDir(), hub = await startHub({ dir, port: 0, idleMs: 60000, _writeMarker: () => { throw new Error('disk full'); } });
  try {
    await withStderr(async lines => {
      const k = await connectHub({ dir, role: 'ctl', path: '/ctl' }), got = new Promise(r => k.ws.once('message', d => r(JSON.parse(d.toString()))));
      k.ws.send('{"t":"stop","reason":"cli"}'); assert.deepEqual(await got, { t: 'error', why: 'marker' });
      await sleep(200); assert.equal((await hubGet(hub.port, { url: '/status' })).status, 200, 'the hub keeps running'); assert.equal(hub.generation, readHubInfo(dir).generation);
      assert.equal(lines.filter(l => /stop marker/.test(l)).length, 1); k.ws.close();
    });
  } finally { await hub.close(); }
  try {
    fs.mkdirSync(path.join(dir, 'stopped.json'));
    const h2 = await startHub({ dir, port: 0 }); assert.equal(readStopped(dir).size, 0, 'an unreadable stopped.json is an empty set'); await h2.close(); // a start never needs to clear it
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('hub ui: an expired ticket tried twice is refused twice and never warns "used twice"', () => hubWith(async (hub, dir) => withStderr(async lines => {
  const t = await ticketOf(hub, dir); await sleep(250);
  assert.equal(await (await wsUi(hub, { t: 'ticket', v: t })).closed, 4401); assert.equal(await (await wsUi(hub, { t: 'ticket', v: t })).closed, 4401);
  assert.equal(lines.filter(l => /used twice/.test(l)).length, 0);
}), { idleMs: 60000, ticketMs: 200 }));

test('hub: invalid timing options throw TypeError before the lock; the lock is free afterwards', async () => {
  const dir = hubDir();
  try {
    for (const o of [{ pingMs: 0 }, { authMs: -1 }, { ticketMs: 1.5 }, { ctlMs: '5' }, { closeGraceMs: NaN }, { idleMs: 0 }, { checkMs: 0 }]) await assert.rejects(startHub({ dir, port: 0, ...o }), TypeError, JSON.stringify(o));
    const h = await startHub({ dir, port: 0, uiAuthMs: -5, bogus: 1 }); await h.close(); // unknown names are not passed on
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('hub auth: one changed field of the client transcript is refused (reflection, role, path, ranges); the unchanged one is accepted', () => hubWith(async (hub, dir) => {
  const key = keyOf(dir);
  // Sends the MAC of the true transcript with `kind` and the fields in `ff` replaced; everything else (nonces, gen, ranges) is as sent.
  const mk = async (p, { kind = 'c', ff = {} } = {}) => {
    const c = await wsOpen(hub, p), h = await c.next(), base = { role: p.slice(1), path: p, gen: h.gen, sn: h.sn, sp: h.sp, cp: [1, 1] }, a = clientAuth(key, base);
    c.ws.send(JSON.stringify({ ...a.msg, mac: authMac(key, kind, { ...base, cn: a.f.cn, ...ff }) })); return c;
  };
  assert.equal((await (await mk('/run')).next()).t, 'ok', 'control: the helper builds a valid auth');
  const extra = { sel: 1, conn: 'r1' };
  for (const [name, p, o] of [
    ['hub-ok prefix', '/run', { kind: 's', ff: extra }], ['hub-reject prefix', '/run', { kind: 'x' }],
    ['role only', '/run', { ff: { role: 'ctl' } }], ['path only', '/run', { ff: { path: '/ctl' } }], ['path only on /ctl', '/ctl', { ff: { path: '/run' } }],
    ['hello range changed on its way (sp)', '/run', { ff: { sp: [1, 3] } }], ['client range (cp)', '/run', { ff: { cp: [1, 2] } }],
  ]) { const c = await mk(p, o); assert.equal(await c.closed, 4401, name); assert.deepEqual(c.msgs, [], name + ': nothing sent back'); }
}, { idleMs: 60000 }));

test('hub sockets: a shutdown answers 503 (not a refused connect) while a stuck peer holds the grace, and slots free up', async () => {
  const dir = hubDir(), hub = await startHub({ dir, port: 0, closeGraceMs: 700, idleMs: 60000 });
  try {
    const peer = await deadPeer(hub, '/run');
    const t0 = Date.now(); hub.close(); await sleep(150);
    const r = await upgradeRaw(hub.port, { p: '/run' }); assert.equal(r.status, 503, 'upgrade during the grace'); assert.match(r.out, /Content-Security-Policy/);
    await within(hub.closed, 700 + 600, 'shutdown'); assert.ok(Date.now() - t0 >= 600, 'the stuck peer held the grace open');
    peer.destroy();
  } finally { await hub.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('hub client: one shared deadline expires when the delays are split over upgrade, hello and ok; the same fixture completes with a longer deadline', async () => {
  const T = 600, dir = hubDir(), key = crypto.randomBytes(32), gen = 'e'.repeat(32), sn = 'S'.repeat(21) + 'A', part = Math.round(T * 0.4), seen = []; // 3 x 240 ms: no stage alone is near T
  const wss = new WebSocketServer({ noServer: true, perMessageDeflate: false }), srv = http.createServer();
  srv.on('upgrade', (rq, sock, head) => { sock.on('error', () => {}); setTimeout(() => wss.handleUpgrade(rq, sock, head, ws => {
    ws.on('error', () => {}); setTimeout(() => { try { hello(ws, gen, sn); } catch {} }, part);
    ws.on('message', d => { const f = checkAuth(key, JSON.parse(d.toString()), { path: '/run', gen, sn, sp: [1, 1] }); if (!f) return; seen.push('verified'); setTimeout(() => { if (ws.readyState !== WebSocket.OPEN) return; seen.push('proof'); try { ws.send(JSON.stringify(serverProof(key, f, 1, 'r1'))); } catch {} }, part); seen.push('scheduled'); });
  }), part); });
  await new Promise(r => srv.listen(0, '127.0.0.1', r));
  writePrivateJson(path.join(dir, 'ui.json'), { app: 'e2ebot-hub', pid: process.pid, port: srv.address().port, key: key.toString('base64url'), version: '1', proto: 1, generation: gen });
  try {
    const t0 = Date.now(); await assert.rejects(connectHub({ dir, role: 'run', path: '/run', timeoutMs: T }), /hub absent/);
    const took = Date.now() - t0; assert.ok(took >= T - 50 && took < T + 200, `rejected after ${took} ms (no stage had its own deadline: each stage alone took ${part} ms)`);
    assert.deepEqual(seen, ['verified', 'scheduled'], 'the auth was verified and the proof scheduled; the client gave up before it was sent');
    seen.length = 0; const r = await connectHub({ dir, role: 'run', path: '/run', timeoutMs: 3000 }); assert.equal(r.conn, 'r1'); assert.deepEqual(seen, ['verified', 'scheduled', 'proof'], 'the longer deadline lets the same fixture complete'); r.ws.close();
  } finally { for (const c of wss.clients) c.terminate(); srv.closeAllConnections(); srv.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});

// ---- hub relay (B2b): fake runs and fake dashboards against a real hub ---------------------------------------------------
let fakeN = 0;
const tabRec = (tabId, ep = 0, o = {}) => ({ tabId, url: 'https://app.test/' + tabId, title: tabId, status: ep % 2 ? 'blocked' : 'open', ep, ...o });
const wireFrame = (kind, ep, fid, seq, sid, tab, n = 8) => {
  const t = Buffer.from(tab), h = Buffer.alloc(18); h[0] = kind; h.writeUInt32BE(ep, 1); h.writeUInt32BE(fid, 5); h.writeUInt32BE(seq, 9); h.writeUInt32BE(sid, 13); h[17] = t.length;
  return Buffer.concat([h, t, Buffer.alloc(n, 7)]);
};
const relayHub = (fn, opts = {}) => hubWith(fn, { authMs: 10000, pingMs: 60000, ...opts });
// A run that speaks the relay protocol by hand. `base: false` stops after `run`, `hello: false` after the handshake.
const fakeRun = async (hub, dir, { interactive = true, tabs = [], events = [], label = 'lbl', hello = true, base = true, group, proto } = {}) => {
  const r = { msgs: [], sids: [], n: 0, answered: 0, runId: 'rid-' + (++fakeN) };
  const c = await connectHub({ dir, role: 'run', path: '/run', ...(proto && { proto }), onMessage: (d, bin) => { if (bin) return; const m = JSON.parse(d.toString()); r.msgs.push(m); if (m.t === 'sync') r.sids.push(m.sid); } });
  Object.assign(r, { ws: c.ws, conn: c.conn });
  r.closed = new Promise(res => c.ws.on('close', code => { r.code = code; res(code); }));
  r.send = m => c.ws.send(JSON.stringify(m));
  r.bin = b => c.ws.send(b);
  r.of = t => r.msgs.filter(m => m.t === t);
  r.wait = (pred, what = 'run message') => until(() => r.msgs.some(pred), 4000, what);
  r.delta = m => { r.n++; r.send({ ...m, n: r.n }); };
  r.tab = (tabId, ep = 0) => r.delta({ t: 'tab', tab: tabRec(tabId, ep) });
  r.sync = async ({ count = 1, tabs: ts = [], events: es = [], frames = () => [] } = {}) => { // answers every sync the hub has asked for, after at least `count` new ones
    await until(() => r.sids.length >= r.answered + count, 4000, 'sync request'); const todo = r.sids.slice(r.answered); r.answered = r.sids.length;
    for (const sid of todo) { r.send({ t: 'snapshot', sid, n: r.n, tabs: ts, events: es }); for (const f of frames(sid)) r.bin(f); r.send({ t: 'sync-end', sid }); }
    return todo.at(-1);
  };
  if (hello) r.send({ t: 'run', runId: r.runId, label, interactive, ...(group !== undefined && { group }) });
  if (hello && base) r.send({ t: 'base', n: 0, tabs, events });
  return r;
};
// A dashboard: ticket, /ui socket, every text message and every decoded frame (kind 3).
const fakeUi = async (hub, dir, { autoPong = true, session, onFrame } = {}) => {
  const u = { msgs: [], frames: [], rq: 0 };
  const ws = new WebSocket(`ws://127.0.0.1:${hub.port}/ui`, { perMessageDeflate: false, autoPong, headers: { Origin: `http://127.0.0.1:${hub.port}` } });
  u.ws = ws; u.opened = new Promise(r => ws.on('open', r)); ws.on('error', () => {});
  u.closed = new Promise(r => ws.on('close', code => { u.code = code; r(code); }));
  ws.on('message', (d, bin) => {
    if (!bin) return u.msgs.push(JSON.parse(d.toString()));
    const R = d[1]; assert.equal(d[0], 3); const L = d[10 + R];
    onFrame?.(d.toString('latin1', 2, 2 + R), d.toString('latin1', 11 + R, 11 + R + L), d.readUInt32BE(2 + R), d.readUInt32BE(6 + R), d.subarray(11 + R + L));
    u.frames.push({ at: performance.now(), run: d.toString('latin1', 2, 2 + R), ep: d.readUInt32BE(2 + R), seq: d.readUInt32BE(6 + R), tab: d.toString('latin1', 11 + R, 11 + R + L), n: d.length - 11 - R - L });
  });
  u.send = m => ws.send(JSON.stringify(m));
  u.of = t => u.msgs.filter(m => m.t === t);
  u.wait = (pred, what = 'ui message') => until(() => u.msgs.some(pred), 4000, what);
  u.take = (run, tabId, ep = 0, extra = {}) => u.send({ t: 'take', run, rq: ++u.rq, tabId, ep, ...extra });
  await u.opened; u.send(session ? { t: 'session', v: session } : { t: 'ticket', v: await ticketOf(hub, dir) });
  await u.wait(m => m.t === 'ready'); u.session = u.of('session')[0]?.v;
  return u;
};
// A run with a live dashboard on it: the sync is answered and the snapshot arrived.
const liveUi = async (hub, dir, r, o) => { const u = await fakeUi(hub, dir, o); await r.sync(); await u.wait(m => m.t === 'snapshot'); return u; };
const stop = (...xs) => { for (const x of xs) x?.ws?.terminate(); };

test('relay 1: the directory lists runs with a base, adds, removes (only to viewers that saw them) and tells why', () => relayHub(async (hub, dir) => {
  const a = await fakeRun(hub, dir, { label: 'A', interactive: false }), b = await fakeRun(hub, dir, { label: 'B' }), idle = await fakeRun(hub, dir, { base: false });
  const u = await fakeUi(hub, dir); const list = u.of('runs')[0].list;
  assert.deepEqual(list.map(x => x.run).sort(), [a.conn, b.conn].sort());
  assert.deepEqual(list.find(x => x.run === a.conn), { run: a.conn, runId: a.runId, label: 'A', interactive: false, color: 0, group: a.conn });
  idle.send({ t: 'base', n: 0, tabs: [], events: [] }); await u.wait(m => m.t === 'run-added' && m.run === idle.conn);
  a.send({ t: 'bye', reason: 'end' }); await u.wait(m => m.t === 'run-removed' && m.run === a.conn && m.why === 'end');
  b.ws.terminate(); await u.wait(m => m.t === 'run-removed' && m.run === b.conn && m.why === 'lost');
  const early = await fakeRun(hub, dir, { base: false }); early.ws.terminate(); await early.closed; await sleep(150);
  assert.ok(!u.msgs.some(m => m.run === early.conn), 'a run that never had a base is never announced or removed');
  stop(idle, u);
}));

test('relay 2: nothing before run and base: order breaks and a missing base close the run', () => relayHub(async (hub, dir) => {
  const cases = [['tab before run', r => r.tab('t1'), 4400, { hello: false }], ['base before run', r => r.send({ t: 'base', n: 0, tabs: [], events: [] }), 4400, { hello: false }],
    ['tab before base', r => r.send({ t: 'tab', n: 1, tab: tabRec('t1') }), 4400, { base: false }], ['run twice', r => r.send({ t: 'run', runId: 'x', label: 'l', interactive: true }), 4400],
    ['frame before base', r => r.bin(wireFrame(1, 0, 1, 0, 0, 't1')), 4400, { base: false }], ['base twice', r => r.send({ t: 'base', n: 0, tabs: [], events: [] }), 4400]];
  for (const [what, act, code, o] of cases) { const r = await fakeRun(hub, dir, o); act(r); assert.equal(await within(r.closed, 3000, what), code, what); }
  const slow = await fakeRun(hub, dir, { base: false }); const t0 = Date.now(); assert.equal(await slow.closed, 4408); assert.ok(Date.now() - t0 < 2500);
  assert.equal(hub.stats.runErrors >= cases.length + 1, true);
}, { helloMs: 400 }));

test('relay 3: the hub stamps who spoke: run on every delta, viewer on every forward; client-set identity fields are refused', () => relayHub(async (hub, dir) => {
  const r = await fakeRun(hub, dir, { tabs: [tabRec('t1')] }); const a = await liveUi(hub, dir, r), b = await liveUi(hub, dir, r);
  r.delta({ t: 'event', tabId: 't1', ep: 0, ev: { type: 'load' } });
  for (const u of [a, b]) { await u.wait(m => m.t === 'event'); assert.equal(u.of('event')[0].run, r.conn); }
  a.take(r.conn, 't1'); b.take(r.conn, 't1');
  await until(() => r.of('take').length === 2, 3000, 'two takes'); const [x, y] = r.of('take');
  assert.match(x.viewer, /^v\d+$/); assert.notEqual(x.viewer, y.viewer);
  assert.deepEqual(x, { t: 'take', viewer: x.viewer, rq: 1, tabId: 't1', ep: 0 });
  a.send({ t: 'take', run: r.conn, rq: 9, tabId: 't1', ep: 0, viewer: 'v99' }); await until(() => hub.stats.inputsDropped >= 1, 2000, 'dropped');
  assert.equal(r.of('take').length, 2);
  r.send({ t: 'tab', n: r.n + 1, tab: tabRec('t2'), run: 'r99' }); assert.equal(await r.closed, 4400);
  stop(a, b);
}));

test('relay 4: sync order: the viewer is pending until its snapshot; deltas before it are not sent; snapshot n must match', () => relayHub(async (hub, dir) => {
  const r = await fakeRun(hub, dir, { tabs: [tabRec('t1')] }); r.delta({ t: 'event', tabId: 't1', ep: 0, ev: { type: 'a' } });
  const u = await fakeUi(hub, dir); await until(() => r.sids.length === 1, 3000, 'sync');
  r.delta({ t: 'event', tabId: 't1', ep: 0, ev: { type: 'while-pending' } }); await sleep(150);
  assert.equal(u.of('event').length, 0, 'a pending viewer gets no deltas');
  r.send({ t: 'snapshot', sid: r.sids[0], n: r.n, tabs: [tabRec('t1')], events: [{ tabId: 't1', ep: 0, ev: { type: 'a' } }] });
  await u.wait(m => m.t === 'snapshot'); assert.equal(u.of('snapshot')[0].n, 2); assert.equal(u.of('snapshot')[0].run, r.conn);
  r.delta({ t: 'event', tabId: 't1', ep: 0, ev: { type: 'after' } }); await u.wait(m => m.t === 'event' && m.ev.type === 'after');
  assert.deepEqual(u.msgs.map(m => m.t).filter(t => t === 'snapshot' || t === 'event'), ['snapshot', 'event']);
  stop(u, r); await u.closed; const r2 = await fakeRun(hub, dir); const u2 = await fakeUi(hub, dir); await until(() => r2.sids.length === 1, 3000, 'sync 2');
  r2.send({ t: 'snapshot', sid: r2.sids[0], n: 7, tabs: [], events: [] }); assert.equal(await r2.closed, 4400, 'a snapshot at the wrong n');
  stop(u2);
}));

test('relay 5: a pending viewer is refused take and release (why sync) and its input is dropped; run sees nothing', () => relayHub(async (hub, dir) => {
  const r = await fakeRun(hub, dir, { tabs: [tabRec('t1')] }); const u = await fakeUi(hub, dir); await until(() => r.sids.length === 1, 3000, 'sync');
  u.take(r.conn, 't1'); const rep = await (async () => { await u.wait(m => m.t === 'take-reply'); return u.of('take-reply')[0]; })();
  assert.deepEqual(rep, { t: 'take-reply', run: r.conn, rq: 1, tabId: 't1', ok: false, why: 'sync' });
  u.send({ t: 'release', run: r.conn, rq: 2, tabId: 't1', lease: 5 }); await u.wait(m => m.t === 'release-reply');
  assert.equal(u.of('release-reply')[0].why, 'sync');
  u.send({ t: 'input', run: r.conn, lease: 5, m: { type: 'key', tabId: 't1', action: 'down', key: 'a' } }); await until(() => hub.stats.inputsDropped >= 1, 2000, 'input dropped');
  await sleep(100); assert.deepEqual(r.msgs.map(m => m.t).filter(t => t !== 'viewers' && t !== 'sync'), []);
  stop(u);
}));

test('relay 6: a snapshot is not the table: a tab named only in a snapshot gets no frames', () => relayHub(async (hub, dir) => {
  const r = await fakeRun(hub, dir, { tabs: [tabRec('t1')] }); const u = await fakeUi(hub, dir); const sid = await r.sync({ tabs: [tabRec('t1'), tabRec('ghost')] });
  await u.wait(m => m.t === 'snapshot'); r.bin(wireFrame(1, 0, 1, 0, 0, 'ghost')); r.bin(wireFrame(1, 0, 1, 0, 0, 't1'));
  await until(() => u.frames.length === 1, 3000, 'frame'); await sleep(100);
  assert.deepEqual(u.frames.map(f => f.tab), ['t1']); assert.equal(hub.stats.privacyDrops, 1);
  assert.ok(sid > 0); stop(u);
}));

test('relay 7: sync frames: only for a known sid in the receiving state, once per tab, only to the owner', () => relayHub(async (hub, dir) => {
  const r = await fakeRun(hub, dir, { tabs: [tabRec('t1'), tabRec('t2')] }); const live = await liveUi(hub, dir, r);
  const u = await fakeUi(hub, dir); await until(() => r.sids.length === 2, 3000, 'sync'); const sid = r.sids[1];
  r.bin(wireFrame(2, 0, 1, 0, sid, 't1')); r.bin(wireFrame(2, 0, 1, 0, 12345, 't1')); await sleep(100);
  assert.equal(hub.stats.syncDrops, 2, 'before the snapshot and an unknown sid'); assert.equal(u.frames.length, 0);
  r.send({ t: 'snapshot', sid, n: r.n, tabs: [tabRec('t1'), tabRec('t2')], events: [] }); await u.wait(m => m.t === 'snapshot');
  r.bin(wireFrame(2, 0, 2, 0, sid, 't1')); r.bin(wireFrame(2, 0, 3, 0, sid, 't1')); r.bin(wireFrame(2, 0, 2, 0, sid, 't2'));
  await until(() => u.frames.length === 2, 3000, 'two frames'); await sleep(100);
  assert.deepEqual(u.frames.map(f => f.tab).sort(), ['t1', 't2']); assert.equal(hub.stats.syncDrops, 3, 'a second frame of a tab in one sync');
  assert.equal(live.frames.length, 0, 'sync frames never reach another viewer');
  r.tab('t3'); const other = await fakeRun(hub, dir, { tabs: [tabRec('t1'), tabRec('t3')] }); const drops = hub.stats.syncDrops;
  other.bin(wireFrame(2, 0, 50, 50, sid, 't3')); await until(() => hub.stats.syncDrops === drops + 1, 3000, 'foreign sid dropped'); await sleep(100); assert.equal(u.frames.length, 2, 'a run cannot use the sid of another run (fresh tab in both runs, fresh fid)');
  stop(u, live);
}));

test('relay 8: sync slots: syncSlots hub-wide, one per viewer, an orphan stays charged until the run answers', () => relayHub(async (hub, dir) => {
  const r = await fakeRun(hub, dir, { tabs: [tabRec('t1')] }), r2 = await fakeRun(hub, dir); const us = []; for (let i = 0; i < 3; i++) us.push(await fakeUi(hub, dir));
  await until(() => r.sids.length === 2, 3000, 'two syncs'); await sleep(150); assert.equal(r.sids.length, 2, 'only syncSlots at once, hub-wide'); assert.equal(r2.sids.length, 0, 'a viewer has one slot at a time: r2 waits for r');
  us[0].ws.terminate(); await sleep(150); assert.equal(r.sids.length, 2, 'the orphaned slot is still charged');
  const first = r.sids[0]; r.send({ t: 'snapshot', sid: first, n: r.n, tabs: [], events: [] }); r.send({ t: 'sync-end', sid: first });
  await until(() => r.sids.length === 3, 3000, 'the freed slot goes to the third viewer'); assert.equal(us[0].msgs.filter(m => m.t === 'snapshot').length, 0, 'the orphan gets nothing');
  stop(...us);
}, { syncSlots: 2 }));

test('relay 8b: a live viewer that waits past syncMs ends the run (4408); an orphan slot is retired at its deadline; retiredBatches caps the orphans', () => relayHub(async (hub, dir) => {
  const r = await fakeRun(hub, dir, { tabs: [tabRec('t1')] }); const u = await fakeUi(hub, dir); const t0 = Date.now();
  assert.equal(await within(r.closed, 3000, 'syncMs'), 4408); assert.ok(Date.now() - t0 >= 400, 'not before syncMs'); stop(u); await u.closed;
  const r2 = await fakeRun(hub, dir, { tabs: [tabRec('t1')] }); const a = await fakeUi(hub, dir), b = await fakeUi(hub, dir);
  await until(() => r2.sids.length === 1, 3000, 'first sync'); a.ws.terminate(); await until(() => r2.sids.length === 2, 3000, 'the orphan retired at its deadline, b gets its slot');
  assert.equal(r2.ws.readyState, WebSocket.OPEN, 'an orphan deadline does not end the run'); stop(b, r2);
}, { syncSlots: 1, syncMs: 500 }));

test('relay 8c: orphans past retiredBatches are forgotten at once: the run answers a retired sid and is only counted', () => relayHub(async (hub, dir) => {
  const r = await fakeRun(hub, dir, { tabs: [tabRec('t1')] }); const us = []; for (let i = 0; i < 3; i++) us.push(await fakeUi(hub, dir));
  await until(() => r.sids.length === 3, 3000, 'three syncs'); for (const u of us) u.ws.terminate(); await sleep(200);
  for (const sid of r.sids) r.send({ t: 'snapshot', sid, n: r.n, tabs: [], events: [] }); // which orphan was retired depends on the order the closes arrived
  await sleep(200); assert.equal(hub.stats.syncDrops, 1, 'exactly one sid was forgotten, the two kept ones still take their snapshot'); assert.equal(r.ws.readyState, WebSocket.OPEN); stop(r);
}, { retiredBatches: 2 }));

test('relay 9: freshness: a viewer never gets a frame older than the one it has', () => relayHub(async (hub, dir) => {
  const r = await fakeRun(hub, dir, { tabs: [tabRec('t1')] }); const u = await liveUi(hub, dir, r);
  r.bin(wireFrame(1, 0, 5, 50, 0, 't1')); await until(() => u.frames.length === 1, 3000, 'frame 5');
  r.bin(wireFrame(1, 0, 4, 40, 0, 't1')); r.bin(wireFrame(1, 0, 5, 51, 0, 't1')); r.bin(wireFrame(1, 0, 6, 60, 0, 't1')); await until(() => u.frames.length === 2, 3000, 'frame 6'); await sleep(100);
  assert.deepEqual(u.frames.map(f => f.seq), [50, 60]); assert.equal(hub.stats.framesDropped, 2);
  stop(u);
}));

test('relay 10: frames follow ep: a stale ep, a blocked tab and a closed tab never reach a viewer', () => relayHub(async (hub, dir) => {
  const r = await fakeRun(hub, dir, { tabs: [tabRec('t1')] }); const u = await liveUi(hub, dir, r); let fid = 0; const f = (ep, tab = 't1') => r.bin(wireFrame(1, ep, ++fid, fid, 0, tab));
  f(0); await until(() => u.frames.length === 1, 3000, 'open frame');
  f(2); f(7); await sleep(100); assert.equal(u.frames.length, 1, 'wrong ep'); assert.equal(hub.stats.privacyDrops, 2);
  r.delta({ t: 'blocked', tabId: 't1', url: 'https://login.test/', ep: 1 }); await u.wait(m => m.t === 'blocked');
  f(0); f(1); await sleep(100); assert.equal(u.frames.length, 1, 'blocked tab'); assert.equal(hub.stats.privacyDrops, 4);
  r.tab('t1', 2); await u.wait(m => m.t === 'tab' && m.tab.ep === 2); f(0); f(2); await until(() => u.frames.length === 2, 3000, 'reopened'); await sleep(100);
  assert.equal(u.frames[1].ep, 2); assert.equal(u.frames.length, 2);
  r.delta({ t: 'closed', tabId: 't1' }); await u.wait(m => m.t === 'closed'); f(2); await sleep(100); assert.equal(u.frames.length, 2, 'closed tab'); assert.equal(hub.stats.privacyDrops, 6);
  stop(u);
}));

test('relay 11: events and replies obey rule d and go only to the named live viewer', () => relayHub(async (hub, dir) => {
  const r = await fakeRun(hub, dir, { tabs: [tabRec('t1'), tabRec('t2', 1)] }); const a = await liveUi(hub, dir, r), b = await liveUi(hub, dir, r);
  r.delta({ t: 'event', tabId: 't2', ep: 1, ev: { type: 'secret' } }); r.delta({ t: 'event', tabId: 't1', ep: 2, ev: { type: 'old' } }); r.delta({ t: 'event', tabId: 't1', ep: 0, ev: { type: 'ok' } });
  await a.wait(m => m.t === 'event'); await sleep(100); assert.deepEqual(a.of('event').map(m => m.ev.type), ['ok']); assert.equal(hub.stats.privacyDrops, 2);
  a.take(r.conn, 't1'); await until(() => r.of('take').length === 1, 3000, 'take'); const va = r.of('take')[0].viewer;
  r.send({ t: 'took', viewer: va, rq: 1, tabId: 't1', ok: true, lease: 4 }); await a.wait(m => m.t === 'take-reply');
  assert.deepEqual(a.of('take-reply')[0], { t: 'take-reply', run: r.conn, rq: 1, tabId: 't1', ok: true, lease: 4 }); assert.equal(b.of('take-reply').length, 0);
  r.send({ t: 'took', viewer: 'v999', rq: 1, tabId: 't1', ok: true, lease: 4 }); r.send({ t: 'took', viewer: va, rq: 2, tabId: 't2', ok: true, lease: 4 });
  r.send({ t: 'lost', viewer: va, tabId: 't1', lease: 4, why: 'x' }); await a.wait(m => m.t === 'lost'); assert.equal(hub.stats.staleReplies, 2); assert.equal(b.of('lost').length, 0);
  stop(a, b);
}));

test('relay 12: table rules: n, ep, duplicates, tombstones, 256 tabs and the 32-bit end all close the run', () => relayHub(async (hub, dir) => {
  const bad = async (what, code, fn, o) => { const r = await fakeRun(hub, dir, o); await fn(r); assert.equal(await within(r.closed, 3000, what), code, what); };
  await bad('n gap', 4400, r => r.send({ t: 'tab', n: 2, tab: tabRec('x') }));
  await bad('n repeated', 4400, r => { r.tab('x'); r.send({ t: 'tab', n: 1, tab: tabRec('y') }); });
  await bad('ep goes down', 4400, r => { r.tab('x', 2); r.tab('x', 0); });
  await bad('ep changes without a block', 4400, r => { r.tab('x', 0); r.tab('x', 2); });
  await bad('open at an odd ep', 4400, r => r.send({ t: 'tab', n: 1, tab: { ...tabRec('x', 1), status: 'open' } }));
  await bad('blocked at an even ep', 4400, r => r.send({ t: 'blocked', n: 1, tabId: 'x', url: 'u', ep: 2 }));
  await bad('reuse of a closed id', 4400, r => { r.tab('x'); r.delta({ t: 'closed', tabId: 'x' }); r.tab('x', 2); });
  await bad('close of an unknown id', 4400, r => r.delta({ t: 'closed', tabId: 'nope' }));
  await bad('event for an unknown id', 4400, r => r.delta({ t: 'event', tabId: 'nope', ep: 0, ev: {} }));
  await bad('257th tab', 4413, r => { for (let i = 0; i < 257; i++) r.tab('t' + i); });
  await bad('base with 257 tabs', 4413, () => {}, { tabs: Array.from({ length: 257 }, (_, i) => tabRec('t' + i)) });
  await bad('duplicate ids in base', 4400, () => {}, { tabs: [tabRec('a'), tabRec('a')] });
  const ok = await fakeRun(hub, dir); seedT.seedN(ok.conn, 0xfffffffb); ok.n = 0xfffffffb; ok.tab('end1'); ok.tab('end2'); ok.tab('end3');
  await sleep(100); assert.equal(ok.ws.readyState, WebSocket.OPEN, 'n up to 2^32-2 is valid'); ok.send({ t: 'tab', n: 0xffffffff, tab: tabRec('end3') }); assert.equal(await ok.closed, 4400, '2^32-1 is not a counter value');
  const ep = await fakeRun(hub, dir); ep.send({ t: 'blocked', n: 1, tabId: 'x', url: 'u', ep: 0xfffffffd }); await sleep(100); assert.equal(ep.ws.readyState, WebSocket.OPEN, 'the reserved final odd ep is valid');
  ep.send({ t: 'tab', n: 2, tab: tabRec('x', 0xfffffffe) }); await sleep(100); assert.equal(ep.ws.readyState, WebSocket.OPEN); stop(ep, ok);
}, { _test: seedT }));
const seedT = {};

test('relay 13: tombstones past the limit end the run with 4010 (resync)', () => relayHub(async (hub, dir) => {
  const r = await fakeRun(hub, dir, { tabs: [tabRec('keep')] }); const u = await liveUi(hub, dir, r); for (let i = 0; i < 4; i++) { r.tab('t' + i); r.delta({ t: 'closed', tabId: 't' + i }); }
  assert.equal(await within(r.closed, 3000, 'close'), 4010); await u.wait(m => m.t === 'run-removed'); assert.equal(u.of('run-removed')[0].why, 'resync'); stop(u); assert.equal(hub.stats.runErrors, 0, 'not an error: a reconnect with a fresh base follows');
}, { tombstones: 3 }));

test('relay 14: blocked and closed purge frames that wait for room; the flush sends only what is still current', () => relayHub(async (hub, dir) => {
  const r = await fakeRun(hub, dir, { tabs: [tabRec('t1'), tabRec('t2')] }); const u = await liveUi(hub, dir, r); full = true;
  r.bin(wireFrame(1, 0, 1, 1, 0, 't1', 100)); r.bin(wireFrame(1, 0, 2, 2, 0, 't1', 100)); r.bin(wireFrame(1, 0, 1, 3, 0, 't2', 100));
  await until(() => hub.stats.pendingBytes > 0, 2000, 'pending'); assert.equal(hub.stats.framesSkipped, 1, 'the older frame of a tab is replaced');
  r.delta({ t: 'blocked', tabId: 't1', url: 'u', ep: 1 }); await u.wait(m => m.t === 'blocked'); assert.ok(hub.stats.pendingBytes > 0 && hub.stats.pendingBytes < 200, 'only t1 was purged');
  r.delta({ t: 'closed', tabId: 't2' }); await u.wait(m => m.t === 'closed'); assert.equal(hub.stats.pendingBytes, 0);
  full = false; await sleep(300); assert.equal(u.frames.length, 0, 'nothing of a blocked or closed tab is flushed');
  r.tab('t3'); await u.wait(m => m.t === 'tab' && m.tab.tabId === 't3'); full = true; r.bin(wireFrame(1, 0, 1, 9, 0, 't3')); await until(() => hub.stats.pendingBytes > 0, 2000, 'pending t3'); full = false;
  await until(() => u.frames.length === 1, 3000, 'flush'); assert.equal(u.frames[0].tab, 't3');
  // independent of the purge: a stale entry (ep 0) put straight into the queue of a tab that was blocked (ep 1) and then reopened (ep 2: not blocked, so only the ep check can drop it) is never flushed
  r.tab('t4'); await u.wait(m => m.t === 'tab' && m.tab.tabId === 't4'); full = true; r.delta({ t: 'blocked', tabId: 't4', url: 'u', ep: 1 }); await u.wait(m => m.t === 'blocked' && m.tabId === 't4');
  r.tab('t4', 2); await until(() => u.of('tab').filter(m => m.tab.tabId === 't4').length === 2, 3000, 't4 reopened at ep 2');
  seed14.inject('v1', r.conn, 't4', { ep: 0, fid: 77, seq: 77, jpeg: Buffer.alloc(60) }); assert.ok(hub.stats.pendingBytes > 0, 'stale entry is queued'); full = false;
  await until(() => hub.stats.pendingBytes === 0, 3000, 'the flush drops the stale entry'); await sleep(150); assert.equal(u.frames.length, 1, 'the stale frame never reached the viewer');
  full = true; seed14.inject('v1', r.conn, 't4', { ep: 2, fid: 78, seq: 78, jpeg: Buffer.alloc(60) }); full = false; await until(() => u.frames.length === 2, 3000, 'positive control: an entry at the current ep is flushed'); assert.equal(u.frames[1].tab, 't4'); assert.equal(u.frames[1].ep, 2);
  // independent blocked check: an entry at the CURRENT ep (1) of a tab that is blocked right now is dropped by the blocked check alone
  r.tab('t5'); await u.wait(m => m.t === 'tab' && m.tab.tabId === 't5'); r.delta({ t: 'blocked', tabId: 't5', url: 'u', ep: 1 }); await u.wait(m => m.t === 'blocked' && m.tabId === 't5'); const f0 = u.frames.length;
  full = true; seed14.inject('v1', r.conn, 't5', { ep: 1, fid: 79, seq: 79, jpeg: Buffer.alloc(60) }); assert.ok(hub.stats.pendingBytes > 0, 'blocked-tab entry is queued'); full = false;
  await until(() => hub.stats.pendingBytes === 0, 3000, 'the flush drops it'); await sleep(150); assert.equal(u.frames.length, f0, 'nothing of a blocked tab is flushed'); stop(u);
}, { flushMs: 50, _test: Object.assign(seed14 = {}, { buffered: () => (full ? 1 << 20 : 0) }) }));
let seed14;
let full = false;

test('relay 15: malformed run input closes the run: bad JSON, unknown type, extra or wrong-typed fields, bad frames; caps give 4413', () => relayHub(async (hub, dir) => {
  const jp = Buffer.alloc(4, 1), cases = [
    ['not json', r => r.ws.send('{nope'), 4400], ['array', r => r.send([]), 4400], ['unknown t', r => r.send({ t: 'hello' }), 4400], ['no t', r => r.send({}), 4400],
    ['event extra key', r => r.send({ t: 'event', n: 1, tabId: 'a', ep: 0, ev: {}, x: 1 }), 4400], ['tab id with a slash', r => r.send({ t: 'tab', n: 1, tab: tabRec('a/b') }), 4400],
    ['ep float', r => r.send({ t: 'tab', n: 1, tab: tabRec('a', 0.5) }), 4400], ['ep 2^32-1', r => r.send({ t: 'tab', n: 1, tab: tabRec('a', 0xffffffff) }), 4400],
    ['bye with another reason', r => r.send({ t: 'bye', reason: 'stop' }), 4400], ['took with a bad viewer', r => r.send({ t: 'took', viewer: 'x', rq: 1, tabId: 'a', ok: true }), 4400],
    ['short frame', r => r.bin(Buffer.alloc(10)), 4400], ['frame kind 3', r => r.bin(Buffer.concat([wireFrame(3, 0, 1, 0, 0, 'a'), jp])), 4400],
    ['frame fid 0', r => r.bin(wireFrame(1, 0, 0, 0, 0, 'a')), 4400], ['live frame with a sid', r => r.bin(wireFrame(1, 0, 1, 0, 5, 'a')), 4400],
    ['sync frame without a sid', r => r.bin(wireFrame(2, 0, 1, 0, 0, 'a')), 4400], ['frame ep 2^32-1', r => r.bin(wireFrame(1, 0xffffffff, 1, 0, 0, 'a')), 4400],
    ['frame without JPEG', r => r.bin(wireFrame(1, 0, 1, 0, 0, 'a', 0)), 4400], ['frame tab id with a space', r => r.bin(wireFrame(1, 0, 1, 0, 0, 'a b')), 4400],
    ['long label', r => r.send({ t: 'run', runId: 'x', label: 'x'.repeat(300), interactive: true }), 4413, { hello: false }],
    ['event over its cap', r => r.send({ t: 'event', n: 1, tabId: 'a', ep: 0, ev: { x: 'x'.repeat(17000) } }), 4413]];
  for (const [what, act, code, o] of cases) { const r = await fakeRun(hub, dir, { tabs: [tabRec('a')], ...o }); act(r); assert.equal(await within(r.closed, 3000, what), code, what); }
  const big = await fakeRun(hub, dir, { tabs: [tabRec('a')] }); big.bin(wireFrame(1, 0, 1, 0, 0, 'a', 4 * 1024 * 1024 + 1)); await sleep(200);
  assert.equal(big.ws.readyState, WebSocket.OPEN, 'a JPEG over 4 MiB is dropped, the run stays'); assert.equal(hub.stats.framesDropped, 1);
  stop(big);
}));

test('relay 16: input forwarding: the run gets exactly the canonical object, clamped, with the viewer and lease the hub knows', () => relayHub(async (hub, dir) => {
  const r = await fakeRun(hub, dir, { tabs: [tabRec('t1')] }); const u = await liveUi(hub, dir, r);
  u.take(r.conn, 't1', 0, { w: 100, h: 5000 }); await until(() => r.of('take').length === 1, 3000, 'take'); const v = r.of('take')[0].viewer;
  assert.deepEqual(r.of('take')[0], { t: 'take', viewer: v, rq: 1, tabId: 't1', ep: 0, w: 320, h: 1600 });
  const inp = (m, ep) => u.send({ t: 'input', run: r.conn, lease: 7, ...(ep !== undefined && { ep }), m });
  inp({ type: 'mouse', tabId: 't1', action: 'down', x: 0.5, y: 0.25, seq: 3, button: 'left', clicks: 2 }, 0);
  inp({ type: 'wheel', tabId: 't1', x: 0.1, y: 0.2, seq: 4, dx: 99999, dy: -5 }, 0);
  inp({ type: 'key', tabId: 't1', action: 'down', key: 'a' }); inp({ type: 'text', tabId: 't1', text: 'hi' }); inp({ type: 'reload', tabId: 't1' }); inp({ type: 'view', tabId: 't1', w: 50, h: 50 });
  u.send({ t: 'release', run: r.conn, rq: 2, tabId: 't1', lease: 7 });
  await until(() => r.of('input').length === 6 && r.of('release').length === 1, 3000, 'inputs');
  const exp = i => ({ t: 'input', viewer: v, lease: 7, i });
  assert.deepEqual(r.of('input'), [exp({ kind: 'mouse', tabId: 't1', action: 'down', x: 0.5, y: 0.25, seq: 3, button: 'left', clicks: 2, ep: 0 }), exp({ kind: 'wheel', tabId: 't1', x: 0.1, y: 0.2, seq: 4, dx: 2000, dy: -5, ep: 0 }),
    exp({ kind: 'key', tabId: 't1', action: 'down', key: 'a' }), exp({ kind: 'text', tabId: 't1', text: 'hi' }), exp({ kind: 'reload', tabId: 't1' }), exp({ kind: 'view', tabId: 't1', w: 320, h: 240 })]);
  assert.deepEqual(r.of('release')[0], { t: 'release', viewer: v, rq: 2, tabId: 't1', lease: 7 });
  const before = hub.stats.inputsDropped;
  inp({ type: 'mouse', tabId: 't1', action: 'down', x: 2, y: 0, seq: 1, button: 'left', clicks: 1 }, 0); inp({ type: 'mouse', tabId: 't1', action: 'move', x: 0, y: 0, seq: 1 }); // out of range; pointer without ep
  inp({ type: 'key', tabId: 't1', action: 'down', key: 'k'.repeat(40) }); inp({ type: 'drag', tabId: 't1' });
  await until(() => hub.stats.inputsDropped >= before + 4, 3000, 'dropped'); await sleep(100); assert.equal(r.of('input').length, 6);
  stop(u);
}));

test('relay 17: viewers are isolated: a take, a reply, a leave or a stuck viewer never touches another', () => relayHub(async (hub, dir) => {
  const r = await fakeRun(hub, dir, { tabs: [tabRec('t1')] }), r2 = await fakeRun(hub, dir, { tabs: [tabRec('t1')] }); const a = await liveUi(hub, dir, r), b = await liveUi(hub, dir, r);
  await r2.sync({ count: 2 });
  a.take(r.conn, 't1'); await until(() => r.of('take').length === 1, 3000, 'take'); const va = r.of('take')[0].viewer;
  a.ws.terminate(); await until(() => r.of('leave').length === 1, 3000, 'leave'); assert.deepEqual(r.of('leave')[0], { t: 'leave', viewer: va });
  await until(() => r2.of('leave').length === 1, 3000, 'leave on r2'); // a viewer leaves every run it was linked to
  r.send({ t: 'took', viewer: va, rq: 1, tabId: 't1', ok: true, lease: 1 }); await until(() => hub.stats.staleReplies === 1, 2000, 'stale reply');
  r.delta({ t: 'event', tabId: 't1', ep: 0, ev: { type: 'x' } }); await b.wait(m => m.t === 'event');
  b.send({ t: 'take', run: 'r999', rq: 5, tabId: 't1', ep: 0 }); b.send({ t: 'input', run: r.conn, lease: 1, m: { type: 'key', tabId: 't1', action: 'down', key: 'a' } });
  await until(() => r.of('input').length === 1, 3000, 'b input'); assert.notEqual(r.of('input')[0].viewer, va); assert.equal(b.ws.readyState, WebSocket.OPEN);
  stop(b);
}));

test('relay 18: dashboard input is bounded: binary, bad JSON, over 16 KiB and rate abuse close the socket; bad shape only drops', () => relayHub(async (hub, dir) => {
  const r = await fakeRun(hub, dir, { tabs: [tabRec('t1')], interactive: true }), ni = await fakeRun(hub, dir, { interactive: false });
  const close = async (what, code, fn) => { const u = await fakeUi(hub, dir); fn(u); assert.equal(await within(u.closed, 3000, what), code, what); };
  await close('binary', 4400, u => u.ws.send(Buffer.from([1]))); await close('not json', 4400, u => u.ws.send('{x'));
  await close('over 16 KiB', 4413, u => u.ws.send(JSON.stringify({ t: 'input', pad: 'x'.repeat(17000) })));
  await close('message rate', 4429, u => { for (let i = 0; i < 20; i++) u.send({ t: 'nope' }); });
  const u = await liveUi(hub, dir, r); await ni.sync();
  u.send({ t: 'nope' }); u.send([]); u.take(r.conn, 't1'); u.send({ t: 'take', run: r.conn, rq: 1, tabId: 't1', ep: 0 }); u.send({ t: 'take', run: r.conn, rq: 99, tabId: 't1', ep: 0, w: 400 });
  await until(() => r.of('take').length === 1, 3000, 'one take'); await sleep(150); assert.equal(r.of('take').length, 1, 'rq must grow; a lone w is refused'); assert.equal(u.ws.readyState, WebSocket.OPEN);
  u.take(ni.conn, 't1'); await sleep(150); assert.equal(u.of('take-reply').length, 0, 'a run that is not interactive gets no forward and no reply'); assert.equal(ni.of('take').length, 0);
  stop(u, ni);
}, { uiMsgRate: 10 }));

let clk18 = 0;
test('relay 18b: the byte bucket ends a viewer that sends too many bytes; the clock refills it', () => relayHub(async (hub, dir) => {
  const pad = { t: 'nope', pad: 'x'.repeat(120) }; // about 140 bytes
  const a = await fakeUi(hub, dir); a.send(pad); a.send(pad); await sleep(150); assert.equal(a.ws.readyState, WebSocket.OPEN, 'under the byte cap');
  a.send(pad); assert.equal(await within(a.closed, 3000, 'byte bucket'), 4429);
  const b = await fakeUi(hub, dir); b.send(pad); b.send(pad); await sleep(100); clk18 += 1000; b.send(pad); b.send(pad); await sleep(150);
  assert.equal(b.ws.readyState, WebSocket.OPEN, 'a second of clock refilled the bucket'); stop(b);
}, { uiByteRate: 400, uiMsgRate: 100, _test: { now: () => clk18 } }));

test('relay 19: a revoked viewer leaves the runs before its close goes out (replacement 4409, eviction 4401, protocol error)', () => relayHub(async (hub, dir) => {
  const r = await fakeRun(hub, dir, { tabs: [tabRec('t1')] }); const a = await liveUi(hub, dir, r); const seen = [];
  tr = s => seen.push(s);
  const a2 = await fakeUi(hub, dir, { session: a.session }); assert.equal(await within(a.closed, 3000, 'replaced'), 4409);
  await until(() => r.of('leave').length === 1, 3000, 'leave');
  const at = re => seen.findIndex(x => re.test(x)); assert.ok(at(/^send r1 \{"t":"leave","viewer":"v1"\}/) >= 0 && at(/^close v1 4409/) > at(/^send r1 \{"t":"leave","viewer":"v1"\}/), 'hub-side: leave sent before the close call: ' + seen.join());
  a2.send({ t: 'nope' }); a2.ws.send('{x'); await a2.closed; await until(() => r.of('leave').length === 2, 3000, 'leave 2'); stop(a2);
}, { _test: { trace: s => tr?.(s) } }));
let tr;

test('relay 19b: evicting an attached viewer with a ninth session: its leave reaches the run before the 4401 close call', () => relayHub(async (hub, dir) => {
  const r = await fakeRun(hub, dir, { tabs: [tabRec('t1')] }); const a = await liveUi(hub, dir, r); const others = []; for (let i = 0; i < 7; i++) others.push(await fakeUi(hub, dir)); // 8 sessions
  const seen = []; tr = s => seen.push(s); const ninth = await fakeUi(hub, dir);
  assert.equal(await within(a.closed, 3000, 'evicted'), 4401); await until(() => r.of('leave').some(m => m.viewer === 'v1'), 3000, 'leave');
  const leave = seen.findIndex(x => /^send r\d+ \{"t":"leave","viewer":"v1"\}/.test(x)), close = seen.findIndex(x => /^close v1 4401/.test(x));
  assert.ok(leave >= 0 && close > leave, 'leave sent before the 4401 close call: ' + seen.join()); tr = null; stop(r, ninth, ...others);
}, { _test: { trace: s => tr?.(s) } }));

test('relay 20: one terminal op: however a peer ends, its relay state goes once', () => relayHub(async (hub, dir) => {
  const r = await fakeRun(hub, dir, { tabs: [tabRec('t1')] }); const u = await liveUi(hub, dir, r), w = await liveUi(hub, dir, r);
  u.ws.send('{x'); u.ws.terminate(); await u.closed; await sleep(300); assert.equal(r.of('leave').length, 1);
  r.ws.send('{x'); r.ws.terminate(); await r.closed; await w.wait(m => m.t === 'run-removed'); await sleep(200);
  assert.equal(w.of('run-removed').length, 1); assert.equal(hub.stats.pendingBytes, 0); stop(w);
}));

let tr20, full20 = false;
test('relay 20b: terminal op: a server-side ws error with pending bytes ends the relay state once and frees every byte', () => relayHub(async (hub, dir) => {
  const r = await fakeRun(hub, dir, { tabs: [tabRec('t1')] }); const u = await liveUi(hub, dir, r); full20 = true;
  r.bin(wireFrame(1, 0, 1, 1, 0, 't1', 100)); await until(() => hub.stats.pendingBytes > 0, 2000, 'pending bytes charged'); const pend = hub.stats.pendingBytes; assert.ok(pend > 0);
  u.ws._socket.write(Buffer.from([0x81, 0x00])); // unmasked frame: the server side ws raises an error
  await until(() => tr20.some(x => /^error v1/.test(x)), 3000, 'server-side error observed'); await until(() => r.of('leave').length === 1, 3000, 'leave');
  assert.equal(hub.stats.pendingBytes, 0, 'pending bytes charged before the teardown (' + pend + ') are freed'); await u.closed; await sleep(200);
  assert.equal(r.of('leave').length, 1, 'once'); assert.equal(tr20.filter(x => /^close v1/.test(x)).length, 1); full20 = false; stop(r);
}, { flushMs: 50, _test: { trace: x => tr20?.push(x), buffered: (ws, id) => (full20 && /^v/.test(id) ? 1 << 20 : 0) } }));
tr20 = [];

test('relay 21: stop: every run ends with "stop" (viewers hear it), the run gets bye stop, the viewer closes 4000', () => relayHub(async (hub, dir) => {
  const r = await fakeRun(hub, dir, { tabs: [tabRec('t1')] }); const u = await liveUi(hub, dir, r);
  const closing = hub.close('stop'); await u.closed; await r.closed; await closing;
  assert.equal(u.code, 4000); const i = u.msgs.findIndex(m => m.t === 'run-removed'); assert.ok(i >= 0, 'run-removed before the 4000'); assert.equal(u.msgs[i].why, 'stop');
  assert.deepEqual(r.of('bye'), [{ t: 'bye', reason: 'stop' }]); assert.equal(hub.stats.pendingBytes, 0);
}));

test('relay 22: heartbeat: a viewer that never answers a ping is ended and its runs hear leave', () => relayHub(async (hub, dir) => {
  const r = await fakeRun(hub, dir, { tabs: [tabRec('t1')] }); const u = await liveUi(hub, dir, r, { autoPong: false });
  await until(() => r.of('leave').length === 1, 4000, 'leave after the heartbeat'); assert.equal(r.ws.readyState, WebSocket.OPEN); stop(u);
}, { pingMs: 400 }));

test('relay 23: coalescing keeps one frame per tab; text is never skipped, a viewer that cannot take it is ended', () => relayHub(async (hub, dir) => {
  const r = await fakeRun(hub, dir, { tabs: [tabRec('t1')] }); const u = await liveUi(hub, dir, r); full = true;
  for (let i = 1; i <= 20; i++) r.bin(wireFrame(1, 0, i, i, 0, 't1', 50));
  await until(() => hub.stats.framesSkipped === 19, 3000, 'skipped'); full = false; await until(() => u.frames.length === 1, 3000, 'latest only'); assert.equal(u.frames[0].seq, 20);
  await sleep(150); assert.equal(u.frames.length, 1);
  jam = true; r.delta({ t: 'event', tabId: 't1', ep: 0, ev: { type: 'x' } }); assert.equal(await within(u.closed, 3000, 'ui over textMax'), 4408); assert.equal(hub.stats.uiDropped, 1); jam = false; stop(r);
}, { flushMs: 50, textMax: 4096, snapMax: 1000, cleanupBytes: 1000, _test: { buffered: () => (full ? 1 << 20 : jam ? 5000 : 0) } }));
let jam = false;

test('relay 23b: a real reader that stops reading never stalls a healthy viewer; frames skip, nothing is ended', { timeout: 60000 }, () => relayHub(async (hub, dir) => {
  const r = await fakeRun(hub, dir, { tabs: [tabRec('t1')] }); const slow = await liveUi(hub, dir, r), ok = await liveUi(hub, dir, r); slow.ws._socket.pause();
  for (let i = 1; i <= 60; i++) { r.bin(wireFrame(1, 0, i, i, 0, 't1', 200 * 1024)); await sleep(20); }
  await until(() => ok.frames.at(-1)?.seq === 60, 8000, 'the healthy viewer got the last frame'); assert.equal(ok.ws.readyState, WebSocket.OPEN);
  assert.ok(hub.stats.framesSkipped > 0, 'frames were skipped for the stalled reader'); assert.equal(slow.ws.readyState, WebSocket.OPEN, 'a frame backlog never ends a viewer');
  r.bin(wireFrame(1, 0, 61, 61, 0, 't1', 100)); await until(() => ok.frames.at(-1)?.seq === 61, 3000, 'healthy still receives'); assert.equal(hub.stats.runErrors, 0); assert.equal(hub.stats.uiDropped, 0);
  slow.ws._socket.resume(); await until(() => slow.frames.at(-1)?.seq === 61, 8000, 'the reader that resumed catches up on the latest frame'); stop(slow, ok, r);
}));

test('relay 24: memory caps: runBytes and hubBytes bound what waits for room', () => relayHub(async (hub, dir) => {
  const r = await fakeRun(hub, dir, { tabs: [tabRec('a'), tabRec('b'), tabRec('c')] }), r2 = await fakeRun(hub, dir, { tabs: [tabRec('a')] }); const u = await liveUi(hub, dir, r); await r2.sync(); full = true;
  for (const t of ['a', 'b', 'c']) r.bin(wireFrame(1, 0, 1, 0, 0, t, 400));
  await until(() => hub.stats.framesBudget === 1, 3000, 'run budget'); assert.ok(hub.stats.pendingBytes <= 1000);
  r2.bin(wireFrame(1, 0, 1, 0, 0, 'a', 400)); await until(() => hub.stats.framesBudget === 2, 3000, 'hub budget'); assert.ok(hub.stats.pendingBytes <= 1200);
  u.ws.terminate(); await u.closed; await until(() => hub.stats.pendingBytes === 0, 2000, 'pending freed with its viewer'); full = false; stop(r, r2);
}, { runBytes: 1000, hubBytes: 1200, frameHigh: 500, _test: { buffered: () => (full ? 150 : 0) } }));

test('relay 25: blocked and closed must drain within blockDrainMs, or the viewer is cut; a drained send arms nothing', () => relayHub(async (hub, dir) => {
  const r = await fakeRun(hub, dir, { tabs: [tabRec('t1'), tabRec('t2')] }); const ok = await liveUi(hub, dir, r); hold = false;
  r.delta({ t: 'blocked', tabId: 't1', url: 'u', ep: 1 }); await ok.wait(m => m.t === 'blocked'); await sleep(400); assert.equal(hub.stats.drainKills, 0); assert.equal(ok.ws.readyState, WebSocket.OPEN);
  hold = true; r.delta({ t: 'closed', tabId: 't2' }); assert.equal(await within(ok.closed, 3000, 'drain kill'), 4408); assert.equal(hub.stats.drainKills, 1); hold = false; stop(r);
}, { blockDrainMs: 200, _test: { holdSend: (ws, msg) => hold && /"closed"/.test(msg) } }));
let hold = false;

test('relay 26: large frames and snapshots: a big JPEG goes out on an empty socket only; a 3 MiB snapshot is delivered', () => relayHub(async (hub, dir) => {
  const r = await fakeRun(hub, dir, { tabs: [tabRec('t1')] }); const u = await fakeUi(hub, dir); const big = { tabId: 't1', ep: 0, ev: { pad: 'x'.repeat(15000) } };
  await r.sync({ tabs: [tabRec('t1')], events: Array.from({ length: 200 }, () => big) }); await u.wait(m => m.t === 'snapshot'); assert.equal(u.of('snapshot')[0].events.length, 200);
  r.bin(wireFrame(1, 0, 1, 0, 0, 't1', 1 << 20)); await until(() => u.frames.length === 1, 4000, 'big frame'); assert.equal(u.frames[0].n, 1 << 20);
  const sk = hub.stats.framesSkipped; bufNow = 10; r.bin(wireFrame(1, 0, 2, 0, 0, 't1', 1 << 20)); await until(() => hub.stats.framesSkipped === sk + 1, 3000, 'skipped on arrival'); await sleep(200); assert.equal(u.frames.length, 1, 'a big frame is not sent on a busy socket'); bufNow = 0;
  await sleep(300); assert.equal(u.frames.length, 1, 'the skipped frame is never queued: it never arrives'); assert.equal(hub.stats.pendingBytes, 0);
  r.bin(wireFrame(1, 0, 3, 3, 0, 't1', 1 << 20)); await until(() => u.frames.length === 2, 3000, 'a new frame after the drain arrives'); assert.equal(u.frames[1].seq, 3); stop(u);
}, { flushMs: 50, _test: { buffered: () => bufNow } }));
let bufNow = 0;

test('relay 27: a stalled run hop: past userMax input is refused (busy), past textMax the run is ended 4408', () => relayHub(async (hub, dir) => {
  const r = await fakeRun(hub, dir, { tabs: [tabRec('t1')] }); const u = await liveUi(hub, dir, r); runBuf = 2000;
  u.take(r.conn, 't1'); await u.wait(m => m.t === 'take-reply'); assert.deepEqual(u.of('take-reply')[0].why, 'busy');
  u.send({ t: 'input', run: r.conn, lease: 1, m: { type: 'key', tabId: 't1', action: 'down', key: 'a' } }); await until(() => hub.stats.inputsThrottled === 1, 2000, 'throttled'); assert.equal(r.of('input').length, 0);
  runBuf = 20000; const u2 = await fakeUi(hub, dir); assert.equal(await within(r.closed, 3000, 'text room'), 4408); assert.ok(hub.stats.runErrors >= 1); runBuf = 0; stop(u, u2);
}, { userMax: 1000, textMax: 10000, snapMax: 1000, cleanupBytes: 1000, _test: { buffered: (ws, id) => (/^r/.test(id) ? runBuf : 0) } }));
let runBuf = 0;

test('relay 28: workload report: 3 runs x 4 tabs x 10 fps x 50 KiB for 5 s to 2 dashboards (exact final frames, 50% floor; latency and CPU are printed)', { timeout: 60000 }, () => relayHub(async (hub, dir) => {
  const runs = []; for (let i = 0; i < 3; i++) runs.push(await fakeRun(hub, dir, { tabs: ['a', 'b', 'c', 'd'].map(t => tabRec(t)) }));
  const us = [await fakeUi(hub, dir), await fakeUi(hub, dir)]; for (const r of runs) await r.sync({ count: 2 }); for (const u of us) await until(() => u.of('snapshot').length === 3, 5000, 'snapshots');
  const t0 = Date.now(), cpu0 = process.cpuUsage(); let fid = 0; const sentAt = new Map(); const timer = setInterval(() => { fid++; sentAt.set(fid, performance.now()); for (const r of runs) for (const t of ['a', 'b', 'c', 'd']) r.bin(wireFrame(1, 0, fid, fid, 0, t, 50 * 1024)); }, 100);
  await sleep(5000); clearInterval(timer); await sleep(400); const cpu = process.cpuUsage(cpu0);
  const s = hub.stats; console.log(`# relay workload ${((Date.now() - t0) / 1000).toFixed(1)} s: in ${s.framesIn}, out ${s.framesOut}, skipped ${s.framesSkipped}, dropped ${s.framesDropped}, budget ${s.framesBudget}, rss ${(process.memoryUsage().rss / 1e6) | 0} MB`);
  console.log(`# relay workload cpu (this process: hub, fake runs and fake dashboards): user ${(cpu.user / 1000) | 0} ms, system ${(cpu.system / 1000) | 0} ms`);
  assert.equal(s.framesIn, fid * 12, 'every frame reached the hub'); assert.equal(s.runErrors, 0); assert.equal(s.uiDropped, 0);
  for (const [i, u] of us.entries()) { // per viewer: the exact last frame of every tab of every run arrived, and a delivery floor of half of what was sent
    const last = new Map(); for (const f of u.frames) last.set(f.run + '/' + f.tab, f.seq);
    for (const r of runs) for (const t of ['a', 'b', 'c', 'd']) assert.equal(last.get(r.conn + '/' + t), fid, `viewer ${i} run ${r.conn} tab ${t}: last seq ${last.get(r.conn + '/' + t)} of ${fid}`);
    assert.ok(u.frames.length >= (fid * 12) / 2, `viewer ${i} delivery floor: ${u.frames.length} of ${fid * 12}`);
    const lat = u.frames.map(f => f.at - sentAt.get(f.seq)).sort((x, y) => x - y), q = p => lat[Math.min(lat.length - 1, Math.floor(lat.length * p))].toFixed(0);
    console.log(`# relay workload viewer ${i}: ${u.frames.length} frames of ${fid * 12} sent, latency p50 ${q(0.5)} ms, p95 ${q(0.95)} ms`);
  }
  for (const r of runs) assert.equal(r.ws.readyState, WebSocket.OPEN); for (const u of us) assert.equal(u.ws.readyState, WebSocket.OPEN); stop(...runs, ...us);
}, { syncSlots: 8 }));

// ---- B2b fixes (review of fa7d2b9) ------------------------------------------------------------------------------------
test('relay fix 1a: a dashboard message type that is not an own key of the table is dropped and counted; the hub stays up', () => relayHub(async (hub, dir) => {
  const r = await fakeRun(hub, dir, { tabs: [tabRec('t1')] }); const u = await liveUi(hub, dir, r); const types = ['__proto__', 'toString', 'constructor', 'hasOwnProperty', 5, ['take'], { x: 1 }, null, true];
  const n = hub.stats.inputsDropped; for (const t of types) u.send({ t, run: r.conn, rq: 1, tabId: 't1', ep: 0 });
  await until(() => hub.stats.inputsDropped >= n + types.length, 3000, 'every odd type counted'); await sleep(100);
  assert.equal(hub.stats.inputsDropped, n + types.length); assert.equal(u.ws.readyState, WebSocket.OPEN); assert.equal(r.of('take').length, 0);
  const u2 = await fakeUi(hub, dir); assert.ok(u2.of('runs')[0], 'the hub still takes a new dashboard'); stop(u, u2);
}));

test('relay fix 1b: a run message type that is not a string key of the table closes that run with 4400 and no other', () => relayHub(async (hub, dir) => {
  const other = await fakeRun(hub, dir, { tabs: [tabRec('t1')] });
  const cases = [['array of a type', { t: ['tab'], n: 1, tab: tabRec('x') }], ['array of bye', { t: ['bye'], reason: 'end' }], ['array of run', { t: ['run'], runId: 'x', label: 'l', interactive: true }], ['object', { t: {} }], ['number', { t: 5 }],
    ['null', { t: null }], ['__proto__', { t: '__proto__' }], ['toString', { t: 'toString' }], ['constructor', { t: 'constructor' }]];
  for (const [what, m] of cases) { const r = await fakeRun(hub, dir); r.send(m); assert.equal(await within(r.closed, 3000, what), 4400, what); }
  await sleep(100); assert.equal(other.ws.readyState, WebSocket.OPEN); stop(other);
}));

let jam2 = { v1: false, run: false };
test('relay fix 2: a send that tears down the viewer and then the run stops the fan-out: nothing follows run-removed, no slot is left', () => relayHub(async (hub, dir) => {
  const r = await fakeRun(hub, dir, { tabs: [tabRec('t1')] }); const a = await liveUi(hub, dir, r), b = await liveUi(hub, dir, r);
  jam2 = { v1: true, run: true }; r.delta({ t: 'event', tabId: 't1', ep: 0, ev: { type: 'x' } });
  assert.equal(await within(a.closed, 3000, 'viewer 1'), 4408); assert.equal(await within(r.closed, 3000, 'run'), 4408); await b.wait(m => m.t === 'run-removed'); await sleep(200);
  const i = b.msgs.findIndex(m => m.t === 'run-removed'); assert.deepEqual(b.msgs.slice(i + 1).filter(m => m.t === 'event'), [], 'no event after run-removed');
  assert.deepEqual(seed2.slots(), { active: 0, slots: 0, queue: 0, k2: 0 }); jam2 = { v1: false, run: false }; stop(b);
}, { textMax: 4096, snapMax: 1000, cleanupBytes: 1000, _test: Object.assign(seed2 = {}, { buffered: (ws, id) => ((id === 'v1' && jam2.v1) || (/^r/.test(id) && jam2.run) ? 5000 : 0) }) }));
var seed2;

let jam1 = { run: false, v2: false }, seed1b;
const binFanout = pend => relayHub(async (hub, dir) => { jam1 = { run: false, v2: false }; // a synchronous binary send failure on viewer 1 ends it, then the run: viewer 2 must get nothing after run-removed
  const r = await fakeRun(hub, dir, { tabs: [tabRec('t1')] }); const a = await liveUi(hub, dir, r), b = await liveUi(hub, dir, r);
  jam1 = { run: true, v2: pend }; r.bin(wireFrame(1, 0, 1, 1, 0, 't1', 100));
  assert.equal(await within(a.closed, 3000, 'viewer 1'), 1011); assert.equal(await within(r.closed, 3000, 'run'), 4408); await b.wait(m => m.t === 'run-removed'); await sleep(250);
  assert.equal(b.frames.length, 0, 'no frame after run-removed'); assert.equal(hub.stats.pendingBytes, 0, 'no pending charge left on the detached link of viewer 2'); assert.deepEqual(seed1b.slots(), { active: 0, slots: 0, queue: 0, k2: 0 });
  jam1 = { run: false, v2: false }; stop(b);
}, { textMax: 4096, snapMax: 1000, cleanupBytes: 1000, frameHigh: 3000, _test: Object.assign(seed1b = {}, {
  buffered: (ws, id) => ((/^r/.test(id) && jam1.run) ? 5000 : id === 'v2' && jam1.v2 ? 4000 : 0), failSend: (ws, d, id) => id === 'v1' && jam1.run && Buffer.isBuffer(d) && 'throw' }) });
test('relay fix 2b: a binary send failure that ends the run stops the fan-out: the next viewer gets no frame after run-removed (immediate send)', () => binFanout(false));
test('relay fix 2c: the same, for the buffered path: nothing is charged as pending to a detached link', () => binFanout(true));

let heldB = 0;
test('relay fix 3: a replaced viewer\'s pending cleanup writes stay charged: churn on a stalled run never starves another viewer', () => relayHub(async (hub, dir) => {
  const r = await fakeRun(hub, dir, { tabs: [tabRec('t1')] }); const a = await liveUi(hub, dir, r), b = await liveUi(hub, dir, r); const rel = (u, k) => u.send({ t: 'release', run: r.conn, rq: k, tabId: 't1', lease: 1 });
  for (const k of [1, 2, 3]) rel(a, k); await until(() => r.of('release').length === 3, 3000, 'three held releases'); let cur = a;
  for (let i = 0; i < 4; i++) { assert.equal(r.ws.readyState, WebSocket.OPEN, 'churn closed the run: ' + r.code); const next = await liveUi(hub, dir, r, { session: a.session }); await within(cur.closed, 3000, 'replaced'); for (const k of [1, 2, 3]) rel(next, k); cur = next; await sleep(100); }
  assert.equal(r.ws.readyState, WebSocket.OPEN, 'churn did not close the run'); rel(b, 1); await until(() => r.of('release').some(x => x.viewer === 'v2'), 3000, 'the second viewer\'s release reaches the run');
  assert.equal(r.ws.readyState, WebSocket.OPEN); assert.ok(heldB < 400, 'pending cleanup on the run stays bounded: ' + heldB); stop(cur, b, r);
}, { textMax: 500, snapMax: 100, cleanupBytes: 200, cleanupMsgs: 3, _test: Object.assign({}, { holdSend: (ws, d, id) => /^r/.test(id) && /"release"/.test(d) && ((heldB += d.length), true), buffered: (ws, id) => (/^r/.test(id) ? heldB : 0) }) }));

let heldD = 0, seed3b = {};
test('relay fix 3b: the departed sessions of a run share ONE cleanup cap, evicted fresh sessions included; it returns to 0 when their writes settle; a live viewer is still served', () => relayHub(async (hub, dir) => {
  const r = await fakeRun(hub, dir, { tabs: [tabRec('t1')] }); const rel = (u, k) => u.send({ t: 'release', run: r.conn, rq: k, tabId: 't1', lease: 1 });
  const a = await liveUi(hub, dir, r), b = await liveUi(hub, dir, r), l = await liveUi(hub, dir, r); const fill = []; for (let i = 0; i < 5; i++) fill.push(await fakeUi(hub, dir)); // 8 sessions
  for (const k of [1, 2]) { rel(a, k); rel(b, k); } await until(() => r.of('release').length === 4, 3000, 'four held releases');
  const n1 = await fakeUi(hub, dir); assert.equal(await within(a.closed, 3000, 'evicted a'), 4401); assert.equal(seed3b.detCharged(r.conn), 2);
  const n2 = await fakeUi(hub, dir); assert.equal(await within(b.closed, 3000, 'evicted b'), 4401); assert.ok(seed3b.detCharged(r.conn) <= 3, 'the departed share is capped at one viewer\'s cleanup cap: ' + seed3b.detCharged(r.conn));
  assert.equal(r.ws.readyState, WebSocket.OPEN, 'the run stays open'); rel(l, 1); await until(() => r.of('release').some(x => x.viewer === 'v3'), 3000, 'a live viewer\'s release reaches the run'); assert.equal(r.ws.readyState, WebSocket.OPEN);
  seed3b.held.splice(0).forEach(f => f()); await until(() => seed3b.detCharged(r.conn) === 0, 3000, 'the charge returns to 0'); stop(l, n1, n2, r, ...fill);
}, { textMax: 5000, snapMax: 1000, cleanupBytes: 1000, cleanupMsgs: 3, _test: Object.assign(seed3b, { holdSend: (ws, d, id) => /^r/.test(id) && /"release"/.test(d) && ((heldD += d.length), true), buffered: (ws, id) => (/^r/.test(id) ? heldD : 0) }) }));

let vbuf = 0, seed4;
// A snapshot message of exactly `size` bytes as the run sends it (one pad event); the sid has one digit.
const exactSnap = (size, n) => { const mk = pad => [{ tabId: 't1', ep: 0, ev: { pad: 'x'.repeat(pad) } }]; const base = JSON.stringify({ t: 'snapshot', sid: 1, n, tabs: [], events: mk(0) }).length; assert.equal(JSON.stringify({ t: 'snapshot', sid: 1, n, tabs: [], events: mk(size - base) }).length, size); return mk(size - base); };
test('relay fix 4: one snapshot at a time per dashboard: the next sync waits for the write of the last and for room for a maximum STAMPED snapshot', () => relayHub(async (hub, dir) => {
  const r1 = await fakeRun(hub, dir, { tabs: [tabRec('t1')] }), r2 = await fakeRun(hub, dir, { tabs: [tabRec('t1')] }), r3 = await fakeRun(hub, dir, { tabs: [tabRec('t1')] });
  const u = await fakeUi(hub, dir); const ev = n => [{ tabId: 't1', ep: 0, ev: { pad: 'x'.repeat(n) } }];
  await r1.sync({ events: ev(1500) }); await until(() => u.of('snapshot').length === 1, 3000, 'first snapshot'); await sleep(300);
  assert.equal(r2.sids.length, 0, 'the next sync waits for the write of the last snapshot'); assert.equal(u.ws.readyState, WebSocket.OPEN);
  seed4.held.splice(0).forEach(f => f()); await until(() => r2.sids.length === 1, 3000, 'the write finished: the next sync starts');
  await r2.sync({ events: ev(1500) }); await until(() => u.of('snapshot').length === 2, 3000, 'second snapshot'); vbuf = 1200; seed4.hold = false; seed4.held.splice(0).forEach(f => f()); await sleep(300); // between the old threshold (half the text room: 1500) and the new one (textMax - maximum stamped snapshot: 989)
  assert.equal(r3.sids.length, 0, 'no room for a maximum stamped snapshot'); assert.equal(u.ws.readyState, WebSocket.OPEN, 'waiting never closes the viewer');
  vbuf = 0; await until(() => r3.sids.length === 1, 3000, 'room again'); await r3.sync({ events: exactSnap(2000, r3.n) }); await until(() => u.of('snapshot').length === 3, 3000, 'the exact-cap snapshot is delivered');
  assert.equal(u.ws.readyState, WebSocket.OPEN); stop(u, r1, r2, r3);
}, { textMax: 3000, snapMax: 2000, cleanupBytes: 500, _test: Object.assign(seed4 = { hold: true }, { holdSend: (ws, d, id) => seed4.hold && /^v/.test(id) && /"snapshot"/.test(d), buffered: (ws, id) => (/^v/.test(id) ? vbuf : 0) }) }));

test('relay fix 4b: limits where the maximum stamped snapshot plus one viewer\'s cleanup reserve do not fit in textMax are a TypeError before the lock', async () => {
  const dir = hubDir();
  try {
    for (const o of [{ textMax: 3000, snapMax: 2000 }, { textMax: 3000, snapMax: 2000, cleanupBytes: 990 }, { textMax: 4096 }]) await assert.rejects(startHub({ dir, port: 0, ...o }).then(h => h.close()), e => e instanceof TypeError && !(e instanceof HubBusyError), JSON.stringify(o));
    const h = await startHub({ dir, port: 0, textMax: 3000, snapMax: 2000, cleanupBytes: 989 }); await h.close(); // fits exactly: 2000 + 11 + 989
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

let fail5 = null;
test('relay fix 5a: a failed write of a blocked marker ends the viewer; the drain timer never counts it as delivered', () => relayHub(async (hub, dir) => {
  const r = await fakeRun(hub, dir, { tabs: [tabRec('t1')] }); const u = await liveUi(hub, dir, r); fail5 = 'cb';
  r.delta({ t: 'blocked', tabId: 't1', url: 'u', ep: 1 }); assert.ok(await within(u.closed, 2000, 'viewer ended at once')); assert.equal(hub.stats.drainKills, 0, 'not the drain timer'); fail5 = null;
  await until(() => r.of('leave').length === 1, 3000, 'leave'); stop(r);
}, { blockDrainMs: 5000, _test: { failSend: (ws, d, id) => fail5 && /^v/.test(id) && /"blocked"/.test(d) && fail5 } }));

test('relay fix 5b: a synchronous throw from send ends that peer and its relay state', () => relayHub(async (hub, dir) => {
  const r = await fakeRun(hub, dir, { tabs: [tabRec('t1')] }); const u = await liveUi(hub, dir, r), w = await liveUi(hub, dir, r); fail5 = 'throw';
  r.delta({ t: 'event', tabId: 't1', ep: 0, ev: { type: 'boom' } }); assert.ok(await within(u.closed, 2000, 'viewer ended')); await until(() => r.of('leave').length >= 1, 3000, 'leave'); fail5 = null;
  await w.wait(m => m.t === 'event'); stop(w, r);
}, { _test: { failSend: (ws, d, id) => fail5 && /^v1$/.test(id) && /"boom"/.test(d) && fail5 } }));

let tr5c;
test('relay fix 5c: a ws error ends the relay state at once, before close, and keeps the protocol close code', () => relayHub(async (hub, dir) => {
  const r = await fakeRun(hub, dir, { tabs: [tabRec('t1')] }); const u = await liveUi(hub, dir, r); u.ws._socket.pause(); u.ws._socket.write(Buffer.from([0x81, 0x00])); // an unmasked frame: a protocol error
  await within(until(() => r.of('leave').length === 1, 3000, 'leave'), 3500, 'relay state ended before the close handshake'); assert.ok(tr5c.some(s => /^error v/.test(s)));
  u.ws._socket.resume(); assert.equal(await within(u.closed, 3000, 'close'), 1002, 'ws kept its own code'); stop(r);
}, { closeGraceMs: 30000, _test: { trace: s => tr5c?.push(s) } }));
tr5c = [];

let tr6, stall6 = null, fail6 = false;
test('relay fix 6: stop: no sync starts, every run gets bye stop and its close call before any dashboard close, a failed dashboard write sends nothing to the runs, and no run is removed with "error"', () => relayHub(async (hub, dir) => {
  const u = await fakeUi(hub, dir); const r1 = await fakeRun(hub, dir, { tabs: [tabRec('t1')] }), r2 = await fakeRun(hub, dir, { tabs: [tabRec('t1')] });
  await until(() => r1.sids.length === 1, 3000, 'first sync'); assert.equal(r2.sids.length, 0, 'queued'); await until(() => u.of('run-added').length === 2, 3000, 'both runs announced');
  const w = await fakeUi(hub, dir); await w.wait(m => m.t === 'runs'); stall6 = r2.conn; tr6 = []; fail6 = true; // the first dashboard's write of run-removed fails during the stop
  await hub.close('stop'); stall6 = null; fail6 = false;
  const at = re => tr6.findIndex(s => re.test(s)), byes = tr6.map((s, i) => /^bye r/.test(s) ? i : -1).filter(i => i >= 0), shutRuns = tr6.map((s, i) => /^shut r/.test(s) ? i : -1).filter(i => i >= 0);
  assert.equal(byes.length, 2, tr6.join()); assert.equal(shutRuns.length, 2, tr6.join()); const lastRun = Math.max(...byes, ...shutRuns);
  assert.ok(at(/^shut v/) > lastRun, 'byes and run closes first: ' + tr6.join()); assert.ok(tr6.every((s, i) => !/^close v/.test(s) || i > lastRun), 'no dashboard close call before the runs: ' + tr6.join());
  assert.ok(!tr6.some(s => /^send r\d+ \{"t":"(leave|viewers|input|take|release|sync)"/.test(s)), 'nothing but bye goes to a run during the stop: ' + tr6.join());
  for (const r of [r1, r2]) { await within(r.closed, 3000, 'run closed'); assert.equal(r.of('bye')[0]?.reason, 'stop', 'bye stop'); assert.deepEqual(r.of('leave'), []); }
  assert.deepEqual(w.of('run-removed').map(m => m.why), ['stop', 'stop'], tr6.join()); assert.deepEqual(r2.of('sync'), [], 'no sync was started during the stop');
}, { textMax: 10000, snapMax: 1000, cleanupBytes: 1000, _test: { trace: s => tr6?.push(s), buffered: (ws, id) => (id === stall6 ? 20000 : 0), failSend: (ws, d, id) => fail6 && id === 'v1' && /"run-removed"/.test(d) && 'throw' } }));

let seed7;
test('relay fix 7: kind-2 frames of unknown tabs, orphans or stale ep never grow the per-batch set', () => relayHub(async (hub, dir) => {
  const r = await fakeRun(hub, dir, { tabs: [tabRec('t1')] }); const u = await fakeUi(hub, dir); await until(() => r.sids.length === 1, 3000, 'sync'); const sid = r.sids[0];
  r.send({ t: 'snapshot', sid, n: r.n, tabs: [tabRec('t1')], events: [] }); await u.wait(m => m.t === 'snapshot');
  for (let i = 0; i < 300; i++) r.bin(wireFrame(2, 0, 1, 0, sid, 'x' + i)); r.bin(wireFrame(2, 2, 1, 0, sid, 't1')); await until(() => hub.stats.framesIn >= 301, 5000, 'frames in'); await sleep(100);
  assert.equal(seed7.slots().k2, 0, 'nothing was recorded for unknown tabs or a stale ep'); r.bin(wireFrame(2, 0, 1, 0, sid, 't1')); await until(() => u.frames.length === 1, 3000, 'the real frame'); assert.equal(seed7.slots().k2, 1);
  stop(u, r);
}, { _test: (seed7 = {}) }));

let seed7b;
test('relay fix 7b: an otherwise valid frame for an orphaned slot is dropped and records no id', () => relayHub(async (hub, dir) => {
  const r = await fakeRun(hub, dir, { tabs: [tabRec('t1')] }); const u = await fakeUi(hub, dir); await until(() => r.sids.length === 1, 3000, 'sync'); const sid = r.sids[0];
  r.send({ t: 'snapshot', sid, n: r.n, tabs: [tabRec('t1')], events: [] }); await u.wait(m => m.t === 'snapshot'); u.ws.terminate(); await until(() => r.of('leave').length === 1, 3000, 'viewer left: the slot is an orphan');
  r.bin(wireFrame(2, 0, 1, 0, sid, 't1')); await until(() => hub.stats.framesIn >= 1, 3000, 'frame in'); await sleep(100);
  assert.equal(seed7b.slots().slots, 1, 'the orphan slot still waits for its sync-end'); assert.equal(seed7b.slots().k2, 0, 'no id was recorded for an orphan'); stop(r);
}, { _test: (seed7b = {}) }));

let seed7c;
test('relay fix 7c: a batch records at most 256 tab ids: replacing a published tab during the batch does not get the 257th in', () => relayHub(async (hub, dir) => {
  const ids = Array.from({ length: 256 }, (_, i) => 'c' + i); const r = await fakeRun(hub, dir, { tabs: ids.map(t => tabRec(t)) }); const u = await fakeUi(hub, dir); await until(() => r.sids.length === 1, 3000, 'sync'); const sid = r.sids[0];
  r.send({ t: 'snapshot', sid, n: r.n, tabs: [], events: [] }); await u.wait(m => m.t === 'snapshot');
  for (const t of ids) r.bin(wireFrame(2, 0, 1, 0, sid, t)); await until(() => u.frames.length === 256, 8000, '256 frames'); assert.equal(seed7c.slots().k2, 256);
  r.delta({ t: 'closed', tabId: 'c0' }); r.tab('n0'); await u.wait(m => m.t === 'tab' && m.tab.tabId === 'n0'); const d = hub.stats.syncDrops; r.bin(wireFrame(2, 0, 1, 0, sid, 'n0')); await until(() => hub.stats.syncDrops === d + 1, 3000, 'the 257th id is refused');
  await sleep(100); assert.equal(seed7c.slots().k2, 256, 'the set stays at the cap'); assert.equal(u.frames.length, 256); stop(u, r);
}, { _test: (seed7c = {}) }));

test('relay fix 10a: a malformed take or release (run not a string) never moves rq; the next valid one still goes through', () => relayHub(async (hub, dir) => {
  const r = await fakeRun(hub, dir, { tabs: [tabRec('t1')] }); const u = await liveUi(hub, dir, r); const n = hub.stats.inputsDropped;
  u.send({ t: 'take', run: 42, rq: 7, tabId: 't1', ep: 0 }); u.send({ t: 'release', run: { a: 1 }, rq: 8, tabId: 't1', lease: 1 }); u.send({ t: 'take', run: r.conn, rq: 2, tabId: 'a b', ep: 0 });
  await until(() => hub.stats.inputsDropped >= n + 3, 3000, 'dropped'); u.send({ t: 'take', run: r.conn, rq: 2, tabId: 't1', ep: 0 }); await until(() => r.of('take').length === 1, 3000, 'valid take'); assert.equal(r.of('take')[0].rq, 2); stop(u, r);
}));

let seed8 = {};
test('relay fix 8a: the run connection counter is guarded before the ok: exhaustion closes 1013 with no ok message', () => relayHub(async (hub, dir) => {
  seed8.seedConn('run', 999999996); const last = await fakeRun(hub, dir, { tabs: [tabRec('t1')] }); assert.equal(last.conn, 'r999999997'); assert.match(last.conn, /^r[0-9]{1,9}$/);
  const r2 = await fakeRun(hub, dir, { tabs: [tabRec('t1')] }); assert.equal(r2.conn, 'r999999998');
  const c = await wsOpen(hub, '/run'), h = await c.next(), a = clientAuth(keyOf(dir), { role: 'run', path: '/run', gen: h.gen, sn: h.sn, sp: h.sp, cp: [1, 1] }); c.ws.send(JSON.stringify(a.msg));
  assert.equal(await within(c.closed, 3000, 'refused'), 1013); assert.deepEqual([...c.msgs, ...c.waiters].filter(m => typeof m === 'object' && m.t === 'ok'), [], 'no ok with an id that does not fit'); assert.equal(hub.stats.runErrors, 0); stop(last, r2);
}, { _test: seed8 }));

test('relay fix 8a2: /ctl is never refused for id exhaustion: its own counter wraps and an authenticated stop still works', () => relayHub(async (hub, dir) => {
  seed8.seedConn('run', 999999998); seed8.seedConn('ctl', 999999998);
  const k = await connectHub({ dir, role: 'ctl', path: '/ctl', onMessage: () => {} }); assert.equal(k.conn, 'k1', 'the ctl counter wrapped'); k.ws.send(JSON.stringify({ t: 'stop', reason: 'cli' }));
  await within(hub.closed, 5000, 'the hub stopped'); assert.ok(readStopped(dir).has(hub.generation));
}, { _test: (seed8 = {}) }));

test('relay fix 8b: sid exhaustion ends the hub with bye close, no stop marker; the run is not told to stay log-only', () => relayHub(async (hub, dir) => {
  seed8.seedSid(0xfffffffe); const r = await fakeRun(hub, dir, { tabs: [tabRec('t1')] }); const u = await fakeUi(hub, dir);
  await r.wait(m => m.t === 'bye'); assert.equal(r.of('bye')[0].reason, 'close'); await r.closed; await u.closed; assert.ok(!readStopped(dir).has(hub.generation), 'no stop entry'); assert.equal(r.of('sync').length, 0);
}, { _test: (seed8 = {}) }));

test('relay fix 8c: viewer id exhaustion ends the hub with bye close, no stop marker', () => relayHub(async (hub, dir) => {
  seed8.seedViewer(999999998); const r = await fakeRun(hub, dir, { tabs: [tabRec('t1')] }); const u = await fakeUi(hub, dir).catch(() => null);
  await r.wait(m => m.t === 'bye'); assert.equal(r.of('bye')[0].reason, 'close'); await r.closed; assert.ok(!readStopped(dir).has(hub.generation), 'no stop entry'); u?.ws.terminate();
}, { _test: (seed8 = {}) }));

test('relay input: both parsers refuse a tab id outside the B2b ASCII rule', () => {
  for (const id of ['a b', 'é', 'a/b', '', 'x'.repeat(65), 'a\u0000b']) {
    assert.equal(parseUiInput({ type: 'reload', tabId: id }, 0), null, JSON.stringify(id)); assert.equal(checkRelayInput({ kind: 'reload', tabId: id }), false, JSON.stringify(id));
  }
  assert.ok(parseUiInput({ type: 'reload', tabId: 'a-B_9' }, 0)); assert.equal(checkRelayInput({ kind: 'reload', tabId: 'a-B_9' }), true);
});


test('relay input: parseUiInput output is exactly what checkRelayInput accepts; anything else is refused', () => {
  const ok = [['mouse', { type: 'mouse', tabId: 't', action: 'down', x: 0.5, y: 1, seq: 1, button: 'left', clicks: 1 }, 0], ['wheel', { type: 'wheel', tabId: 't', x: 0, y: 0, seq: 0, dx: 9999, dy: 1 }, 4], ['key', { type: 'key', tabId: 't', action: 'up', key: 'a' }], ['text', { type: 'text', tabId: 't', text: 'x' }], ['view', { type: 'view', tabId: 't', w: 1, h: 99999 }], ['reload', { type: 'reload', tabId: 't' }]];
  for (const [k, m, ep] of ok) { const i = parseUiInput(m, ep); assert.ok(i, k); assert.equal(checkRelayInput(i), true, k); }
  assert.equal(parseUiInput({ type: 'mouse', tabId: 't', action: 'move', x: 0, y: 0, seq: 0 }), null, 'pointer input needs an ep');
  assert.equal(parseUiInput({ type: 'take', tabId: 't' }, 0), null); assert.equal(parseUiInput(null, 0), null);
  const m = parseUiInput(ok[0][1], 0), w = parseUiInput(ok[1][1], 4);
  for (const [what, i] of [['extra key', { ...m, extra: 1 }], ['no ep', (({ ep, ...x }) => x)(m)], ['ep on a key', { ...parseUiInput(ok[2][1]), ep: 0 }], ['unclamped wheel', { ...w, dx: 9999 }], ['float ep', { ...m, ep: 0.5 }], ['unknown kind', { kind: 'take', tabId: 't' }], ['null', null], ['array', []]]) assert.equal(checkRelayInput(i), false, what);
});

// ---- hub client (B3): the run side against a real hub and against fake hubs ----------------------------------------
const clientOn = async (dir, o = {}) => {
  const live = createHubClient({ dir, runId: 'cl-' + (++fakeN), interactive: true, log: () => {}, ...o });
  await live.listen(); live.states = []; live.onState(s => live.states.push(s));
  if (!o.noWait) await until(() => live.hub.state === 'connected', 5000, 'client connected');
  return live;
};
const clientWith = (fn, opts = {}, co = {}) => relayHub(async (hub, dir) => { const live = await clientOn(dir, co); try { await fn(live, hub, dir); } finally { await live.close(); } }, opts);
const SECRET = 'SENTINEL-' + crypto.randomBytes(4).toString('hex');
const seen = u => JSON.stringify(u.msgs);

test('hub client: a real hub takes run, base and every delta; a viewer sees tabs, and a blocked tab only as blocked', () => clientWith(async (live, hub, dir) => {
  live.open('tab1'); live.update('tab1', { url: 'https://a.test/', title: 'A' }); live.event('tab1', { type: 'click', ts: 1 });
  live.open('tab2'); live.update('tab2', { url: 'https://a.test/login', title: SECRET });
  live.block('tab2', true, 'https://a.test/login…'); live.event('tab2', { type: 'console.log', message: SECRET });
  const u = await fakeUi(hub, dir); await u.wait(m => m.t === 'snapshot');
  const snap = u.of('snapshot')[0];
  assert.deepEqual(snap.tabs.map(t => [t.tabId, t.status, t.ep]).sort(), [['tab1', 'open', 0], ['tab2', 'blocked', 1]]);
  assert.ok(!seen(u).includes(SECRET), 'nothing of the blocked tab');
  assert.equal(live.viewers(), 1); assert.equal(hub.stats?.runErrors ?? 0, 0);
  live.closeTab('tab1'); await u.wait(m => m.t === 'closed' && m.tabId === 'tab1'); stop(u);
}, { idleMs: 60000 }));

test('hub client: a signed reject goes log-only with the server range in the line; the hub is untouched', async () => {
  const fh = await fakeHub((ws, { key, gen }) => {
    const sn = hello(ws, gen, undefined, [3, 3]);
    ws.on('message', d => { const f = checkAuth(key, JSON.parse(d.toString()), { path: '/run', gen, sn, sp: [3, 3] }); if (f) ws.send(JSON.stringify(serverProof(key, f, 0))); });
  });
  try {
    const lines = []; const orig = console.error; console.error = m => lines.push(String(m));
    const live = createHubClient({ dir: fh.dir, interactive: false, log: () => {} });
    try { await live.listen(); await until(() => live.hub.state === 'log-only', 4000, 'log-only'); } finally { console.error = orig; await live.close(); }
    assert.ok(lines.some(l => /speaks protocol 3-3, this run 1-2/.test(l)), lines.join('|'));
    assert.ok(!fh.got.some(m => /"t":"run"/.test(m)), 'no run after a reject');
  } finally { await fh.stop(); }
});

// A fake hub that completes the run handshake, then calls `ready(ws, i)` (i = connection number from 1).
const fhRun = (ready, o) => { let i = 0; return fakeHub((ws, { key, gen }) => {
  const sn = hello(ws, gen);
  ws.once('message', d => { const f = checkAuth(key, JSON.parse(d.toString()), { path: '/run', gen, sn, sp: [1, 1] }); if (!f) return ws.terminate(); ws._socket.cork(); ws.send(JSON.stringify(serverProof(key, f, 1, 'r' + (++i)))); ready(ws, i); process.nextTick(() => ws._socket?.uncork()); }); // one write: what `ready` sends arrives in the same read as the proof
}, o); };
const msgsOf = fh => fh.got.map(m => { try { return JSON.parse(m); } catch { return null; } }).filter(m => m && ['run', 'base', 'tab', 'event', 'blocked', 'closed', 'bye'].includes(m.t));
const fastT = { rejoinMs: 30, backoffMs: 10, backoffMax: 40, slowMs: 60, graceMs: 50, pingMs: 60000, watchdogMs: 60000 };
const fakeProc = () => { const p = new EventEmitter(); p.unref = () => {}; return p; };

test('hub client: no hub: one outstanding child, 5 starts, then a warning and no sixth spawn', async () => {
  const dir = hubDir(); const spawns = [], errs = []; const orig = console.error; console.error = m => errs.push(String(m));
  const live = createHubClient({ dir, interactive: false, log: () => {}, timing: { ...fastT, budget: 5 }, _spawn: (...a) => { const p = fakeProc(); spawns.push(a); setTimeout(() => p.emit('exit', 1), 30); return p; } });
  try {
    await live.listen(); await until(() => errs.some(e => /could not start the e2ebot UI/.test(e)), 4000, 'warning'); await sleep(300);
    assert.equal(spawns.length, 5, 'five starts, no sixth'); assert.deepEqual(spawns[0][1].slice(1, 4), ['__hub-serve', '--state-dir', fs.realpathSync(dir)]);
    assert.ok(!spawns[0][1].includes('--replaces'));
  } finally { console.error = orig; await live.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('hub client: a slow child and failing connects never give a second spawn', async () => {
  const dir = hubDir(); const spawns = [];
  const live = createHubClient({ dir, interactive: false, log: () => {}, timing: { ...fastT, budget: 5 }, _spawn: () => { const p = fakeProc(); spawns.push(p); return p; } });
  try { await live.listen(); await sleep(600); assert.equal(spawns.length, 1, 'the child never exited: one spawn'); }
  finally { await live.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('hub client: close while a spawn is pending, then the child emits error: nothing uncaught', async () => {
  const dir = hubDir(); let proc; const uncaught = []; const h = e => uncaught.push(e); process.on('uncaughtException', h);
  const live = createHubClient({ dir, interactive: false, log: () => {}, timing: fastT, _spawn: () => (proc = fakeProc()) });
  try { await live.listen(); await until(() => proc, 2000, 'spawn'); await live.close(); proc.emit('error', new Error('spawn ENOENT')); proc.emit('exit', 1); await sleep(100); assert.deepEqual(uncaught, []); }
  finally { process.off('uncaughtException', h); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('hub client: bye stop makes the run log-only and the JSONL keeps growing', async () => {
  const log = path.join(os.tmpdir(), 'b3-stop-' + process.pid + '.jsonl'); fs.rmSync(log, { force: true });
  const fh = await fhRun(ws => { ws.on('message', d => { if (/"t":"base"/.test(d.toString())) { ws.send('{"t":"bye","reason":"stop"}'); ws.close(1000); } }); }); // no marker: only the bye stop can stop this run
  const live = createHubClient({ dir: fh.dir, interactive: false, logFile: log, log: () => {}, timing: { ...fastT, rejoinMs: 60000 }, _spawn: () => { throw new Error('no spawn after stop'); } });
  const lines = []; const orig = console.error; console.error = m => lines.push(String(m));
  try {
    await live.listen(); await until(() => live.hub.state === 'log-only', 4000, 'log-only'); live.open('tab1'); live.event('tab1', { type: 'click', ts: 7 }); await live.close();
    assert.ok(/"ts":7/.test(fs.readFileSync(log, 'utf8')), 'JSONL written after the stop'); assert.ok(lines.some(l => /stopped/.test(l)), lines.join('|'));
    assert.equal(msgsOf(fh).filter(m => m.t === 'run').length, 1, 'no second run');
  } finally { console.error = orig; await fh.stop(); fs.rmSync(log, { force: true }); }
});

test('hub client: a loss of generation G listed in stopped.json stays log-only; G2 never gets run or base', async () => {
  const G = 'c'.repeat(32); let kills = 0; let fh;
  fh = await fhRun((ws, i) => { if (i === 1) setTimeout(() => { writePrivateJson(path.join(fh.dir, 'stopped.json'), { list: [{ generation: G, ts: Date.now() }] }); ws.terminate(); kills++; }, 200); });
  const live = createHubClient({ dir: fh.dir, interactive: false, log: () => {}, timing: fastT, _spawn: () => { throw new Error('no spawn'); } });
  const orig = console.error; console.error = () => {};
  try { await live.listen(); await until(() => kills === 1 && live.hub.state === 'log-only', 4000, 'log-only'); await sleep(300); assert.equal(msgsOf(fh).filter(m => m.t === 'run').length, 1, 'the hub of G got one run and no more'); }
  finally { console.error = orig; await live.close(); await fh.stop(); }
});

test('hub client: after a stop the run waits and rejoins the next hub that starts (base n 0), never spawning one; a stopped or absent hub record gets no run', async () => {
  const G1 = 'c'.repeat(32), G2 = 'd'.repeat(32); let fh1; const spawns = [], lines = [];
  fh1 = await fhRun(ws => { ws.on('message', d => { if (/"t":"base"/.test(d.toString())) { writePrivateJson(path.join(fh1.dir, 'stopped.json'), { list: [{ generation: G1, ts: Date.now() }] }); ws.send('{"t":"bye","reason":"stop"}'); ws.close(1000); } }); });
  const orig = console.error; console.error = m => lines.push(String(m));
  const live = createHubClient({ dir: fh1.dir, interactive: false, log: () => {}, timing: fastT, _spawn: () => { spawns.push(1); throw new Error('no spawn'); } });
  let fh2; const runs = () => msgsOf(fh1).filter(m => m.t === 'run').length;
  try {
    await live.listen(); await until(() => live.hub.state === 'log-only', 4000, 'log-only');
    await sleep(300); assert.equal(runs(), 1, 'the stopped hub of ui.json gets no second run');
    const uiFile = path.join(fh1.dir, 'ui.json'); fs.rmSync(uiFile); await sleep(300); assert.equal(live.hub.state, 'log-only', 'no hub record: still waiting');
    fs.writeFileSync(uiFile, '{broken', { mode: 0o600 }); await sleep(300); assert.equal(live.hub.state, 'log-only', 'an unreadable hub record: no attempt');
    fh2 = await fhRun(() => {}, { gen: G2 });
    fs.writeFileSync(uiFile, fs.readFileSync(path.join(fh2.dir, 'ui.json')), { mode: 0o600 });
    await until(() => live.hub.state === 'connected', 4000, 'rejoined');
    const m2 = msgsOf(fh2); assert.equal(m2.filter(m => m.t === 'run').length, 1); assert.equal(m2.find(m => m.t === 'base')?.n, 0, 'a fresh base n 0');
    assert.equal(runs(), 1, 'the stopped generation never got a second run'); assert.deepEqual(spawns, [], 'no hub spawn');
    assert.equal(lines.filter(l => /UI stopped/.test(l)).length, 1, lines.join('|'));
    assert.ok(lines.includes('[e2ebot] e2ebot UI stopped; this run keeps only its JSONL log until an e2ebot UI starts again'), lines.join('|'));
    assert.ok(!lines.some(l => /lost|could not start/.test(l)), 'no loop warning: ' + lines.join('|'));
  } finally { console.error = orig; await live.close(); await fh1.stop(); await fh2?.stop(); }
});

test('hub client: a lost socket, 4010 and a malformed hub message each reconnect with a fresh base n 0; hub-bad is counted', async () => {
  const fh = await fhRun((ws, i) => { if (i === 1) setTimeout(() => ws.terminate(), 50); if (i === 2) setTimeout(() => ws.close(4010), 50); if (i === 3) setTimeout(() => ws.send('{"t":"nope"}'), 50); }, undefined);
  const live = createHubClient({ dir: fh.dir, interactive: false, log: () => {}, timing: { ...fastT, watchdogMs: 60000 } });
  try {
    await live.listen(); await until(() => msgsOf(fh).filter(m => m.t === 'run').length >= 4, 6000, 'four connections');
    const bases = msgsOf(fh).filter(m => m.t === 'base'); assert.ok(bases.length >= 4 && bases.every(b => b.n === 0), 'every connection starts with base n 0');
    assert.ok(live.stats.hubErrors >= 1, 'hub-bad counted');
  } finally { await live.close(); await fh.stop(); }
});

test('hub client: a hub that answers no ping for watchdogMs is dropped and reconnected', async () => {
  const key = crypto.randomBytes(32), gen = 'c'.repeat(32), dir = hubDir(); let n = 0;
  const wss = new WebSocketServer({ port: 0, host: '127.0.0.1', perMessageDeflate: false, autoPong: false }); await new Promise(r => wss.on('listening', r));
  wss.on('connection', ws => { n++; const sn = hello(ws, gen); ws.once('message', d => { const f = checkAuth(key, JSON.parse(d.toString()), { path: '/run', gen, sn, sp: [1, 1] }); if (f) ws.send(JSON.stringify(serverProof(key, f, 1, 'r' + n))); }); });
  writePrivateJson(path.join(dir, 'ui.json'), { app: 'e2ebot-hub', pid: process.pid, port: wss.address().port, key: key.toString('base64url'), version: '1', proto: 1, generation: gen });
  const live = createHubClient({ dir, interactive: false, log: () => {}, timing: { ...fastT, pingMs: 40, watchdogMs: 250 } });
  try { await live.listen(); await until(() => n >= 2, 4000, 'second connection after the silence'); }
  finally { await live.close(); for (const c of wss.clients) c.terminate(); await new Promise(r => wss.close(r)); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('hub client: close during the upgrade sends neither run nor base and ends at once', async () => {
  const key = crypto.randomBytes(32), gen = 'c'.repeat(32), dir = hubDir(), got = [];
  const wss = new WebSocketServer({ port: 0, host: '127.0.0.1', perMessageDeflate: false }); await new Promise(r => wss.on('listening', r));
  wss.on('connection', ws => { ws.on('message', d => got.push(d.toString())); /* never says hello */ });
  writePrivateJson(path.join(dir, 'ui.json'), { app: 'e2ebot-hub', pid: process.pid, port: wss.address().port, key: key.toString('base64url'), version: '1', proto: 1, generation: gen });
  const live = createHubClient({ dir, interactive: false, log: () => {}, timing: fastT });
  try { await live.listen(); await sleep(100); const t0 = Date.now(); await live.close(); assert.ok(Date.now() - t0 < 1500, 'close is bounded'); assert.deepEqual(got, [], 'nothing sent'); }
  finally { for (const c of wss.clients) c.terminate(); await new Promise(r => wss.close(r)); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('hub client: run id and caller ids are made wire-safe once, stable, and a real hub accepts them', () => relayHub(async (hub, dir) => {
  const errs = []; const orig = console.error; console.error = m => errs.push(String(m));
  let a, b, c;
  try {
    a = createHubClient({ dir, runId: 'a.b c', log: () => {} }); b = createHubClient({ dir, runId: '...', log: () => {} }); c = createHubClient({ dir, log: () => {} });
    assert.equal(a.runId, 'a-b-c'); assert.match(b.runId, /^run-[a-z0-9]+-[0-9a-f]{6}$/); assert.match(c.runId, /^run-/); assert.notEqual(b.runId, c.runId);
    assert.equal(errs.filter(e => /run id changed/.test(e)).length, 2);
    await a.listen(); await until(() => a.hub.state === 'connected', 5000, 'connected');
    a.open('a b', { win: 'x.y' }); a.update('a b', { url: 'https://a.test/', title: 'T' }); a.event('a b', { type: 'click', ts: 1 }); a.update('a b', { title: 'T2' });
    a.open('x.y'); a.update('x.y', { title: 'U' }); a.closeTab('a b');
    assert.equal(errs.filter(e => /tab ids changed/.test(e)).length, 1, 'one warning per run');
    const u = await fakeUi(hub, dir); await u.wait(m => m.t === 'snapshot');
    const tabs = u.of('snapshot')[0].tabs; assert.equal(tabs.length, 1); assert.match(tabs[0].tabId, /^tab[0-9]+$/);
    await sleep(100); assert.equal(hub.stats.runErrors, 0, 'the hub accepted every message'); stop(u);
  } finally { console.error = orig; await a?.close(); await b?.close(); await c?.close(); }
}, { idleMs: 60000 }));

test('hub client: only 256 tabs are published; waiting tabs send nothing; a close promotes the oldest waiting one', () => clientWith(async (live, hub, dir) => {
  for (let i = 0; i < 300; i++) { const id = 'tab' + (1000 + i); live.open(id); live.update(id, { url: 'https://a.test/' + i, title: i === 299 ? SECRET : 't' + i }); live.event(id, { type: 'console.log', message: i === 299 ? SECRET : 'm' }); live.frame(id, Buffer.alloc(10, 1), null, live.castToken(id)); }
  const u = await fakeUi(hub, dir); await u.wait(m => m.t === 'snapshot');
  const ids = u.of('snapshot')[0].tabs.map(t => t.tabId); assert.equal(ids.length, 256); assert.ok(!ids.includes('tab1256') && !ids.includes('tab1299'));
  assert.ok(!seen(u).includes(SECRET), 'no delta, history row or frame of a waiting tab');
  live.closeTab('tab1000'); await u.wait(m => m.t === 'closed' && m.tabId === 'tab1000'); await u.wait(m => m.t === 'tab' && m.tab.tabId === 'tab1256');
  assert.equal(hub.stats.runErrors, 0); stop(u);
}, { idleMs: 60000 }));

test('hub client: encoding caps: label cut at a code point, a 9 KiB event is skipped with n contiguous, a 5 MiB frame is dropped', () => clientWith(async (live, hub, dir) => {
  assert.equal(cutJson('é'.repeat(10), 6), 'ééé'.slice(0, 3)); assert.equal(cutJson('\u0001'.repeat(10), 12), '\u0001'.repeat(2), 'a control char takes 6 bytes escaped'); assert.equal(cutJson('😀😀', 12), '😀😀');
  live.open('tab1'); live.update('tab1', { url: 'https://a.test/', title: 'A' });
  live.event('tab1', { type: 'console.log', message: 'x'.repeat(9 * 1024) }); live.event('tab1', { type: 'click', ts: 5 });
  live.frame('tab1', Buffer.alloc(5 * 1024 * 1024 + 1, 1), null, live.castToken('tab1')); assert.equal(live.stats.framesTooBig, 1);
  const u = await fakeUi(hub, dir); await u.wait(m => m.t === 'snapshot'); live.event('tab1', { type: 'click', ts: 6 }); await u.wait(m => m.t === 'event' && m.ev.ts === 6);
  assert.equal(hub.stats.runErrors, 0, 'n stayed contiguous'); assert.equal(u.msgs.filter(m => m.t === 'event' && m.ev.message).length, 0); stop(u);
}, { idleMs: 60000 }, { label: 'é\u0001😀'.repeat(200) }));

test('hub client: a frame carries the cast token; after a block and unblock a frame of the old cast is dropped, the new token passes', () => clientWith(async (live, hub, dir) => {
  live.open('tab1'); live.update('tab1', { url: 'https://a.test/', title: 'A' });
  const u = await fakeUi(hub, dir); await u.wait(m => m.t === 'snapshot');
  const t0 = live.castToken('tab1'); live.frame('tab1', Buffer.alloc(10, 1), null, t0); await until(() => u.frames.length === 1, 3000, 'first frame');
  live.block('tab1', true, 'https://a.test/…'); live.frame('tab1', Buffer.alloc(10, 2), null, t0); live.block('tab1', false, 'https://a.test/');
  live.frame('tab1', Buffer.alloc(10, 3), null, t0); live.frame('tab1', Buffer.alloc(10, 4), null, null); await sleep(300); assert.equal(u.frames.length, 1, 'old token and no token: dropped');
  const t1 = live.castToken('tab1'); assert.equal(t1.ep, 2); live.frame('tab1', Buffer.alloc(10, 5), null, t1); await until(() => u.frames.length === 2, 3000, 'fresh frame'); assert.equal(u.frames[1].ep, 2); stop(u);
}, { idleMs: 60000 }));

// ---- attach.mjs against a stub live: tap privacy rules (3.3) and the CDP input session (4) ----------------------------
const stubLive = () => {
  let t = 0; const ev = [], blocks = [], handlers = new Map(), frames = [];
  const live = { events: ev, blocks, frames, handlers, newTabId: () => 'tab' + (++t), newWinId: () => 'win1', open() {}, update() {}, closeTab() {},
    event: (id, e) => ev.push({ id, ...e }), block: (id, on) => blocks.push(on), frame: (id, b, v, tok) => frames.push({ id, b, v, tok }),
    onInput: (id, fn) => { handlers.set(id, fn); return () => handlers.delete(id); } };
  return live;
};
const tapCase = async (fn, block = ['/login']) => {
  const live = stubLive(), ctx = await browser.newContext(), att = await attachLive(ctx, { live, block, fallbackShots: false });
  const page = await ctx.newPage(); await page.goto(BASE + '/ok'); await att.ready(page);
  try { await fn({ live, page, att, ctx }); } finally { await att.detach(); await ctx.close(); }
};
const fire = (page, e) => page.evaluate(x => window.__e2eTap(x), e);
const clicks = (live, mark) => live.events.filter(e => e.type === 'click' && e.ts === mark);

const markFrame = (text, ago = 0.3) => ({ sessionId: 1, data: Buffer.from(text).toString('base64'), metadata: { timestamp: Date.now() / 1000 - ago, deviceWidth: 100, deviceHeight: 100 } });
const hasMark = (live, text) => live.frames.filter(f => f.b.toString() === text);
test('b3 r2 #1 cast identity: a frame delivered by the listener of a retired cast is dropped (timestamp inside the allowance); a fresh frame of the new cast passes', async () => {
  const live = stubLive(); let conn = 1; live.castToken = () => ({ conn, ep: 0 }); const T = {};
  const ctx = await browser.newContext(), att = await attachLive(ctx, { live, fallbackShots: false, _test: T }), page = await ctx.newPage(); await page.goto(BASE + '/ok'); await att.ready(page);
  try {
    await page.evaluate(() => { let n = 0; window.__anim = setInterval(() => { document.body.style.background = 'rgb(' + (n++ % 200) + ',10,10)'; }, 30); });
    await until(() => live.frames.some(f => f.tok?.conn === 1), 8000, 'frames of the first cast');
    const rec = T.rec(page), oldCdp = rec.cast.cdp, old = oldCdp.listeners('Page.screencastFrame');
    conn = 2; await until(() => live.frames.some(f => f.tok?.conn === 2), 8000, 'the recast frames carry the new connection');
    await page.evaluate(() => clearInterval(window.__anim)); await rec.cast.cdp.send('Page.stopScreencast'); await sleep(400); // only our marker frames reach the listeners now
    for (const l of old) l(markFrame('OLD')); await sleep(200);
    assert.equal(hasMark(live, 'OLD').length, 0, 'a retired cast listener delivered a frame');
    for (const l of rec.cast.cdp.listeners('Page.screencastFrame')) l(markFrame('NEW', 0)); await until(() => hasMark(live, 'NEW').length === 1, 2000, 'a frame of the current cast passes');
    assert.equal(hasMark(live, 'NEW')[0].tok.conn, 2);
  } finally { await att.detach(); await ctx.close(); }
});

test('b3 r3 #2 each cast has its own CDP session: after a reconnect the late frame on cast A\'s session is dropped and A is detached; a fresh frame on cast B passes', async () => {
  const live = stubLive(); let conn = 1; live.castToken = () => ({ conn, ep: 0 }); const T = {};
  const ctx = await browser.newContext(), att = await attachLive(ctx, { live, fallbackShots: false, _test: T }), page = await ctx.newPage(); await page.goto(BASE + '/ok'); await att.ready(page);
  try {
    await page.evaluate(() => { let n = 0; window.__anim = setInterval(() => { document.body.style.background = 'rgb(' + (n++ % 200) + ',10,10)'; }, 30); });
    await until(() => live.frames.some(f => f.tok?.conn === 1), 8000, 'frames of cast A');
    const rec = T.rec(page), A = rec.cast.cdp; assert.notEqual(A, rec.cdp, 'the cast has a dedicated session, not the setup session');
    let aDetached = 0; const det = A.detach.bind(A); A.detach = (...a) => { aDetached++; return det(...a); };
    conn = 2; await until(() => live.frames.some(f => f.tok?.conn === 2), 8000, 'cast B frames carry the new connection');
    const B = rec.cast.cdp; assert.notEqual(B, A, 'cast B has its own session'); await until(() => aDetached > 0, 3000, 'A is detached');
    await page.evaluate(() => clearInterval(window.__anim)); await sleep(400);
    A.emit('Page.screencastFrame', markFrame('OLD', 0)); await sleep(200); assert.equal(hasMark(live, 'OLD').length, 0, 'a late frame on the retired cast session was delivered');
    await B.send('Page.stopScreencast'); await sleep(300); B.emit('Page.screencastFrame', markFrame('NEW', 0)); await until(() => hasMark(live, 'NEW').length === 1, 2000, 'a frame on the live cast session passes');
    assert.equal(hasMark(live, 'NEW')[0].tok.conn, 2);
  } finally { await att.detach(); await ctx.close(); }
});

test('tap rules: (a) href, (b) delivery while blocked, (c) capture time against the unblock', () => tapCase(async ({ live, page }) => {
  const now = () => Date.now(), href = BASE + '/ok';
  await fire(page, { type: 'click', ts: 1, href, at: now() }); await until(() => clicks(live, 1).length === 1, 3000, 'a good event passes');
  await fire(page, { type: 'click', ts: 2, at: now() }); await fire(page, { type: 'click', ts: 3, href: 7, at: now() }); // (a) no href, bad href
  await fire(page, { type: 'click', ts: 4, href: BASE + '/login/x', at: now() }); // (a) matches a block rule
  await fire(page, { type: 'click', ts: 5, href, at: now() + 5000 }); // (c) from the future
  await fire(page, { type: 'click', ts: 6, href }); await fire(page, { type: 'click', ts: 7, href, at: 'x' }); // (c) no at, bad at
  const early = now() - 60000; await fire(page, { type: 'click', ts: 8, href, at: early }); // (c) before attach/unblock
  await fire(page, { type: 'click', ts: 9, href, at: now() }); await until(() => clicks(live, 9).length === 1, 3000, 'sentinel');
  for (const m of [2, 3, 4, 5, 6, 7, 8]) assert.equal(clicks(live, m).length, 0, 'dropped: ' + m);
  const got = clicks(live, 1)[0]; assert.ok(!('href' in got) && !('at' in got), 'href and at never leave attach.mjs');
  // block, unblock: an event captured before the unblock was processed is dropped even if delivered after it
  const captured = now(); await page.goto(BASE + '/login'); await until(() => live.blocks.at(-1) === true, 4000, 'blocked');
  await fire(page, { type: 'click', ts: 10, href, at: now() }); // (b) the tab is blocked at delivery
  await page.goto(BASE + '/ok'); await until(() => live.blocks.at(-1) === false, 4000, 'unblocked'); await sleep(200);
  await fire(page, { type: 'click', ts: 11, href, at: captured }); await fire(page, { type: 'click', ts: 12, href, at: now() }); await until(() => clicks(live, 12).length === 1, 3000, 'fresh event after the unblock passes');
  assert.equal(clicks(live, 10).length, 0, '(b) blocked delivery'); assert.equal(clicks(live, 11).length, 0, '(c) captured before the unblock');
}));

test('tap rules: an allowed iframe in a blocked top page; a delayed doc-start; pushState into a blocked path; nothing of a blocked page in the events', () => tapCase(async ({ live, page }) => {
  PAGES['/login-allowed-frame'] = html('<h1>top</h1><iframe id=f src="/ok"></iframe>');
  await page.goto(BASE + '/login-allowed-frame'); await until(() => live.blocks.at(-1) === true, 4000, 'blocked');
  const fr = page.frames().find(f => f.url().endsWith('/ok')); await fr.evaluate(x => window.__e2eTap(x), { type: 'click', ts: 20, href: BASE + '/ok', at: Date.now() });
  await page.goto(BASE + '/ok'); await until(() => live.blocks.at(-1) === false, 4000, 'unblocked'); await sleep(200);
  await fire(page, { type: 'click', ts: 21, href: BASE + '/ok', at: Date.now() });
  await page.evaluate(() => { history.pushState({}, '', '/login/inside'); window.__e2eTap({ type: 'click', ts: 22, href: location.href, at: Date.now() }); });
  await sleep(300); await until(() => clicks(live, 21).length === 1, 3000, 'fresh');
  assert.equal(clicks(live, 20).length, 0, 'iframe of a blocked page'); assert.equal(clicks(live, 22).length, 0, 'pushState into a blocked path');
  const all = JSON.stringify(live.events); assert.ok(!all.includes('SECRET-LOGIN-LOG'));
}));

const inCase = async fn => tapCase(async c => {
  const { live, page } = c; await page.goto(BASE + '/input'); await page.evaluate(() => { window.__log = []; for (const t of ['mousedown', 'mouseup', 'keydown', 'keyup']) addEventListener(t, e => window.__log.push(t + ':' + (e.key || e.button)), true); });
  await until(() => live.frames.length > 0 && live.frames.at(-1).v, 6000, 'a frame with a view'); const h = live.handlers.get('tab1') ?? [...live.handlers.values()].at(-1);
  const view = () => live.frames.at(-1).v;
  await fn({ ...c, h, view, log: () => page.evaluate(() => window.__log.slice()), mouse: (action, extra = {}) => h({ kind: 'mouse', action, button: 'left', x: 0.1, y: 0.1, seq: 1, clicks: 1, view: view(), ...extra }) });
});

test('input: prepare is ok; mouse down then release sends the up (a page listener sees mouseup); the state is clean', () => inCase(async ({ h, mouse, log }) => {
  assert.equal(await h({ kind: 'prepare' }), 'ok'); await mouse('down'); await until(async () => (await log()).includes('mousedown:0'), 3000, 'mousedown');
  assert.deepEqual([...h.state().buttons], ['left']); await h({ kind: 'release' });
  assert.ok((await log()).includes('mouseup:0'), 'the up reached the page'); assert.equal(h.state().buttons.size, 0);
}));

test('input: a key held down gets its keyup on release; a mouse event with a stale view epoch is dropped', () => inCase(async ({ h, mouse, log }) => {
  await h({ kind: 'prepare' }); await h({ kind: 'key', action: 'down', key: 'a', code: 'KeyA' }); await until(async () => (await log()).includes('keydown:a'), 3000, 'keydown');
  await h({ kind: 'release' }); assert.ok((await log()).includes('keyup:a'));
  const before = (await log()).length; await mouse('down', { view: { ...h.state, w: 1, h: 1, epoch: -5 } }); assert.equal((await log()).length, before, 'stale epoch: nothing reaches the page');
}));

test('input: after a block the release still ends the buttons; new input on the blocked page is refused', () => inCase(async ({ h, mouse, log, page, live }) => {
  await h({ kind: 'prepare' }); await mouse('down'); await until(async () => (await log()).includes('mousedown:0'), 3000, 'down');
  await page.goto(BASE + '/login'); await until(() => live.blocks.at(-1) === true, 4000, 'blocked');
  await page.evaluate(() => { window.__dst = []; for (const t of ['mousedown', 'mouseup', 'keydown', 'keyup']) addEventListener(t, () => window.__dst.push(t), true); }); // the destination document
  await mouse('down', { seq: 2 }); await mouse('up', { seq: 2 }); await h({ kind: 'key', action: 'down', key: 'b', code: 'KeyB' }); await h({ kind: 'key', action: 'up', key: 'b', code: 'KeyB' });
  await sleep(200); assert.deepEqual(await page.evaluate(() => window.__dst), [], 'no viewer input reaches the blocked document');
  await h({ kind: 'release' });
  assert.equal(h.state().buttons.size, 0, 'released across the block');
}));

// A spy over every CDP session opened after `arm()`: records the order of Input.* and the fence; `fail(pred)` rejects matches.
const spyCdp = (ctx, T) => { // cast sessions (T.castNext, set by attach.mjs just before it creates one) are not numbered: session 1 is the setup session, 2 the first input session

  const calls = [], rules = [], delays = [], createDelays = [], detaches = []; const orig = ctx.newCDPSession.bind(ctx); let armed = false, sessions = 0, made = 0;
  ctx.newCDPSession = async p => { if (T?.castNext) { T.castNext = false; return orig(p); } if (!armed) return orig(p); const n = ++made; const cd = createDelays.map(f => f(n)).find(Boolean); if (cd) await sleep(cd); const s = await orig(p); const me = ++sessions, send = s.send.bind(s), det = s.detach.bind(s);
    s.detach = (...a) => { detaches.push(me); return det(...a); };
    s.send = (m, a) => { calls.push([me, m, a?.type ?? a?.expression]); if (rules.some(r => r(m, a, me))) return Promise.reject(new Error('spy reject')); const d = delays.map(f => f(m, a, me)).find(Boolean); return d ? sleep(d).then(() => send(m, a)) : send(m, a); }; return s; };
  return { calls, rules, delays, createDelays, detaches, arm: () => { armed = true; }, get sessions() { return sessions; } };
};
const spyCase = async fn => {
  const live = stubLive(), ctx = await browser.newContext(), T = {}, spy = spyCdp(ctx, T); spy.arm();
  const att = await attachLive(ctx, { live, fallbackShots: false, _test: T }), page = await ctx.newPage(); await page.goto(BASE + '/input'); await att.ready(page);
  await page.evaluate(() => { window.__log = []; for (const t of ['mousedown', 'mouseup', 'keydown', 'keyup']) addEventListener(t, e => window.__log.push(t + ':' + (e.key || e.button)), true); });
  await until(() => live.frames.at(-1)?.v, 6000, 'frame'); const h = [...live.handlers.values()].at(-1), view = () => live.frames.at(-1).v;
  try { await fn({ live, page, att, rec: () => T.rec(page), h, spy, view, log: () => page.evaluate(() => window.__log.slice()), mouse: (action, x = {}) => h({ kind: 'mouse', action, button: 'left', x: 0.1, y: 0.1, seq: 1, clicks: 1, view: view(), ...x }) }); }
  finally { // bounded: a stuck detach or close fails the test, never hangs the suite; the timers are cleared
    const cap = (p, ms, what) => { let t; return Promise.race([p, new Promise((_, rej) => { t = setTimeout(() => rej(new Error(what + ' timed out')), ms); })]).finally(() => clearTimeout(t)); };
    await cap(att.detach(), 20000, 'detach'); await cap(ctx.close(), 10000, 'context close');
  }
};

test('input: a cleanup round sends the ups first, then the fence, in that order', () => spyCase(async ({ h, mouse, spy }) => {
  await h({ kind: 'prepare' }); await mouse('down'); await h({ kind: 'key', action: 'down', key: 'a', code: 'KeyA' }); spy.calls.length = 0; await h({ kind: 'release' });
  const names = spy.calls.map(c => c[2]); const fence = names.indexOf('0'); assert.ok(fence > 0, 'a fence was sent'); assert.ok(names.indexOf('mouseReleased') < fence && names.indexOf('keyUp') < fence, names.join());
  assert.equal(h.state().buttons.size, 0);
}));

test('input: a rejected up is retried in a new session; a rejected down stays held until an up after it settles is acked', () => spyCase(async ({ h, mouse, spy, log }) => {
  await h({ kind: 'prepare' }); spy.rules.push((m, a, s) => s === 1 && m === 'Input.dispatchMouseEvent' && a.type === 'mouseReleased');
  await mouse('down'); await until(async () => (await log()).includes('mousedown:0'), 3000, 'down'); await h({ kind: 'release' });
  assert.ok(spy.sessions >= 2, 'recovered with a new session'); assert.equal(h.state().buttons.size, 0); assert.ok((await log()).includes('mouseup:0'), 'the page saw the up');
  assert.equal(h.state().unavailable, false);
}));

test('b3 r2 #3a input: a rejected up starts the recovery at once (not after the other operations of the round or the deadline)', () => spyCase(async ({ h, mouse, spy }) => {
  await h({ kind: 'prepare' }); await mouse('down'); await h({ kind: 'key', action: 'down', key: 'a', code: 'KeyA' });
  spy.rules.push((m, a, s) => s === 2 && m === 'Input.dispatchMouseEvent' && a.type === 'mouseReleased'); spy.delays.push((m, a, s) => (s === 2 && a?.type === 'keyUp' ? 1500 : 0));
  const rel = h({ kind: 'release' }); await until(() => spy.sessions >= 3, 700, 'a recovery session before the slow keyUp settles'); await rel;
}));

test('b3 r2 #3b input: a replacement session that arrives after its deadline is detached and never installed', () => spyCase(async ({ h, mouse, spy, rec }) => {
  await h({ kind: 'prepare' }); await mouse('down'); spy.rules.push((m, a, s) => s === 2 && m === 'Input.dispatchMouseEvent' && a.type === 'mouseReleased'); spy.createDelays.push(n => (n === 3 ? 3500 : 0));
  await h({ kind: 'release' }); assert.equal(h.state().unavailable, true, 'recovery timed out: view-only');
  await until(() => spy.sessions >= 3, 6000, 'the late session arrived'); await sleep(300);
  assert.equal(rec().in.cdp, null, 'the late session was not installed'); assert.ok(spy.detaches.includes(3), 'the late session was detached');
}));

test('b3 r2 #3c input: detach during a recovery waits for it: the recovery session still sends the up before detach resolves', () => spyCase(async ({ h, mouse, spy, att }) => {
  await h({ kind: 'prepare' }); await mouse('down'); spy.rules.push((m, a, s) => s === 2 && m === 'Input.dispatchMouseEvent' && a.type === 'mouseReleased'); spy.createDelays.push(n => (n === 3 ? 500 : 0));
  const rel = h({ kind: 'release' }); await until(() => spy.detaches.includes(2), 3000, 'recovery started (the input session detached)');
  await att.detach(); assert.ok(spy.calls.some(c => c[0] === 3 && c[2] === 'mouseReleased'), 'the up reached the recovery session before detach resolved: ' + JSON.stringify(spy.calls.map(c => c.slice(0, 1).concat(c[2])))); await rel;
}));

test('b3 r3 #3 disposal joins the one input barrier under one deadline: a replacement session that arrives after the disposal deadline is detached, inp.cdp stays null, no CDP session stays attached', () => spyCase(async ({ h, mouse, spy, rec, att }) => {
  await h({ kind: 'prepare' }); await mouse('down'); spy.rules.push((m, a, s) => s === 2 && m === 'Input.dispatchMouseEvent' && a.type === 'mouseReleased'); spy.createDelays.push(n => (n === 3 ? 4600 : 0));
  const inp = rec().in, rel = h({ kind: 'release' }); await until(() => spy.detaches.includes(2), 3000, 'recovery started');
  const t0 = Date.now(); await att.detach(); assert.ok(Date.now() - t0 < 4600, 'disposal ended under its own deadline, not at the late session');
  await rel; await until(() => spy.sessions >= 3, 8000, 'the late session arrived'); await sleep(400);
  assert.equal(inp.cdp, null, 'the late session was never installed'); assert.ok(spy.detaches.includes(3), 'the late session was detached');
  assert.deepEqual([...new Set(spy.detaches)].sort(), [1, 2, 3].filter(n => spy.detaches.includes(n)), 'only known sessions'); assert.ok([1, 2, 3].every(n => spy.detaches.includes(n)), 'every input and setup session is detached: ' + spy.detaches);
}));

test('input: when recovery fails too, the tab is view-only (unavailable) and refuses prepare', () => spyCase(async ({ h, mouse, spy, live }) => {
  await h({ kind: 'prepare' }); spy.rules.push((m, a) => m === 'Input.dispatchMouseEvent' && a.type === 'mouseReleased'); await mouse('down'); await h({ kind: 'release' });
  assert.equal(h.state().unavailable, true); assert.equal(await h({ kind: 'prepare' }), 'unavailable'); assert.ok(live.events.some(e => e.type === 'node:input' || e.type === 'input' || JSON.stringify(e).includes('unavailable')));
}));

// ---- run-control.mjs: leases, takeover, dispatch checks (spec 4) ----------------------------------------------------------
const ctlRig = (o = {}) => {
  const replies = [], enq = [], calls = [], tabs = new Map([['t1', { views: new Map([[5, { w: 100, h: 50, epoch: 0 }]]), seq: 9, epochStartSeq: 1, lastView: { w: 100, h: 50, epoch: 0 } }]]);
  const state = { buttons: new Set(), unavailable: false }; let fact = { published: true, blocked: false, ep: 0 }, lease = 0, here = true;
  const st = { tabs, gone: new Set(), queues: new Map(), hasHandler: () => true, peek: () => state, enqueue: (id, ev) => enq.push(ev), call: async (id, ev) => { calls.push(ev.kind); return ev.kind === 'prepare' ? (o.prepare ?? 'ok') : true; } };
  const cn = { id: 'cn' }, stats = { inputsDropped: 0 }, events = []; let isDown = false;
  const c = createControl({ st, interactive: o.interactive ?? true, stats, conn: () => (here ? cn : null), down: () => isDown, fact: () => fact, reply: (_c, m) => replies.push(m), event: (id, e) => events.push(e), record: () => {}, present: () => true, nextLease: () => ++lease });
  return { c, cn, replies, enq, calls, st, stats, state, events, setDown: v => { isDown = v; }, setFact: f => { fact = f && { ...fact, ...f }; }, drop: () => { here = false; } };
};
const mouseIn = (x = {}) => ({ kind: 'mouse', tabId: 't1', action: 'move', x: 0.5, y: 0.5, seq: 5, button: 'none', clicks: 1, ep: 0, ...x });

test('run-control: take grants a lease; the same viewer again gets the same lease; another viewer takes over with busy after a barrier', async () => {
  const r = ctlRig(); await r.c.take(r.cn, { viewer: 'v1', rq: 1, tabId: 't1', ep: 0 }); assert.deepEqual(r.replies[0], { t: 'took', viewer: 'v1', rq: 1, tabId: 't1', ok: true, lease: 1 });
  await r.c.take(r.cn, { viewer: 'v1', rq: 2, tabId: 't1', ep: 0 }); assert.equal(r.replies[1].lease, 1);
  await r.c.take(r.cn, { viewer: 'v2', rq: 3, tabId: 't1', ep: 0 });
  assert.deepEqual(r.replies.slice(2), [{ t: 'lost', viewer: 'v1', tabId: 't1', lease: 1, why: 'taken' }, { t: 'took', viewer: 'v2', rq: 3, tabId: 't1', ok: false, why: 'busy' }]);
  assert.equal(r.c.ownerOf('t1'), null); assert.ok(r.calls.includes('release'), 'the barrier ran');
});

test('run-control: why precedence interactive > tab > blocked > unavailable > ep, exact reply fields', async () => {
  const w = async (o, f, m = {}) => { const r = ctlRig(o); if (f) r.setFact(f); await r.c.take(r.cn, { viewer: 'v', rq: 1, tabId: 't1', ep: 0, ...m }); return r.replies[0]; };
  assert.deepEqual(await w({ interactive: false }, { published: false }), { t: 'took', viewer: 'v', rq: 1, tabId: 't1', ok: false, why: 'interactive' });
  assert.equal((await w({}, { published: false, blocked: true })).why, 'tab'); assert.equal((await w({}, { blocked: true, ep: 1 })).why, 'blocked');
  assert.equal((await w({ prepare: 'unavailable' })).why, 'unavailable'); assert.equal((await w({}, { ep: 2 })).why, 'ep'); assert.equal((await w({ prepare: 'tab' })).why, 'tab');
});

test('run-control: release with a wrong lease, a wrong viewer, a blocked or missing tab; a good release replies ok after the barrier', async () => {
  const r = ctlRig(); await r.c.take(r.cn, { viewer: 'v1', rq: 1, tabId: 't1', ep: 0 }); r.replies.length = 0;
  await r.c.release(r.cn, { viewer: 'v1', rq: 2, tabId: 't1', lease: 9 }); await r.c.release(r.cn, { viewer: 'v2', rq: 3, tabId: 't1', lease: 1 });
  assert.deepEqual(r.replies.map(m => m.why), ['lease', 'lease']); r.setFact({ blocked: true }); await r.c.release(r.cn, { viewer: 'v1', rq: 4, tabId: 't1', lease: 1 }); assert.equal(r.replies[2].why, 'blocked');
  r.setFact({ blocked: false }); await r.c.release(r.cn, { viewer: 'v1', rq: 5, tabId: 't1', lease: 1 }); assert.deepEqual(r.replies[3], { t: 'released', viewer: 'v1', rq: 5, tabId: 't1', lease: 1, ok: true });
});

test('run-control: a release that crosses a block or a close replies released ok:false with why blocked or tab', async () => {
  const r = ctlRig(); await r.c.take(r.cn, { viewer: 'v1', rq: 1, tabId: 't1', ep: 0 }); r.replies.length = 0;
  const p = r.c.release(r.cn, { viewer: 'v1', rq: 2, tabId: 't1', lease: 1 }); r.setFact({ blocked: true }); await p;
  assert.deepEqual(r.replies.filter(m => m.t === 'released'), [{ t: 'released', viewer: 'v1', rq: 2, tabId: 't1', lease: 1, ok: false, why: 'blocked' }]);
  const q = ctlRig(); await q.c.take(q.cn, { viewer: 'v1', rq: 1, tabId: 't1', ep: 0 }); q.replies.length = 0;
  const p2 = q.c.release(q.cn, { viewer: 'v1', rq: 2, tabId: 't1', lease: 1 }); q.setFact({ published: false }); await p2;
  assert.deepEqual(q.replies.filter(m => m.t === 'released').map(m => [m.ok, m.why]), [[false, 'tab']]);
});

test('run-control: input drops on a dead lease, a wrong ep (mouse, wheel), a missing view; passes with the view of its seq', async () => {
  const r = ctlRig(); await r.c.take(r.cn, { viewer: 'v1', rq: 1, tabId: 't1', ep: 0 });
  const go = (i, x = {}) => r.c.input(r.cn, { viewer: 'v1', lease: 1, i, ...x });
  go(mouseIn({ ep: 1 })); go(mouseIn({ seq: 77 })); go(mouseIn(), { lease: 2 }); go(mouseIn(), { viewer: 'v2' }); go({ kind: 'wheel', tabId: 't1', x: 0.5, y: 0.5, seq: 5, dx: 1, dy: 1, ep: 3 });
  assert.equal(r.stats.inputsDropped, 5); assert.equal(r.enq.length, 0);
  go(mouseIn()); assert.equal(r.enq.length, 1); assert.deepEqual(r.enq[0].view, { w: 100, h: 50, epoch: 0 }); assert.ok(!('ep' in r.enq[0]));
  go({ kind: 'key', tabId: 't1', action: 'down', key: 'a' }); assert.equal(r.enq.length, 2, 'keys need no view and no ep');
  r.setFact({ blocked: true }); go(mouseIn()); assert.equal(r.enq.length, 2, 'blocked: dropped');
});

test('run-control: a mouse up of a held button whose frame left the cache goes through with the latest view; a down does not', async () => {
  const r = ctlRig(); await r.c.take(r.cn, { viewer: 'v1', rq: 1, tabId: 't1', ep: 0 }); r.state.buttons.add('left');
  const go = i => r.c.input(r.cn, { viewer: 'v1', lease: 1, i });
  go(mouseIn({ action: 'up', button: 'left', seq: 4 })); assert.equal(r.enq.length, 1); assert.deepEqual(r.enq[0].view, { w: 100, h: 50, epoch: 0 });
  go(mouseIn({ action: 'down', button: 'left', seq: 4 })); assert.equal(r.enq.length, 1); go(mouseIn({ action: 'up', button: 'left', seq: 99 })); assert.equal(r.enq.length, 1, 'seq not issued in this epoch');
  go(mouseIn({ action: 'up', button: 'right', seq: 4 })); assert.equal(r.enq.length, 1, 'right is not held');
});

test('run-control: an input queued before a revoke is dead at dispatch (alive false); revokeAll ends every lease and tells the owner', async () => {
  const r = ctlRig(); await r.c.take(r.cn, { viewer: 'v1', rq: 1, tabId: 't1', ep: 0 }); r.c.input(r.cn, { viewer: 'v1', lease: 1, i: { kind: 'key', tabId: 't1', action: 'down', key: 'a' } });
  const ev = r.enq[0]; assert.equal(ev.alive(), true); await r.c.revokeAll('close'); assert.equal(ev.alive(), false); assert.equal(r.replies.at(-1).t, 'lost'); assert.equal(r.replies.at(-1).why, 'close'); assert.equal(r.c.ownerOf('t1'), null);
});

test('hub client: a text backlog over textMax terminates the socket and reconnects with a fresh base (text is never skipped)', async () => {
  const fh = await fhRun((ws, i) => { if (i === 1) { ws._socket.pause(); ws._socket.resume = () => ws._socket; } });
  const live = createHubClient({ dir: fh.dir, interactive: false, log: () => {}, timing: fastT });
  try {
    await live.listen(); await until(() => live.hub.state === 'connected', 4000, 'connected'); live.open('tab1'); live.update('tab1', { url: 'https://a.test/', title: 'A' });
    const big = 'x'.repeat(3800); for (let i = 0; i < 12000 && fh.got.filter(m => /"t":"auth"/.test(m)).length < 2; i++) { live.event('tab1', { type: 'console.log', message: big, ts: i }); if (i % 100 === 0) await sleep(2); }
        await until(() => msgsOf(fh).some(m => m.t === 'base' && m.n === 0), 8000, 'a fresh run and base on the second connection'); assert.equal(fh.got.filter(m => /"t":"auth"/.test(m)).length, 2);
  } finally { await live.close(); await fh.stop(); }
});

test('hub client: a frame over 256 KiB is sent at an empty buffer; a frame is not sent after its tab is blocked', () => clientWith(async (live, hub, dir) => {
  live.open('tab1'); live.update('tab1', { url: 'https://a.test/', title: 'A' }); const u = await fakeUi(hub, dir); await u.wait(m => m.t === 'snapshot');
  const t0 = live.castToken('tab1'); live.block('tab1', true, 'https://a.test/…'); live.frame('tab1', Buffer.alloc(10, 1), null, t0); await sleep(400);
  assert.equal(u.frames.length, 0, 'no frame of a blocked tab'); live.block('tab1', false, 'https://a.test/');
  live.frame('tab1', Buffer.alloc(300 * 1024, 7), null, live.castToken('tab1')); await until(() => u.frames.length === 1, 4000, 'large frame sent at an empty buffer'); stop(u);
}, { idleMs: 60000 }));

test('hub client: a fresh base after a 4010 holds 256 published tabs of 300, and leaves out the history of a blocked tab', async () => {
  const fh = await fhRun((ws, i) => { if (i === 1) setTimeout(() => ws.close(4010), 600); });
  const live = createHubClient({ dir: fh.dir, interactive: false, log: () => {}, timing: fastT });
  try {
    await live.listen(); await until(() => live.hub.state === 'connected', 4000, 'connected');
    for (let i = 0; i < 300; i++) { const id = 'tab' + (1000 + i); live.open(id); live.update(id, { url: 'https://a.test/' + i, title: 't' + i }); live.event(id, { type: 'console.log', message: 'row-' + id }); }
    live.open('tabB'); live.update('tabB', { url: 'https://b.test/', title: 'B' }); live.event('tabB', { type: 'console.log', message: SECRET }); live.closeTab('tab1000');
    await until(() => msgsOf(fh).filter(m => m.t === 'base').length >= 2, 6000, 'second base');
    const b2 = msgsOf(fh).filter(m => m.t === 'base')[1]; assert.ok(b2.tabs.length <= 256, 'published set capped: ' + b2.tabs.length); assert.ok(b2.tabs.length >= 250);
    for (const r of b2.events) assert.ok(b2.tabs.some(t => t.tabId === r.tabId), 'no history of an unpublished tab');
  } finally { await live.close(); await fh.stop(); }
});

test('hub client: the base leaves out the history of a blocked tab and shows it as blocked', async () => {
  const fh = await fhRun((ws, i) => { if (i === 1) setTimeout(() => ws.close(4010), 500); });
  const live = createHubClient({ dir: fh.dir, interactive: false, log: () => {}, timing: fastT });
  try {
    await live.listen(); await until(() => live.hub.state === 'connected', 4000, 'connected');
    live.open('tab1'); live.update('tab1', { url: 'https://a.test/', title: 'A' }); live.event('tab1', { type: 'console.log', message: SECRET });
    live.block('tab1', true, 'https://a.test/login…'); live.open('tab2'); live.update('tab2', { url: 'https://c.test/', title: 'C' }); live.event('tab2', { type: 'click', ts: 1 });
    await until(() => msgsOf(fh).filter(m => m.t === 'base').length >= 2, 6000, 'second base');
    const b2 = msgsOf(fh).filter(m => m.t === 'base')[1]; assert.ok(!JSON.stringify(b2).includes(SECRET), 'no history of a blocked tab');
    assert.equal(b2.tabs.find(t => t.tabId === 'tab1').status, 'blocked'); assert.ok(b2.events.some(r => r.tabId === 'tab2'));
  } finally { await live.close(); await fh.stop(); }
});

test('input: an up issued while its down is still in flight does not count; the round repeats until an up after the down settled is acked', () => spyCase(async ({ h, mouse, spy, log }) => {
  await h({ kind: 'prepare' }); const s0 = spy.sessions; spy.delays.push((m, a) => m === 'Input.dispatchMouseEvent' && a.type === 'mousePressed' && 400);
  const down = mouse('down'); await sleep(50); await h({ kind: 'release' }); await down; await sleep(100);
  const l = await log(); assert.equal(l.at(-1), 'mouseup:0', 'the page ends with the button up: ' + l.join()); assert.equal(h.state().buttons.size, 0); assert.equal(spy.sessions, s0, 'no recovery: the round waited for the down and repeated');
  assert.ok(spy.calls.filter(c => c[2] === 'mouseReleased').length >= 2, 'the up was sent again after the down settled');
}));

test('input: a rejected up aborts the round on that session and starts recovery on a new one', () => spyCase(async ({ h, mouse, spy, log }) => {
  await h({ kind: 'prepare' }); const s0 = spy.sessions; let n = 0; spy.rules.push((m, a) => m === 'Input.dispatchMouseEvent' && a.type === 'mouseReleased' && ++n === 1);
  await mouse('down'); await until(async () => (await log()).includes('mousedown:0'), 3000, 'down'); await h({ kind: 'release' });
  assert.equal(spy.sessions, s0 + 1, 'no more rounds on the rejecting session: recovery opened one new session'); assert.ok((await log()).includes('mouseup:0')); assert.equal(h.state().buttons.size, 0); assert.equal(h.state().unavailable, false);
}));

test('input: release waits for a slow down in flight; a wheel stopped by the release never sends its second step', () => spyCase(async ({ h, spy, view }) => {
  await h({ kind: 'prepare' }); spy.delays.push((m, a) => m === 'Input.dispatchMouseEvent' && a.type === 'mouseMoved' && 300);
  const w = h({ kind: 'wheel', x: 0.2, y: 0.2, seq: 1, dx: 0, dy: 50, view: view() }); await sleep(50); await h({ kind: 'release' }); await w;
  assert.ok(!spy.calls.some(c => c[2] === 'mouseWheel'), 'no wheel after the release: ' + spy.calls.map(c => c[2]).join());
}));

const defer = () => { let res; const p = new Promise(r => { res = r; }); return { p, res }; };
test('run-control: barriers of one tab never overlap; a take during a barrier is busy; a takeover replies busy at once', async () => {
  const r = ctlRig(); let running = 0, maxRun = 0; const gates = [];
  let prepares = 0; r.st.call = async (id, ev) => { if (ev.kind === 'prepare') { prepares++; return 'ok'; } running++; maxRun = Math.max(maxRun, running); const g = defer(); gates.push(g); await g.p; running--; return true; };
  await r.c.take(r.cn, { viewer: 'v1', rq: 1, tabId: 't1', ep: 0 }); r.replies.length = 0;
  const p1 = r.c.revoke('t1', 'a'); await sleep(20); r.c.revoke('t1', 'b'); await sleep(20); assert.equal(gates.length, 1, 'the second barrier waits for the first'); assert.equal(maxRun, 1);
  await r.c.take(r.cn, { viewer: 'v2', rq: 9, tabId: 't1', ep: 0 }); assert.equal(r.replies.at(-1).why, 'busy', 'take during a barrier'); assert.equal(prepares, 1, 'no session is prepared during a barrier'); gates[0].res(); await p1; await until(() => gates.length === 2, 2000, 'second barrier'); gates[1].res();
  // takeover: owner v3, v4 takes; busy comes only after the barrier ends
  const r2 = ctlRig(); const gs = []; r2.st.call = async (id, ev) => { if (ev.kind === 'prepare') return 'ok'; const g = defer(); gs.push(g); await g.p; return true; };
  await r2.c.take(r2.cn, { viewer: 'v3', rq: 1, tabId: 't1', ep: 0 }); r2.replies.length = 0; let done = false; const tk = r2.c.take(r2.cn, { viewer: 'v4', rq: 2, tabId: 't1', ep: 0 }).then(() => { done = true; });
  await sleep(50); assert.equal(done, true, 'busy comes as soon as the barrier starts'); assert.equal(r2.replies.at(-1).why, 'busy'); gs[0].res(); await tk;
});


// ---- B3 commit A: red tests for findings 1-17 ----------------------------------------------------------------------
test('b3 #1 tap: an event is dropped when ANOTHER frame is blocked, even if the cached rec.blocked still says open', () => tapCase(async ({ live, page }) => {
  PAGES['/ok-with-login-frame'] = html('<h1>top</h1><iframe id=f src="/login/in-frame"></iframe>');
  await page.goto(BASE + '/ok-with-login-frame'); await until(() => page.frames().some(f => f.url().includes('/login/')), 4000, 'login frame');
  await fire(page, { type: 'click', ts: 30, href: BASE + '/ok', at: Date.now() }); await fire(page, { type: 'click', ts: 31, href: BASE + '/ok', at: Date.now() }); await sleep(300);
  assert.equal(clicks(live, 30).length + clicks(live, 31).length, 0, 'nothing of a tab with a blocked frame');
}));

test('b3 #2 frame provenance: a screencast frame painted before its cast started is dropped; a fresh one passes', async () => {
  const live = stubLive(), ctx = await browser.newContext(), sess = []; const orig = ctx.newCDPSession.bind(ctx); ctx.newCDPSession = async p => { const s = await orig(p); sess.push(s); return s; };
  const att = await attachLive(ctx, { live, fallbackShots: false }); const page = await ctx.newPage();
  try {
    await page.goto(BASE + '/ok'); await att.ready(page); await until(() => live.frames.length > 0, 6000, 'a frame'); await sleep(250);
    const s = sess.find(x => x.listenerCount('Page.screencastFrame') > 0); assert.ok(s, 'the screencast session');
    const n0 = live.frames.length, jpg = Buffer.alloc(20, 7).toString('base64'), md = ts => ({ sessionId: 1, data: jpg, metadata: { timestamp: ts, deviceWidth: 10, deviceHeight: 10 } });
    for (let k = 0; k < 20; k++) { s.emit('Page.screencastFrame', md((Date.now() - 600000) / 1000)); await sleep(30); } // repeated: some pass the 10 fps limit
     assert.ok(!live.frames.some(f => f.b && Buffer.from(f.b).equals(Buffer.alloc(20, 7))), 'a late frame of a retired cast is dropped');
    await until(() => { s.emit('Page.screencastFrame', md(Date.now() / 1000 + 1)); return live.frames.some(f => f.b && Buffer.from(f.b).equals(Buffer.alloc(20, 7))); }, 3000, 'a fresh frame passes'); void n0;
  } finally { await att.detach(); await ctx.close(); }
});

test('b3 #3 sync frames: many big frames never push bufferedAmount past the text budget; sync-end arrives; the run stays connected', () => clientWith(async (live, hub, dir) => {
  for (let i = 0; i < 40; i++) { const id = 'tab' + (i + 1); live.open(id); live.update(id, { url: 'https://a.test/' + i, title: 't' + i }); live.frame(id, Buffer.alloc(100 * 1024, i), null, live.castToken(id)); }
  await sleep(200); const cn = live._test.lastConn(); let peak = 0; const send = cn.ws.send.bind(cn.ws); cn.ws.send = (...a) => { const r = send(...a); peak = Math.max(peak, cn.ws.bufferedAmount); return r; };
  const u = await fakeUi(hub, dir); await u.wait(m => m.t === 'snapshot'); await sleep(500);
  assert.ok(peak <= 256 * 1024 + 128 * 1024, 'peak ' + peak); assert.equal(live.hub.state, 'connected'); stop(u);
}, { idleMs: 60000 }, { _test: { keepConn: true } }));

test('b3 r2 #10 sync budget: one frame that fits is sent, the next is skipped, sync-end arrives, a follow-up request succeeds', async () => {
  let fake = 0, on = false, bins = 0, ends = 0;
  await clientWith(async (live, hub, dir) => {
    for (const id of ['tab1', 'tab2']) { live.open(id); live.update(id, { url: 'https://a.test/' + id, title: id }); live.frame(id, Buffer.alloc(100 * 1024, 5), null, live.castToken(id)); }
    await sleep(300); const cn = live._test.lastConn(); const send = cn.ws.send.bind(cn.ws);
    cn.ws.send = (d, ...a) => { if (on) { if (typeof d === 'string' ? d.includes('"sync-end"') : false) ends++; else if (typeof d !== 'string') { bins++; fake += d.length; } } return send(d, ...a); };
    fake = 120 * 1024; on = true;
    const u = await fakeUi(hub, dir); await u.wait(m => m.t === 'snapshot'); await until(() => ends >= 1, 3000, 'sync-end');
    assert.equal(bins, 1, 'one frame fits the 256 KiB budget, the second is skipped'); assert.equal(live.hub.state, 'connected');
    on = false; fake = 0; const u2 = await fakeUi(hub, dir); await u2.wait(m => m.t === 'snapshot', 'a follow-up request is answered'); stop(u, u2);
  }, { idleMs: 60000 }, { _test: { keepConn: true, buffered: () => fake } });
});

test('b3 #4 ids: literal and generated tab and window ids never collide, in both insertion orders', async () => {
  for (const order of [['tab1', 'a b'], ['a b', 'tab1']]) await clientWith(async (live, hub, dir) => {
    for (const id of order) { live.open(id, { win: id }); live.update(id, { url: 'https://a.test/' + id.length, title: id }); }
    const g = live.newTabId(); live.open(g); live.update(g, { url: 'https://a.test/g', title: 'g' });
    const u = await fakeUi(hub, dir); await u.wait(m => m.t === 'snapshot'); const ids = u.of('snapshot')[0].tabs.map(t => t.tabId);
    assert.equal(new Set(ids).size, 3, order.join('|') + ' -> ' + ids.join(',')); const wins = u.of('snapshot')[0].tabs.map(t => t.win); assert.equal(new Set(wins).size, 3, 'windows ' + wins.join(',')); stop(u);
  }, { idleMs: 60000 });
});

test('b3 #5 history: a 3000 x 3-byte-char row never reaches a snapshot, on the delta and the snapshot path', () => clientWith(async (live, hub, dir) => {
  live.open('tab1'); live.update('tab1', { url: 'https://a.test/', title: 'A' }); live.event('tab1', { type: 'console.log', message: '€'.repeat(3000) }); live.event('tab1', { type: 'click', ts: 2 });
  const u = await fakeUi(hub, dir); await u.wait(m => m.t === 'snapshot'); const ev = u.of('snapshot')[0].events;
  assert.ok(!JSON.stringify(ev).includes('€€€'), 'no oversized row'); assert.ok(ev.some(e => e.ev?.ts === 2), 'the small row stays'); assert.equal(hub.stats.runErrors, 0); stop(u);
}, { idleMs: 60000 }));

test('b3 #8 the first input session is bounded: a slow session fails the take unavailable, the next take works', async () => {
  const live = stubLive(), ctx = await browser.newContext(), att = await attachLive(ctx, { live, fallbackShots: false }), page = await ctx.newPage();
  try {
    await page.goto(BASE + '/input'); await att.ready(page); await until(() => live.frames.at(-1)?.v, 6000, 'frame'); const h = [...live.handlers.values()].at(-1);
    const orig = ctx.newCDPSession.bind(ctx); ctx.newCDPSession = async p => { await sleep(3500); return orig(p); };
    const t0 = Date.now(); assert.equal(await h({ kind: 'prepare' }), 'unavailable'); assert.ok(Date.now() - t0 < 3300, 'bounded at 2 s: ' + (Date.now() - t0));
    ctx.newCDPSession = orig; await sleep(2000); assert.equal(await h({ kind: 'prepare' }), 'ok', 'no permanent busy');
  } finally { await att.detach(); await ctx.close(); }
});

test('b3 #9 close: a take while closing and a prepare pending when close starts grant nothing', async () => {
  const r = ctlRig(); r.setDown(true); await r.c.take(r.cn, { viewer: 'v1', rq: 1, tabId: 't1', ep: 0 }); assert.equal(r.replies[0].ok, false); assert.equal(r.c.ownerOf('t1'), null);
  const q = ctlRig(); const g = defer(); q.st.call = async (id, ev) => { if (ev.kind === 'prepare') { await g.p; return 'ok'; } return true; };
  const tk = q.c.take(q.cn, { viewer: 'v1', rq: 1, tabId: 't1', ep: 0 }); await sleep(20); q.setDown(true); const rv = q.c.revokeAll('close'); g.res(); await tk; await rv;
  assert.equal(q.replies.find(m => m.t === 'took').ok, false, 'no grant'); assert.equal(q.c.ownerOf('t1'), null);
});

test('b3 r3 #6a close sweep: a prepare that settled during the first sweep is still followed by a second sweep', async () => {
  const q = ctlRig(); const g = defer(); let sweeps = 0; q.st.call = async (id, ev) => { if (ev.kind === 'prepare') { await g.p; return 'ok'; } return true; };
  const tk = q.c.take(q.cn, { viewer: 'v1', rq: 1, tabId: 't1', ep: 0 }); await sleep(20); q.setDown(true);
  q.st.hasHandler = () => { if (++sweeps === 1) g.res(); return true; }; // the prepare settles inside the first sweep
  await q.c.revokeAll('close'); await tk; assert.equal(sweeps, 2, 'the second sweep ran for the prepare pending at entry');
});

test('b3 r3 #6b close sweep: a second sweep slower than the outer deadline reports timeout and revokeAll ends inside the deadline', async () => {
  const q = ctlRig(); const g = defer(); let sweeps = 0; q.st.call = async (id, ev) => { if (ev.kind === 'prepare') { await g.p; return 'ok'; } await sleep(3000); return true; };
  const tk = q.c.take(q.cn, { viewer: 'v1', rq: 1, tabId: 't1', ep: 0 }); await sleep(20); q.setDown(true);
  q.st.hasHandler = () => { if (++sweeps === 1) g.res(); return true; };
  const t0 = Date.now(); const r = await q.c.revokeAll('close', 400); await tk; assert.equal(r, 'timeout'); assert.ok(Date.now() - t0 < 700, 'inside the outer deadline: ' + (Date.now() - t0));
});

test('b3 #10 the revocation audit reaches the log even when the connection is gone; a takeover is busy at once', async () => {
  const r = ctlRig(); await r.c.take(r.cn, { viewer: 'v1', rq: 1, tabId: 't1', ep: 0 }); r.drop(); await r.c.revoke('t1', 'loss');
  assert.ok(r.events.some(e => e.type === 'node:input' && e.kind === 'release'), 'audit written: ' + JSON.stringify(r.events));
});

test('b3 #11 loss clears every frame reference of the connection', () => clientWith(async live => {
  live.open('tab1'); live.update('tab1', { url: 'https://a.test/', title: 'A' }); live.frame('tab1', Buffer.alloc(1000, 1), null, live.castToken('tab1')); await sleep(100);
  const cn = live._test.lastConn(), tok = live.castToken('tab1'); assert.ok(cn.last.size > 0, 'a last frame is kept'); assert.equal(typeof tok?.conn, 'number', 'a token holds a connection id, not the connection'); cn.ws.terminate(); await until(() => cn.lost, 3000, 'lost'); assert.equal(cn.last.size, 0, 'no jpeg survives the loss');
}, { idleMs: 60000 }, { _test: { keepConn: true } }));

test('b3 #12 closeLog: a stream that never closes is destroyed after 2 s; later lines never reopen the log', async () => {
  const dir = hubDir(), f = path.join(dir, 'x.jsonl'), orig = fs.createWriteStream; let made = 0, destroyed = false;
  fs.createWriteStream = () => { made++; const e = new EventEmitter(); e.write = () => true; e.end = () => {}; e.destroy = () => { destroyed = true; e.destroyed = true; }; e.destroyed = false; return e; };
  try {
    const st = createRunState({ runId: 'r', label: 'l', logFile: f, interactive: false, stats: {}, hooks: { closed: () => false, send() {}, sendFrame() {}, dropPending() {}, releaseOwner() {} } });
    st.event('t', { type: 'x' }); const t0 = Date.now(); await st.closeLog(); const dt = Date.now() - t0; assert.ok(dt >= 1800 && dt < 3500, 'waited ' + dt); assert.ok(destroyed, 'destroyed');
    st.event('t', { type: 'y' }); assert.equal(made, 1, 'never reopened');
  } finally { fs.createWriteStream = orig; fs.rmSync(dir, { recursive: true, force: true }); }
});

test('b3 #13 stopped.json: a marker with an extra-key entry is replaced by a valid one at the next stop', () => hubWith(async (hub, dir) => {
  writePrivateJson(path.join(dir, 'stopped.json'), { list: [{ generation: 'a'.repeat(32), ts: 1, extra: 1 }] });
  const k = await connectHub({ dir, role: 'ctl', path: '/ctl' }); k.ws.send('{"t":"stop","reason":"cli"}'); await hub.closed;
  assert.ok(readStopped(dir).has(hub.generation), 'the new marker is valid and readable'); assert.ok(!readStopped(dir).has('a'.repeat(32)));
}, { idleMs: 60000, closeGraceMs: 300 }));

test('b3 #14 adoption: a bye stop in the same read as the proof goes log-only with no reconnect', async () => {
  const fh = await fhRun(ws => { ws.send('{"t":"bye","reason":"stop"}'); }); // no marker: only the bye stop can stop this run
  const live = createHubClient({ dir: fh.dir, interactive: false, log: () => {}, timing: { ...fastT, rejoinMs: 60000 } });
  try { await live.listen(); await until(() => live.hub.state === 'log-only', 4000, 'log-only'); await sleep(300); assert.equal(msgsOf(fh).filter(m => m.t === 'run').length, 1, 'no second connection'); }
  finally { await live.close(); await fh.stop(); }
});

test('b3 #15 connectHub: a pre-aborted signal rejects before any socket; the abort listener is gone after every terminal path', async () => {
  let conns = 0; const fh = await fhRun(() => {}); fh.wss.on('connection', () => { conns++; });
  try {
    const ac = new AbortController(); ac.abort(); await assert.rejects(connectHub({ dir: fh.dir, role: 'run', path: '/run', signal: ac.signal }), /hub absent/); await sleep(100); assert.equal(conns, 0, 'no socket');
    const ok = new AbortController(); const c = await connectHub({ dir: fh.dir, role: 'run', path: '/run', signal: ok.signal }); assert.equal(getEventListeners(ok.signal, 'abort').length, 0, 'success path'); c.ws.terminate();
    const bad = await fakeHub(ws => hello(ws, 'd'.repeat(32))); const ac2 = new AbortController(); await assert.rejects(connectHub({ dir: bad.dir, role: 'run', path: '/run', signal: ac2.signal })); assert.equal(getEventListeners(ac2.signal, 'abort').length, 0, 'failure path'); await bad.stop();
  } finally { await fh.stop(); }
});

test('b3 #16 retry: abort listeners do not pile up over many reconnects', async () => {
  const fh = await fhRun(ws => setTimeout(() => ws.terminate(), 20)); const live = createHubClient({ dir: fh.dir, interactive: false, log: () => {}, timing: fastT });
  try { await live.listen(); await until(() => msgsOf(fh).filter(m => m.t === 'run').length >= 8, 8000, 'eight connections'); assert.ok(live._test.abortListeners() <= 3, 'listeners ' + live._test.abortListeners()); assert.ok(live._test.timers() <= 3, 'timers ' + live._test.timers()); }
  finally { await live.close(); await fh.stop(); }
});

test('b3 #17 frame() works without a token for a synchronous producer', () => clientWith(async (live, hub, dir) => {
  live.open('tab1'); live.update('tab1', { url: 'https://a.test/', title: 'A' }); const u = await fakeUi(hub, dir); await u.wait(m => m.t === 'snapshot');
  live.frame('tab1', Buffer.alloc(10, 1), null); await until(() => u.frames.length === 1, 3000, 'a frame without a token'); stop(u);
}, { idleMs: 60000 }));


// ---- B3 commit B: precedence, demo stop, hub gaps ---------------------------------------------------------------------
const withEnv = async (env, fn) => { const keys = ['E2EBOT', 'CI', 'E2EBOT_UI', 'E2EBOT_OPEN'], old = Object.fromEntries(keys.map(k => [k, process.env[k]]));
  for (const k of keys) delete process.env[k]; Object.assign(process.env, env); try { return await fn(); } finally { for (const k of keys) { if (old[k] === undefined) delete process.env[k]; else process.env[k] = old[k]; } } };
const fixtureOn = (opt, env) => withEnv(env, async () => { let on = null; await e2eFixtures.e2ebotLive[0]({ e2ebot: { ui: false, open: false, ...opt } }, async v => { on = v !== null; return undefined; }, { parallelIndex: 0 }); return on; });
// The fixture outcome without forcing `ui: false`: 'off' (no fixture), 'log-only' (JSONL only) or 'stream' (connected to the hub).
const fixtureOutcome = async (opt, env) => { const fh = await fhRun(() => {}); const keep = { S: process.env.E2EBOT_STATE_DIR }; let out = null;
  process.env.E2EBOT_STATE_DIR = fh.dir;
  try {
    await withEnv(env, () => e2eFixtures.e2ebotLive[0]({ e2ebot: { open: false, ...opt } }, async v => { if (v === null) { out = 'off'; return undefined; } await sleep(300); out = v.live.hub.state === 'connected' ? 'stream' : v.live.hub.state; return undefined; }, { parallelIndex: 0 }));
  } finally { for (const [k, v] of [['E2EBOT_STATE_DIR', keep.S]]) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } await fh.stop(); }
  return out; };
test('b3 #18 fixture rules: enabled:false wins over E2EBOT=1; E2EBOT=0 off; under CI only E2EBOT=1 or E2EBOT_UI=1 enable it (E2EBOT_OPEN only picks the UI of an enabled run)', async () => {
  assert.equal(await fixtureOn({ enabled: false }, { E2EBOT: '1' }), false, 'enabled:false beats E2EBOT=1');
  assert.equal(await fixtureOn({}, { E2EBOT: '1' }), true); assert.equal(await fixtureOn({}, { E2EBOT: '0' }), false); assert.equal(await fixtureOn({}, {}), true);
  assert.equal(await fixtureOn({}, { CI: '1', E2EBOT: '1' }), true, 'E2EBOT=1 under CI');
  assert.equal(await fixtureOn({}, { CI: '1', E2EBOT_UI: '1' }), true);
  assert.equal(await fixtureOutcome({}, { CI: '1' }), 'off', 'CI alone: off');
  assert.equal(await fixtureOutcome({}, { CI: '1', E2EBOT_OPEN: '1' }), 'off', 'CI + E2EBOT_OPEN=1 does not enable the fixture');
  assert.equal(await fixtureOutcome({}, { CI: '1', E2EBOT: '1' }), 'log-only', 'CI + E2EBOT=1: enabled, JSONL only');
  assert.equal(await fixtureOutcome({}, { CI: '1', E2EBOT: '1', E2EBOT_OPEN: '1' }), 'stream', 'CI + E2EBOT=1 + E2EBOT_OPEN=1: streams');
  assert.equal(await fixtureOutcome({}, { CI: '1', E2EBOT_UI: '1' }), 'stream', 'CI + E2EBOT_UI=1: streams');
  assert.equal(await fixtureOutcome({}, { E2EBOT_UI: '0' }), 'log-only', 'E2EBOT_UI=0: JSONL only');
});

test('b3 #19 demo: a stop (log-only) during the human-check setup aborts the wait and disposes the listener and the page', async () => {
  await demoMod.start(); const cbs = new Set(); let closed = 0; let state = 'connected';
  const live = { transport: 'hub', hub: { get state() { return state; } }, onState: cb => { cbs.add(cb); return () => cbs.delete(cb); } };
  const mkPage = () => { const pg = new Proxy({}, { get: (_, k) => {
    if (k === 'isClosed') return () => false; if (k === 'close') return async () => { closed++; };
    if (k === 'locator') return () => ({ waitFor: () => new Promise(() => {}) }); // never resolves: only the stop ends the wait
    if (k === 'fill') return async sel => { if (sel === '#name') { state = 'log-only'; for (const cb of [...cbs]) cb('log-only'); } };
    if (k === 'keyboard') return { type: async () => {} }; if (k === 'then') return undefined; return async () => {}; } }); return pg; };
  const ctx = { newPage: async () => mkPage(), browser: () => ({ isConnected: () => true }) }; const lines = [];
  try {
    const t0 = Date.now(); await demoMod.scenario(ctx, { durationMs: 0, interactive: true, live, firstPage: mkPage(), log: l => lines.push(l) });
    assert.ok(Date.now() - t0 < 60000, 'did not wait 5 min'); assert.ok(lines.some(l => /human check skipped/.test(l)), lines.join('|')); assert.equal(cbs.size, 0, 'listener disposed'); assert.ok(closed >= 1, 'the losing wait ended with its page');
  } finally { await demoMod.stop(); }
});

test('b3 known gaps: two concurrent starters (one wins); --replaces of a stopped generation exits 76; stopped.json keeps 16 entries in order', async () => {
  const dir = hubDir(); try {
    const rs = await Promise.allSettled([startHub({ dir, port: 0 }), startHub({ dir, port: 0 })]);
    assert.deepEqual(rs.map(r => r.status).sort(), ['fulfilled', 'rejected']); assert.ok(rs.find(r => r.status === 'rejected').reason instanceof HubBusyError);
    const hub = rs.find(r => r.status === 'fulfilled').value; const gens = Array.from({ length: 16 }, (_, i) => String(i).padStart(2, '0').repeat(16));
    writePrivateJson(path.join(dir, 'stopped.json'), { list: gens.map((g, i) => ({ generation: g, ts: i + 1 })) });
    const k = await connectHub({ dir, role: 'ctl', path: '/ctl' }); k.ws.send('{"t":"stop","reason":"cli"}'); await hub.closed;
    const list = readPrivateJson(path.join(dir, 'stopped.json'), 4096, { private: true }).list; assert.equal(list.length, 16, 'capped at 16'); assert.deepEqual(list.map(e => e.generation), [...gens.slice(1), hub.generation], 'oldest dropped, order kept');
    await assert.rejects(startHub({ dir, port: 0, replaces: hub.generation }), /stopped on purpose/);
    const r = await exec([BIN, '__hub-serve', '--state-dir', dir, '--replaces', hub.generation], { env: { E2EBOT_HUB_PORT: '0' } }); assert.equal(r.status, 76, r.stderr);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('b3 known gaps: an over-budget hello, delta or base ends the run socket with 4413 (the hub stays up)', () => relayHub(async (hub, dir) => {
  const big = 'x'.repeat(17 * 1024);
  const hello = await fakeRun(hub, dir, { hello: false }); hello.send({ t: 'run', runId: hello.runId, label: 'y'.repeat(300), interactive: true });
  assert.equal(await within(hello.closed, 3000, 'hello over budget'), 4413);
  const delta = await fakeRun(hub, dir); await until(() => true, 10, ''); delta.delta({ t: 'event', tabId: 't1', ep: 0, ev: { type: 'x', big } });
  assert.equal(await within(delta.closed, 3000, 'delta over budget'), 4413);
  const base = await fakeRun(hub, dir, { hello: false }); base.send({ t: 'run', runId: base.runId, label: 'b', interactive: true });
  base.send({ t: 'base', n: 0, tabs: [], events: Array.from({ length: 301 }, () => ({ type: 'x' })) });
  assert.equal(await within(base.closed, 3000, 'base over budget'), 4413);
  const ok = await fakeRun(hub, dir); ok.tab('t1'); await sleep(100); assert.equal(ok.ws.readyState, WebSocket.OPEN, 'a fresh run still connects');
  ok.ws.close();
}, {}));

// A spawn that starts the hub in this process (the real code, no child process). A start that loses the lock exits 75 like `__hub-serve`.
const inProcSpawn = (dir, hubs) => () => { const p = fakeProc(); startHub({ dir, port: 0 }).then(h => hubs.push(h), e => setTimeout(() => p.emit('exit', e instanceof HubBusyError ? 75 : 1), 0)); return p; };

test('b3 r2 #12a initial discovery: a dead hub\'s stale ui.json is skipped, a new hub is started and the run connects to it (no wait for the dead one)', async () => {
  const dir = hubDir(), hubs = []; let live;
  try {
    fs.writeFileSync(path.join(dir, 'ui.json'), JSON.stringify({ app: 'e2ebot-hub', pid: 99999999, port: 4000, key: 'A'.repeat(43), version: '1', proto: 1, generation: 'd'.repeat(32) }), { mode: 0o600 });
    let spawns = 0; const sp = inProcSpawn(dir, hubs);
    live = createHubClient({ dir, runId: 'cl-' + (++fakeN), interactive: true, log: () => {}, timing: fastT, _spawn: () => { spawns++; return sp(); } });
    await live.listen(); await until(() => live.hub.state === 'connected', 8000, 'connected to a new hub');
    assert.equal(spawns, 1); assert.equal(hubs.length, 1); assert.notEqual(hubs[0].generation, 'd'.repeat(32)); assert.equal(readHubInfo(dir).generation, hubs[0].generation);
  } finally { await live?.close(); for (const h of hubs) await h.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('b3 r2 #12b two runs racing to start the hub: one hub wins, the loser adopts it, both runs are listed', async () => {
  const dir = hubDir(), hubs = []; const lives = [];
  try {
    const sp = inProcSpawn(dir, hubs);
    for (let i = 0; i < 2; i++) { const l = createHubClient({ dir, runId: 'race-' + i + '-' + (++fakeN), interactive: true, log: () => {}, timing: fastT, _spawn: sp }); lives.push(l); }
    await Promise.all(lives.map(l => l.listen())); await until(() => lives.every(l => l.hub.state === 'connected'), 10000, 'both connected');
    assert.equal(hubs.length, 1, 'exactly one hub was started');
    for (const [i, l] of lives.entries()) { l.open('t' + i); l.update('t' + i, { url: 'https://a.test/' + i, title: 'r' + i }); }
    const u = await fakeUi(hubs[0], dir); await until(() => u.of('runs')[0]?.list.length === 2 || u.of('run-added').length >= 1, 5000, 'two runs listed'); await sleep(300);
    const seenRuns = new Set([...(u.of('runs')[0]?.list ?? []).map(r => r.run), ...u.of('run-added').map(m => m.run)]); assert.equal(seenRuns.size, 2); stop(u);
  } finally { for (const l of lives) await l.close(); for (const h of hubs) await h.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('b3 r2 #12c over-budget by ENCODED bytes: a hello, a delta and a base under the label and row-count caps but over the byte cap end the run socket with 4413', () => relayHub(async (hub, dir) => {
  const wide = 'é'.repeat(5000); // 5000 chars, 10000 bytes
  const hello = await fakeRun(hub, dir, { hello: false }); hello.send({ t: 'run', runId: hello.runId, label: '€'.repeat(100), interactive: true, pad: wide });
  assert.equal(await within(hello.closed, 3000, 'hello'), 4413, 'hello');
  const delta = await fakeRun(hub, dir); delta.delta({ t: 'event', tabId: 't1', ep: 0, ev: { type: 'x', big: wide + wide } });
  assert.equal(await within(delta.closed, 3000, 'delta'), 4413, 'delta');
  const base = await fakeRun(hub, dir, { hello: false }); base.send({ t: 'run', runId: base.runId, label: 'b', interactive: true });
  base.send({ t: 'base', n: 0, tabs: [], events: Array.from({ length: 3 }, () => ({ type: 'x', big: '€'.repeat(500000) })) });
  assert.equal(await within(base.closed, 5000, 'base'), 4413, 'base');
}, {}));

test('b3 r2 #12d --replaces: a child that must replace a generation stopped on purpose is refused when its marker was repaired (unreadable stopped.json is rewritten with the stop)', async () => {
  const dir = hubDir(); try {
    const hub = await startHub({ dir, port: 0 }); const gen = hub.generation; fs.writeFileSync(path.join(dir, 'stopped.json'), '{ not json', { mode: 0o600 });
    const k = await connectHub({ dir, role: 'ctl', path: '/ctl' }); k.ws.send('{"t":"stop","reason":"cli"}'); await hub.closed;
    const list = readPrivateJson(path.join(dir, 'stopped.json'), 4096, { private: true }).list; assert.ok(list.some(e => e.generation === gen), 'the repaired marker names the stopped generation');
    const r = await exec([BIN, '__hub-serve', '--state-dir', dir, '--replaces', gen], { env: { E2EBOT_HUB_PORT: '0' } }); assert.equal(r.status, 76, r.stderr);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

// ---- B3 round 3 gap tests (items of the second review that had no test) ------------------------------------------------
test('b3 r3 #8a hub mode: tabIdOf names the id the hub shows, and a real window.open popup carries its opener as that id', () => clientWith(async (live, hub, dir) => {
  const ctx = await browser.newContext(), att = await attachLive(ctx, { live, fallbackShots: false });
  try {
    const p1 = await ctx.newPage(); await p1.goto(BASE + '/ok'); const a = att.tabIdOf(p1);
    const [pop] = await Promise.all([ctx.waitForEvent('page'), p1.evaluate(u => { window.open(u); }, BASE + '/ok')]); await pop.waitForLoadState(); const c = att.tabIdOf(pop);
    assert.ok(a && c && a !== c, 'ids ' + a + ' ' + c);
    const u = await fakeUi(hub, dir); await u.wait(m => m.t === 'snapshot' && m.tabs.some(t => t.tabId === c && t.opener)); const snap = u.of('snapshot').at(-1);
    assert.equal(snap.tabs.find(t => t.tabId === c).opener, a, 'the popup names its opener by the mapped id'); assert.ok(snap.tabs.some(t => t.tabId === a), 'the opener is a tab of the hub'); stop(u);
  } finally { await att.detach(); await ctx.close(); }
}, { idleMs: 60000 }));

let full8b = false;
test('b3 r3 #8b graceful close with a pending frame: pending bytes 0 and the caches are empty', () => relayHub(async (hub, dir) => {
  const r = await fakeRun(hub, dir, { tabs: [tabRec('t1')] }); const u = await liveUi(hub, dir, r); full8b = true; // the viewer socket is full: the frame stays pending
  try { r.bin(wireFrame(1, 0, 1, 1, 0, 't1', 100)); await until(() => hub.stats.pendingBytes > 0, 2000, 'a pending frame'); await hub.close(); assert.equal(hub.stats.pendingBytes, 0, 'no pending bytes after the graceful close'); assert.equal(u.frames.length, 0, 'the pending frame was never flushed'); }
  finally { full8b = false; stop(r, u); }
}, { flushMs: 50, _test: { buffered: () => (full8b ? 1 << 20 : 0) } }));

test('b3 r3 #8c sync slot limit 1: the follow-up sync after sync-end goes out only because the slot was retired', () => relayHub(async (hub, dir) => {
  const r = await fakeRun(hub, dir, { tabs: [tabRec('t1')] }); const a = await fakeUi(hub, dir); await until(() => r.sids.length === 1, 3000, 'first sync');
  const b = await fakeUi(hub, dir); await sleep(150); assert.equal(r.sids.length, 1, 'the slot is taken');
  r.send({ t: 'snapshot', sid: r.sids[0], n: r.n, tabs: [], events: [] }); r.send({ t: 'sync-end', sid: r.sids[0] });
  await until(() => r.sids.length === 2, 3000, 'the follow-up goes out after the retire'); assert.equal(hub.stats.syncs, 2); stop(a, b, r);
}, { syncSlots: 1, syncMs: 60000 }));

test('b3 r3 #8d the hub accepts the sync-end sid (hub side): the sync is retired and the run stays up', () => relayHub(async (hub, dir) => {
  const r = await fakeRun(hub, dir, { tabs: [tabRec('t1')] }); const u = await fakeUi(hub, dir); await until(() => r.sids.length === 1, 3000, 'sync');
  r.send({ t: 'snapshot', sid: r.sids[0], n: r.n, tabs: [], events: [] }); await u.wait(m => m.t === 'snapshot'); r.send({ t: 'sync-end', sid: r.sids[0] });
  await sleep(200); assert.equal(hub.stats.syncDrops, 0, 'the sid was known to the hub'); assert.equal(r.ws.readyState, WebSocket.OPEN, 'the run stays up'); r.send({ t: 'sync-end', sid: r.sids[0] }); await until(() => hub.stats.syncDrops === 1, 2000, 'a repeated sid is a counted drop'); stop(u, r);
}, { syncMs: 60000 }));

test('b3 r3 #8e a stopped.json with an extra key is repaired at the stop: the marker names the generation and --replaces exits 76', async () => {
  const dir = hubDir(); try {
    const hub = await startHub({ dir, port: 0 }); const gen = hub.generation; writePrivateJson(path.join(dir, 'stopped.json'), { list: [], extra: 1 });
    const k = await connectHub({ dir, role: 'ctl', path: '/ctl' }); k.ws.send('{"t":"stop","reason":"cli"}'); await hub.closed;
    assert.ok(readStopped(dir).has(gen), 'the marker names the stopped generation');
    const r = await exec([BIN, '__hub-serve', '--state-dir', dir, '--replaces', gen], { env: { E2EBOT_HUB_PORT: '0' }, timeout: 15000 }); assert.equal(r.status, 76, 'status ' + r.status + ' ' + r.stderr);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('b3 r3 #8f starter race: two runs with no hub give two spawn attempts and one hub; the loser exits 75', async () => {
  const dir = hubDir(); let hub; const procs = [];
  try {
    const spawns = []; const sp = () => { spawns.push(Date.now()); const p = spawn(process.execPath, [BIN, '__hub-serve', '--state-dir', dir], { env: { ...process.env, E2EBOT_HUB_PORT: '0' }, stdio: 'ignore', detached: true }); procs.push(p); p.unref(); return p; };
    const exits = []; const mk = id => createHubClient({ dir, runId: id, interactive: false, log: () => {}, timing: fastT, _spawn: () => { const p = sp(); p.on('exit', c => exits.push(c)); return p; } });
    const a = mk('race-a'), b = mk('race-b'); await Promise.all([a.listen(), b.listen()]);
    await until(() => a.hub.state === 'connected' && b.hub.state === 'connected', 15000, 'both connected'); await until(() => exits.length >= spawns.length - 1, 5000, 'losers exited');
    assert.equal(spawns.length, 2, 'two spawn attempts'); assert.deepEqual(exits, [75], 'the loser exits 75'); assert.ok(readHubInfo(dir)?.pid, 'one hub'); await a.close(); await b.close();
    hub = readHubInfo(dir);
  } finally { for (const p of procs) { try { process.kill(-p.pid, 'SIGTERM'); } catch { try { p.kill('SIGTERM'); } catch {} } } await sleep(300); try { const i = readHubInfo(dir) ?? hub; if (i?.pid) process.kill(i.pid, 'SIGKILL'); } catch {} fs.rmSync(dir, { recursive: true, force: true }); }
});

test('b3 r3 #8g byte caps: valid fields and a label under 256 bytes that exceed only the encoded byte cap end the run with 4413', () => relayHub(async (hub, dir) => {
  const label = '€'.repeat(100); assert.ok(label.length < 256 && Buffer.byteLength(label) > 256, 'under the character cap, over the byte cap'); // 100 chars, 300 bytes
  const r = await fakeRun(hub, dir, { hello: false }); r.send({ t: 'run', runId: r.runId, label, interactive: true });
  assert.equal(await within(r.closed, 3000, 'label byte cap'), 4413); assert.ok(hub.stats.runErrors >= 0);
}));

// ---- discriminating tests: each one is red when its guard is removed (see the commit message for the mutations) --------
test('guard 1 tap: ONLY the delivery-time framesBlocked() stops an allowed iframe event while another frame is blocked and rec.blocked is stale; the boundary at == unblockedAt is dropped', async () => {
  const live = stubLive(), ctx = await browser.newContext(), T = {}, att = await attachLive(ctx, { live, block: ['/login'], fallbackShots: false, _test: T });
  const page = await ctx.newPage(); const ev = (ts, at = Date.now()) => ({ type: 'click', ts, href: BASE + '/ok', at });
  PAGES['/two-frames'] = html('<h1>top</h1><iframe src="/ok"></iframe><iframe src="/login/in-frame"></iframe>');
  PAGES['/ok-frames'] = html('<h1>top</h1><iframe src="/ok"></iframe>');
  const inOk = () => page.frames().find(f => f.url().endsWith('/ok')), tap = (f, x) => f.evaluate(y => window.__e2eTap(y), x);
  try {
    await page.goto(BASE + '/two-frames'); await att.ready(page); await until(() => live.blocks.at(-1) === true, 4000, 'blocked by the second frame'); await sleep(500);
    const rec = T.rec(page); assert.ok(rec, 'the tab record');
    for (let k = 0; k < 3; k++) { rec.blocked = false; await tap(inOk(), ev(40 + k)); await sleep(100); } // the cached state is stale (open) before each delivery
    for (let k = 0; k < 3; k++) assert.equal(clicks(live, 40 + k).length, 0, 'dropped by the full check at delivery: ' + k);
    // positive control: the same event from the same allowed iframe passes once no frame is blocked
    await page.goto(BASE + '/ok-frames'); await until(() => live.blocks.at(-1) === false, 4000, 'unblocked'); await sleep(300);
    await tap(inOk(), ev(50)); await until(() => clicks(live, 50).length === 1, 3000, 'positive control passes');
    // boundary: at == unblockedAt is dropped, at == unblockedAt + 1 passes
    const u = Date.now() - 500; rec.unblockedAt = u; await tap(inOk(), ev(51, u)); await tap(inOk(), ev(52, u + 1)); await until(() => clicks(live, 52).length === 1, 3000, 'u + 1 passes');
    assert.equal(clicks(live, 51).length, 0, 'at == unblockedAt dropped');
  } finally { await att.detach(); await ctx.close(); }
});

test('guard 5 cast restart: a held frame of the old cast, delivered through the real CDP callback after a real block/unblock restart, is dropped; a fresh frame passes', async () => {
  const live = stubLive(), ctx = await browser.newContext(), sess = []; const orig = ctx.newCDPSession.bind(ctx); ctx.newCDPSession = async p => { const s = await orig(p); sess.push(s); return s; };
  const att = await attachLive(ctx, { live, block: ['/login'], fallbackShots: false }); const page = await ctx.newPage();
  try {
    await page.goto(BASE + '/ok'); await att.ready(page); await until(() => live.frames.length > 0, 6000, 'cast 1 frame'); await sleep(250);
    const s = sess.find(x => x.listenerCount('Page.screencastFrame') > 0); assert.ok(s, 'the screencast session');
    const held = []; const keep = fm => held.push(fm); s.on('Page.screencastFrame', keep); await until(() => held.length > 0, 3000, 'a real frame of cast 1'); s.off('Page.screencastFrame', keep);
    const old = { ...held[0], data: Buffer.alloc(24, 9).toString('base64') }; // real metadata of cast 1, a marker payload
    await page.goto(BASE + '/login'); await until(() => live.blocks.at(-1) === true, 4000, 'blocked: cast 1 stopped');
    await page.goto(BASE + '/ok'); await until(() => live.blocks.at(-1) === false, 4000, 'unblocked: cast 2 starts'); const n = live.frames.length; await until(() => live.frames.length > n, 6000, 'a frame of cast 2'); await sleep(150);
    const mark = f => f.b && Buffer.from(f.b).equals(Buffer.alloc(24, 9));
    const cur = sess.filter(x => x.listenerCount('Page.screencastFrame') > 0).at(-1); assert.ok(cur && cur !== s, 'cast 2 has its own session');
    await cur.send('Page.stopScreencast'); await sleep(300); // cast 2 is quiet: the 10 fps limiter cannot be what drops the held frame
    s.emit('Page.screencastFrame', old); await sleep(100); assert.ok(!live.frames.some(mark), 'the held frame of cast 1 is dropped');
    cur.emit('Page.screencastFrame', { ...old, metadata: { ...old.metadata, timestamp: Date.now() / 1000 + 1 } }); await sleep(100); assert.ok(live.frames.some(mark), 'positive control: the same payload with a fresh timestamp passes');
  } finally { await att.detach(); await ctx.close(); }
});

test('guard 2 run-control: a release that crosses an ep change (no block, no close) replies released ok:false why blocked; no change replies ok', async () => {
  const r = ctlRig(); await r.c.take(r.cn, { viewer: 'v1', rq: 1, tabId: 't1', ep: 0 }); r.replies.length = 0;
  const p = r.c.release(r.cn, { viewer: 'v1', rq: 2, tabId: 't1', lease: 1 }); r.setFact({ ep: 1 }); await p;
  assert.deepEqual(r.replies.filter(m => m.t === 'released'), [{ t: 'released', viewer: 'v1', rq: 2, tabId: 't1', lease: 1, ok: false, why: 'blocked' }]);
  const q = ctlRig(); await q.c.take(q.cn, { viewer: 'v1', rq: 1, tabId: 't1', ep: 0 }); q.replies.length = 0; await q.c.release(q.cn, { viewer: 'v1', rq: 2, tabId: 't1', lease: 1 });
  assert.deepEqual(q.replies.filter(m => m.t === 'released').map(m => [m.ok, m.why]), [[true, undefined]]);
});

test('guard 2 audit: a lease revoked by a lost connection writes node:input release to the JSONL even though the connection is gone', async () => {
  const log = path.join(os.tmpdir(), 'g2-audit-' + process.pid + '.jsonl'); fs.rmSync(log, { force: true });
  const fh = await fhRun((ws, i) => i === 1 && ws.on('message', d => { const m = JSON.parse(d.toString()); if (m.t === 'base') ws.send(JSON.stringify({ t: 'take', viewer: 'v1', rq: 1, tabId: 'tab1', ep: 0 })); if (m.t === 'took' && m.ok) ws.terminate(); }));
  const live = createHubClient({ dir: fh.dir, interactive: true, logFile: log, log: () => {}, timing: fastT });
  try {
    live.open('tab1'); live.update('tab1', { url: 'https://a.test/', title: 'A' }); live.onInput('tab1', async ev => (ev.kind === 'prepare' ? 'ok' : true));
    await live.listen(); await until(() => msgsOf(fh).some(m => m.t === 'base'), 4000, 'base'); await until(() => live.hub.state === 'connecting' || live.hub.state === 'connected' && msgsOf(fh).filter(m => m.t === 'run').length > 1, 4000, 'the connection was lost');
    await sleep(300); await live.close();
    const lines = fs.readFileSync(log, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l)).filter(l => l.ev?.type === 'node:input').map(l => l.ev.kind);
    assert.deepEqual(lines, ['take', 'release'], 'take while connected, release audit after the loss');
  } finally { await live.close(); await fh.stop(); fs.rmSync(log, { force: true }); }
});

test('guard 3 adoption: a failed base send keeps the attempt in the retry loop; the state is not connected and lostGen is not cleared until a base went out', async () => {
  const T = { n: 0, seen: [] }; const fh = await fhRun(() => {}); let live;
  T.beforeBase = cn => { T.n++; T.seen.push({ n: T.n, states: [...live.states], lostGen: live._test.lostGen() }); if (T.n === 1) setTimeout(() => cn.ws.terminate(), 0); if (T.n === 2) cn.ws.terminate(); };
  live = createHubClient({ dir: fh.dir, interactive: false, log: () => {}, timing: fastT, _test: T, _spawn: () => fakeProc() }); live.states = []; live.onState(s => live.states.push(s));
  try {
    await live.listen(); await until(() => T.n >= 3 && live.hub.state === 'connected', 6000, 'third adoption connects'); // 1: ws dies right after the base; 2: ws dead before the base; 3: fine
    const second = T.seen[1], third = T.seen[2];
    assert.notEqual(second.lostGen, null, 'a lost connection leaves lostGen set for the retry');
    assert.equal(second.states.filter(s => s === 'connected').length, 1, 'the dead adoption (2) did not mark connected: only attempt 1 did, before it was lost');
    assert.notEqual(third.lostGen, null, 'the failed base of attempt 2 did not clear lostGen'); assert.equal(third.states.filter(s => s === 'connected').length, 1, 'no connected state from the failed attempt 2');
    assert.equal(live._test.lostGen(), null, 'cleared after the successful base'); assert.equal(msgsOf(fh).filter(m => m.t === 'base').length >= 2, true);
  } finally { await live.close(); await fh.stop(); }
});

test('b3 r3 #5a adoption commits on the completed base write: a delayed base write failure with a stop marker of the lost generation keeps that generation and stays log-only', async () => {
  const G = 'c'.repeat(32), T = { n: 0 }; let fh; let live;
  fh = await fhRun((ws, i) => { if (i === 1) setTimeout(() => ws.terminate(), 100); });
  T.beforeBase = cn => { T.n++; if (T.n !== 2) return; writePrivateJson(path.join(fh.dir, 'stopped.json'), { list: [{ generation: G, ts: Date.now() }] }); // the stop lands after the discovery check
    const send = cn.ws.send.bind(cn.ws); cn.ws.send = (d, o, cb) => { const f = typeof o === 'function' ? o : cb; if (String(d).includes('"t":"base"')) return void setTimeout(() => f?.(new Error('write failed')), 150); return send(d, o, cb); }; };
  live = createHubClient({ dir: fh.dir, interactive: false, log: () => {}, timing: fastT, _test: T, _spawn: () => { throw new Error('no spawn'); } });
  const orig = console.error; console.error = () => {};
  try {
    await live.listen(); await until(() => T.n >= 2, 5000, 'second adoption'); await sleep(600);
    assert.equal(live.hub.state, 'log-only', 'the stop of the lost generation is honored'); assert.equal(live._test.lostGen(), G, 'G is still the lost generation');
    assert.equal(msgsOf(fh).filter(m => m.t === 'run').length, 2, 'no third connection');
  } finally { console.error = orig; await live.close(); await fh.stop(); }
});

test('b3 r3 #5b a malformed hub message coalesced with the proof: discovery and spawn only after the back-off (no spawn before it)', async () => {
  const runs = [], spawns = []; const fh = await fhRun((ws, i) => { runs.push(Date.now()); if (i === 1) setTimeout(() => ws.terminate(), 50); if (i === 2) ws.send('{"t":"nope"}'); }); // 2: the message shares the proof's write
  const live = createHubClient({ dir: fh.dir, interactive: false, log: () => {}, timing: { ...fastT, backoffMs: 400, backoffMax: 800 }, _spawn: () => { spawns.push(Date.now()); return fakeProc(); } });
  try {
    await live.listen(); await until(() => runs.length >= 3, 8000, 'three connections'); await sleep(100);
    assert.deepEqual(spawns, [], 'a reachable hub is never spawned for'); assert.ok(runs[2] - runs[1] >= 350, 'the third connection came after the back-off: ' + (runs[2] - runs[1]) + ' ms');
  } finally { await live.close(); await fh.stop(); }
});

test('guard 4 spawn: a spawn error removes the child from procs; N retries leave no children and the abort-listener count flat', async () => {
  const dir = hubDir(); let spawns = 0; const errs = []; const orig = console.error; console.error = m => errs.push(String(m));
  const live = createHubClient({ dir, interactive: false, log: () => {}, timing: { ...fastT, budget: 12 }, _spawn: () => { spawns++; const p = fakeProc(); setTimeout(() => p.emit('error', new Error('spawn ENOENT')), 5); return p; } });
  try {
    await live.listen(); await until(() => spawns >= 8, 6000, 'eight failed spawns'); await until(() => live._test.procs() === 0, 1000, 'procs empty after the errors');
    assert.equal(live._test.procs(), 0, 'no child is kept after its spawn error'); assert.ok(live._test.abortListeners() <= 2, 'abort listeners flat: ' + live._test.abortListeners());
  } finally { console.error = orig; await live.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});

// ---- hub dashboard (B4): the real dashboard page in headless Chromium against a real hub -------------------------------------
// Browser init script: records sockets (never the field `v`), counts drawImage per canvas, wraps createImageBitmap (hold/release).
const HUB_INIT = () => {
  const R = window.__rec = { ctor: [], closes: [], out: [], inn: [], canv: [], cib: 0, hold: false, holdNext: false, held: [], sock: null };
  const note = (a, d) => { if (typeof d !== 'string') return; try { const m = JSON.parse(d); R[a].push({ at: performance.now(), t: m.t, rq: m.rq, run: m.run, tabId: m.tabId, lease: m.lease, ok: m.ok, why: m.why, ep: m.ep, im: m.m }); } catch {} };
  const O = window.WebSocket;
  window.WebSocket = function (u, p) {
    const ws = p === undefined ? new O(u) : new O(u, p); R.ctor.push({ url: u, at: performance.now() }); R.sock = ws; const s = ws.send.bind(ws);
    ws.send = d => { note('out', d); return s(d); }; ws.addEventListener('message', e => note('inn', e.data)); ws.addEventListener('close', e => R.closes.push(e.code)); return ws;
  };
  Object.assign(window.WebSocket, { CONNECTING: 0, OPEN: 1, CLOSING: 2, CLOSED: 3 }); window.WebSocket.prototype = O.prototype;
  const D = CanvasRenderingContext2D.prototype.drawImage;
  CanvasRenderingContext2D.prototype.drawImage = function (...a) { const c = this.canvas; if (!R.canv.includes(c)) R.canv.push(c); (c.__d ||= []).push(performance.now()); return D.apply(this, a); };
  const C = window.createImageBitmap;
  window.createImageBitmap = function (...a) { R.cib++; const p = C.apply(window, a); if (R.hold || R.holdNext) { R.holdNext = false; return new Promise(res => R.held.push(() => res(p))); } return p; };
  R.release = () => R.held.splice(0).forEach(f => f());
};
let jpegs; const jpegOf = async () => jpegs ||= await (async () => { const p = await browser.newPage(); try { const o = await p.evaluate(() => { const f = c => { const k = document.createElement('canvas'); k.width = 64; k.height = 48; const x = k.getContext('2d'); x.fillStyle = c; x.fillRect(0, 0, 64, 48); return k.toDataURL('image/jpeg', 0.95).split(',')[1]; }; return { red: f('#f00'), blue: f('#00f') }; }); return { red: Buffer.from(o.red, 'base64'), blue: Buffer.from(o.blue, 'base64') }; } finally { await p.close(); } })();
const jframe = (kind, ep, fid, seq, sid, tab, jpg) => Buffer.concat([wireFrame(kind, ep, fid, seq, sid, tab, 0), jpg]);
// A run whose snapshots answer from r.cur (tabId -> record); frames(sid) adds frames to each snapshot.
const hubRun = async (hub, dir, o = {}) => {
  const r = await fakeRun(hub, dir, o); r.cur = new Map((o.tabs || []).map(t => [t.tabId, t])); r.fid = 100;
  const id = setInterval(() => { while (r.answered < r.sids.length) { const sid = r.sids[r.answered++]; r.send({ t: 'snapshot', sid, n: r.n, tabs: [...r.cur.values()], events: o.events || [] }); for (const f of r.snapFrames?.(sid) ?? o.frames?.(sid) ?? []) r.bin(f); r.send({ t: 'sync-end', sid }); } }, 20);
  r.closed.then(() => clearInterval(id)); r.stopSync = () => clearInterval(id);
  r.put = rec => { r.cur.set(rec.tabId, rec); r.delta({ t: 'tab', tab: rec }); };
  r.block = (tabId, ep, url) => { r.cur.set(tabId, tabRec(tabId, ep, { url })); r.delta({ t: 'blocked', tabId, url, ep }); };
  r.live = (tab, ep, seq, jpg) => r.bin(jframe(1, ep, ++r.fid, seq, 0, tab, jpg));
  r.reply = (m, o2) => r.send({ t: m.t === 'take' ? 'took' : 'released', viewer: m.viewer, rq: m.rq, tabId: m.tabId, ...(m.t === 'release' && { lease: m.lease }), ok: true, ...o2 });
  return r;
};
const hubTest = (name, fn, hubOpts = {}) => test(name, () => relayHub(async (hub, dir) => {
  const pages = [], cleanups = [];
  const page = async ({ hash, session, allow = [] } = {}) => {
    const ctx = await browser.newContext(); await ctx.addInitScript(HUB_INIT); const pg = await ctx.newPage(); pg.errs = []; pg.allow = allow;
    if (session) await ctx.addInitScript(s => { try { if (!sessionStorage.getItem('e2ebot.session')) sessionStorage.setItem('e2ebot.session', s); } catch {} }, session);
    pg.on('console', m => { if (m.type() === 'error' || m.type() === 'warning') pg.errs.push(m.text()); }); pg.on('pageerror', e => pg.errs.push(e.message));
    pg.ctx = ctx; pages.push(pg);
    pg.open = async h => { await pg.goto(`http://127.0.0.1:${hub.port}/${h ?? hash ?? '#t=' + await ticketOf(hub, dir)}`); return pg; };
    pg.state = () => pg.evaluate(() => document.body.dataset.state);
    pg.waitState = (s, ms = 8000) => pg.waitForFunction(s => document.body.dataset.state === s, s, { timeout: ms });
    pg.rec = f => pg.evaluate(f);
    pg.out = () => pg.evaluate(() => window.__rec.out.map(x => ({ ...x }))); pg.inn = () => pg.evaluate(() => window.__rec.inn.map(x => ({ ...x })));
    pg.ctors = () => pg.evaluate(() => window.__rec.ctor.length); pg.draws = sel => pg.evaluate(sel => (document.querySelector(sel)?.__d?.length) || 0, sel);
    pg.pixel = sel => pg.evaluate(sel => { const c = document.querySelector(sel), d = c.getContext('2d').getImageData(c.width >> 1, c.height >> 1, 1, 1).data; return [d[0], d[1], d[2]]; }, sel);
    return pg;
  };
  const jp = await jpegOf();
  try { await fn({ hub, dir, page, jp, cleanups }); for (const p of pages) assert.deepEqual(p.errs.filter(e => !p.allow.some(a => a.test(e))), [], 'console errors and warnings'); }
  finally { for (const f of cleanups) await f(); for (const p of pages) await p.ctx.close().catch(() => {}); }
}, { idleMs: 120000, ...hubOpts }));
const tile = 'section.run .tile canvas';
const T1 = tabRec('t1');

hubTest('B4 T1: the hub marks index.html once; the file on disk has no marker', async ({ hub }) => {
  for (const u of ['/', '/index.html']) { const r = await hubGet(hub.port, { url: u }); assert.equal(r.status, 200); assert.equal(r.body.split('<meta name="e2ebot-mode" content="hub">').length, 2, u); }
  assert.equal(fs.readFileSync(path.join(ROOT, 'src/ui/index.html'), 'utf8').includes('e2ebot-mode'), false);
});

hubTest('B4 T2: the ticket page goes live, clears the hash, stores the session; a reload sends session only', async ({ hub, dir, page }) => {
  const r = await hubRun(hub, dir, { tabs: [T1], label: 'LBL' }); const p = await (await page()).open();
  await p.waitState('live'); assert.equal(await p.evaluate(() => location.hash), ''); assert.equal((await p.out())[0].t, 'ticket');
  assert.match(await p.evaluate(() => document.querySelector('section.run').textContent), /LBL/);
  await p.reload(); await p.waitState('live'); const o = await p.out(); assert.equal(o[0].t, 'session'); assert.ok(!o.some(x => x.t === 'ticket'));
  r.stopSync();
});

hubTest('B4 T3: terminal codes stop reconnects', async ({ hub, page }) => {
  const bad = await page({ session: 'A'.repeat(43) }); await bad.open('#'); await bad.waitState('hub-auth'); assert.equal(await bad.evaluate(() => sessionStorage.getItem('e2ebot.session')), null);
  await sleep(3000); assert.equal(await bad.ctors(), 1, 'dead session: one construction');
  const p1 = await (await page()).open(); await p1.waitState('hub-none'); const s = await p1.evaluate(() => sessionStorage.getItem('e2ebot.session'));
  const p2 = await page({ session: s }); await p2.open('#'); await p2.waitState('hub-none'); await p1.waitState('hub-replaced'); const n1 = await p1.ctors(); await sleep(3000); assert.equal(await p1.ctors(), n1, 'replaced: no reconnect');
  const n2 = await p2.ctors(); await hub.close(); await p2.waitState('hub-stopped'); await sleep(3000); assert.equal(await p2.ctors(), n2, 'stopped: no reconnect');
  p1.allow.push(/./); p2.allow.push(/./);
});

hubTest('B4 T4: a plain close gives hub-lost, then live on a new socket with session first and rq from 1', async ({ hub, dir, page }) => {
  const r = await hubRun(hub, dir, { tabs: [T1] }); const p = await (await page()).open(); await p.waitState('live');
  await p.evaluate(() => window.__rec.sock.close(3001)); await p.waitState('live'); assert.equal(await p.ctors(), 2);
  assert.equal((await p.out()).filter(x => x.t === 'session' || x.t === 'ticket').map(x => x.t).join(), 'ticket,session'); r.stopSync();
});

// A server that serves the hub's dashboard files and never speaks /ui (nothing answers the socket): the hub is "gone".
const deadHub = async hub => {
  const files = {}; for (const f of ['/', '/dashboard.js', '/dashboard.css']) files[f] = await hubGet(hub.port, { url: f });
  const srv = http.createServer((q, r) => { const f = files[q.url.split('?')[0]]; if (!f) return r.writeHead(404).end(); r.writeHead(200, { 'content-type': f.headers['content-type'] }).end(f.body); });
  srv.on('upgrade', (q, sock) => sock.destroy()); await new Promise(r => srv.listen(0, '127.0.0.1', r)); return srv;
};
hubTest('B4 T5: a hub that stays gone: hub-lost, then hub-auth after 2 min; no more sockets', async ({ hub, page, cleanups }) => {
  const srv = await deadHub(hub); cleanups.push(() => new Promise(r => { srv.closeAllConnections(); srv.close(r); }));
  const p = await page({ session: 'B'.repeat(43), allow: [/./] }); await p.clock.install(); await p.goto(`http://127.0.0.1:${srv.address().port}/`);
  await p.waitState('hub-lost'); let last;
  for (let i = 0; i < 80 && (await p.state()) !== 'hub-auth'; i++) { await p.clock.runFor(5000); await sleep(60); }
  assert.equal(await p.state(), 'hub-auth'); last = await p.ctors(); await p.clock.runFor(60000); await sleep(200); assert.equal(await p.ctors(), last, 'no construction after hub-auth');
});

hubTest('B4 T6: a marked page ignores ?port=, ?index= and #control=', async ({ hub, page, cleanups }) => {
  const hits = []; const l = [0, 0].map(() => net.createServer(s => { hits.push(1); s.destroy(); })); for (const s of l) await new Promise(r => s.listen(0, '127.0.0.1', r));
  cleanups.push(() => { for (const s of l) s.close(); });
  const p = await page(); await p.ctx.addInitScript(() => { window.__perm = 0; if (navigator.permissions) { const q = navigator.permissions.query; navigator.permissions.query = function (...a) { window.__perm++; return q.apply(this, a); }; } });
  await p.goto(`http://127.0.0.1:${hub.port}/?port=${l[0].address().port}&index=${l[1].address().port}#control=x`); await p.waitState('hub-noauth'); await sleep(500);
  assert.equal(await p.ctors(), 0); assert.equal(hits.length, 0); assert.equal(await p.evaluate(() => window.__perm), 0); assert.equal(await p.evaluate(() => location.hash), '#control=x');
  assert.deepEqual(await p.evaluate(() => Object.keys(sessionStorage).concat(Object.keys(localStorage))), []);
});

hubTest('B4 T7: a section per run before any tab; a removed run leaves; the last gives hub-none', async ({ hub, dir, page }) => {
  const a = await hubRun(hub, dir, { label: 'AAA' }), b = await hubRun(hub, dir, { label: 'BBB' }); const p = await (await page()).open(); await p.waitState('live');
  assert.equal(await p.evaluate(() => document.querySelectorAll('section.run').length), 2); const tx = await p.evaluate(() => document.body.innerText); assert.ok(tx.includes('AAA') && tx.includes('BBB'));
  a.send({ t: 'bye', reason: 'end' }); await p.waitForFunction(() => document.querySelectorAll('section.run').length === 1);
  b.send({ t: 'bye', reason: 'end' }); await p.waitState('hub-none'); assert.match(await p.evaluate(() => document.body.innerText), /No test runs/);
});

// A raw hook on the /ui socket of the hub: api.raw sends straight to the page.
const uiHook = () => { const h = { apis: [] }; h.uiOut = api => h.apis.push(api); h.raw = m => h.apis.at(-1).raw(typeof m === 'string' || Buffer.isBuffer(m) ? m : JSON.stringify(m)); return h; };

const uiFrame = (run, ep, seq, tab, jpg) => { const R = Buffer.from(run), L = Buffer.from(tab), h = Buffer.alloc(2 + R.length + 9 + L.length); h[0] = 3; h[1] = R.length; R.copy(h, 2); h.writeUInt32BE(ep, 2 + R.length); h.writeUInt32BE(seq, 6 + R.length); h[10 + R.length] = L.length; L.copy(h, 11 + R.length); return Buffer.concat([h, jpg]); };
const take = (p, label) => p.locator('section.run', label ? { hasText: label } : undefined).locator('.main button.take').dispatchEvent('click');
const owner = p => p.evaluate(() => document.querySelectorAll('section.run .row.ctl').length);
const logs = p => p.evaluate(() => document.querySelector('.logs')?.textContent ?? '');
const isBlue = px => px[2] > 180 && px[0] < 80;
const tclick = p => p.locator(tile).first().click();

{ const h = uiHook(); hubTest('B4 T8: a delta with n <= conn.n is ignored; a later n is applied', async ({ hub, dir, page }) => {
  const r = await hubRun(hub, dir, { tabs: [T1] }); const p = await (await page()).open(); await p.waitState('live'); await p.waitForSelector('.ttl');
  const send = (n, title) => h.raw({ t: 'tab', run: r.conn, n, tab: { ...T1, title } });
  send(0, 'STALE'); await sleep(300); assert.equal(await p.evaluate(() => document.querySelector('.ttl').textContent), 't1');
  send(5, 'FRESH'); await p.waitForFunction(() => document.querySelector('.ttl').textContent === 'FRESH');
}, { _test: h }); }

{ const h = uiHook(); hubTest('B4 T9: a blocked tab keeps nothing of the open one, also after it closes', async ({ hub, dir, page, jp }) => {
  const rec = tabRec('t1', 0, { url: 'https://app.test/SECRET-URL', title: 'SECRET-TITLE' });
  const r = await hubRun(hub, dir, { tabs: [rec], events: [{ tabId: 't1', ep: 0, ev: { type: 'console.log', text: 'SECRET-LOG' } }], frames: sid => [jframe(2, 0, 1, 1, sid, 't1', jp.red)] });
  const p = await (await page()).open(); await p.waitForFunction(() => document.querySelector('.tile canvas')?.width > 0); assert.match(await logs(p), /SECRET-LOG/);
  r.block('t1', 1, 'https://app.test/login'); await p.waitForFunction(() => document.querySelector('.tile.blocked'));
  const sweep = async () => { assert.ok(!(await p.evaluate(() => document.documentElement.outerHTML)).includes('SECRET')); };
  await sweep(); assert.equal(await p.evaluate(() => document.querySelector('.tile canvas').width), 0); assert.equal(await p.evaluate(() => document.querySelector('.ttl').textContent), 'https://app.test/login');
  h.raw({ t: 'tab', run: r.conn, n: 100, tab: { tabId: 't1', status: 'blocked', ep: 3, url: '' } }); await p.waitForFunction(() => document.querySelector('.ttl')?.textContent === 'blocked'); await sweep();
  h.raw({ t: 'closed', run: r.conn, n: 101, tabId: 't1' }); await p.waitForFunction(() => document.querySelector('.tile.closed') || !document.querySelector('.tile')); await sweep();
}, { _test: h }); }

hubTest('B4 T9b: a blocked tab that closes keeps its blocked label', async ({ hub, dir, page, jp }) => {
  const r = await hubRun(hub, dir, { tabs: [tabRec('t1', 0, { url: 'https://app.test/SECRET-URL', title: 'SECRET-TITLE' })], frames: sid => [jframe(2, 0, 1, 1, sid, 't1', jp.red)] });
  const p = await (await page()).open(); await p.waitForSelector('.tile'); r.block('t1', 1, 'https://app.test/login'); await p.waitForSelector('.tile.blocked');
  r.delta({ t: 'closed', tabId: 't1' }); await p.waitForSelector('.tile.closed'); assert.equal(await p.locator('.tile.closed .ttl').textContent(), 'https://app.test/login');
});

{ const h = uiHook(); hubTest('B4 T10: a frame or event of another epoch never decodes or prints', async ({ hub, dir, page, jp }) => {
  const r = await hubRun(hub, dir, { tabs: [tabRec('t1', 4)] }); const p = await (await page()).open(); await p.waitForSelector('.tile'); const cib = () => p.evaluate(() => window.__rec.cib);
  const fr = (ep, tag) => { h.raw(uiFrame(r.conn, ep, 1, 't1', jp.red)); h.raw({ t: 'event', run: r.conn, n: ++T10n, tabId: 't1', ep, ev: { type: tag } }); }; let T10n = 0;
  fr(2, 'EP2'); await sleep(300); assert.equal(await cib(), 0); assert.ok(!(await logs(p)).includes('EP2'));
  h.raw({ t: 'tab', run: r.conn, n: ++T10n, tab: { tabId: 't1', status: 'blocked', ep: 5, url: 'https://x.test/' } }); await p.waitForSelector('.tile.blocked');
  fr(4, 'EP4'); fr(5, 'EP5'); await sleep(300); assert.equal(await cib(), 0); assert.ok(!/EP4|EP5/.test(await logs(p)));
}, { _test: h }); }

hubTest('B4 T11: a decode started before a block never draws after the unblock', async ({ hub, dir, page, jp }) => {
  const r = await hubRun(hub, dir, { tabs: [tabRec('t1', 2)] }); const p = await (await page()).open(); await p.waitForSelector('.tile');
  await p.evaluate(() => { window.__rec.holdNext = true; }); r.live('t1', 2, 1, jp.red); await p.waitForFunction(() => window.__rec.held.length === 1);
  r.block('t1', 3, 'https://x.test/'); await p.waitForSelector('.tile.blocked'); r.put(tabRec('t1', 4)); await p.waitForFunction(() => !document.querySelector('.tile.blocked'));
  r.live('t1', 4, 2, jp.blue); await sleep(200); assert.equal(await p.evaluate(() => window.__rec.canv.length), 0, 'nothing drawn while the old decode is held (serial decode)');
  await p.evaluate(() => window.__rec.release()); await p.waitForFunction(() => document.querySelector('.tile canvas').width > 0); await sleep(300);
  assert.equal(await p.draws(tile), 1, 'the fresh frame only: no draw from the old decode'); assert.ok(isBlue(await p.pixel(tile)));
});

hubTest('B4 T12: a decode held across a reconnect never draws, on the old or the new canvas', async ({ hub, dir, page, jp }) => {
  const r = await hubRun(hub, dir, { tabs: [T1] }); const p = await (await page()).open(); await p.waitForSelector('.tile');
  await p.evaluate(() => { window.__rec.holdNext = true; }); r.live('t1', 0, 1, jp.red); await p.waitForFunction(() => window.__rec.held.length === 1);
  r.snapFrames = sid => [jframe(2, 0, ++r.fid, 1, sid, 't1', jp.blue)];
  await p.evaluate(() => window.__rec.sock.close(3001)); await p.waitState('live'); await p.waitForFunction(() => document.querySelector('.tile canvas')?.width > 0);
  const all = () => p.evaluate(() => window.__rec.canv.reduce((n, c) => n + (c.__d?.length || 0), 0)); const d = await all();
  await p.evaluate(() => window.__rec.release()); await sleep(300); assert.equal(await all(), d); assert.ok(isBlue(await p.pixel(tile)));
});

hubTest('B4 T13: while a decode is held only the latest frame waits', async ({ hub, dir, page, jp }) => {
  const r = await hubRun(hub, dir, { tabs: [T1] }); const p = await (await page()).open(); await p.waitForSelector('.tile');
  await p.evaluate(() => { window.__rec.hold = true; }); r.live('t1', 0, 1, jp.red); await p.waitForFunction(() => window.__rec.held.length === 1);
  for (let i = 2; i <= 9; i++) r.live('t1', 0, i, jp.red); r.live('t1', 0, 10, jp.blue); await sleep(400);
  await p.evaluate(() => { window.__rec.hold = false; window.__rec.release(); }); await p.waitForFunction(() => window.__rec.cib === 2); await sleep(300);
  assert.equal(await p.evaluate(() => window.__rec.cib), 2); assert.ok(isBlue(await p.pixel(tile)));
});
hubTest('B4 T13b: a run removed while a decode is held drops its queued frame', async ({ hub, dir, page, jp }) => {
  const r = await hubRun(hub, dir, { tabs: [T1] }); const p = await (await page()).open(); await p.waitForSelector('.tile');
  await p.evaluate(() => { window.__rec.hold = true; }); r.live('t1', 0, 1, jp.red); await p.waitForFunction(() => window.__rec.held.length === 1);
  r.live('t1', 0, 2, jp.blue); await sleep(400);
  r.send({ t: 'bye', reason: 'end' }); await p.waitState('hub-none');
  await p.evaluate(() => { window.__rec.hold = false; window.__rec.release(); }); await sleep(300);
  assert.equal(await p.evaluate(() => window.__rec.cib), 1);
});

// Takes the tile: click the button, answer the take with a lease.
const takeOk = async (p, r, lease = 9, label) => { await take(p, label); await until(() => r.of('take').length > 0, 4000, 'take'); const m = r.of('take').at(-1); r.reply(m, { lease }); await p.waitForFunction(() => document.querySelectorAll('section.run .row.ctl').length === 1); return m; };
const mouseOf = r => r.of('input').filter(m => m.i.kind === 'mouse');

hubTest('B4 T14: input goes only while the lease is held; give back ends keys first, then releases', async ({ hub, dir, page, jp }) => {
  const r = await hubRun(hub, dir, { tabs: [T1], frames: sid => [jframe(2, 0, 1, 5, sid, 't1', jp.red)] }); const p = await (await page()).open(); await p.waitForFunction(() => document.querySelector('.tile canvas')?.width > 0);
  const sentIn = async () => (await p.out()).filter(x => x.t === 'input').length; await tclick(p); await sleep(200); assert.equal(r.of('input').length + await sentIn(), 0, 'before the takeOk');
  const tk = await takeOk(p, r, 9); await tclick(p); await p.keyboard.press('a'); await until(() => r.of('input').some(m => m.i.kind === 'key'), 3000, 'key');
  const ms = mouseOf(r); assert.ok(ms.length >= 2); assert.ok(r.of('input').every(m => m.lease === 9 && m.viewer === tk.viewer)); assert.ok(ms.every(m => m.i.ep === 0 && m.i.seq === 5));
  await p.keyboard.down('b'); await take(p); await until(() => r.of('release').length === 1, 3000, 'release'); r.reply(r.of('release')[0]);
  const order = r.msgs.filter(m => m.t === 'release' || (m.t === 'input' && m.i.kind === 'key' && m.i.action === 'up' && m.i.key === 'b')).map(m => m.t); assert.deepEqual(order, ['input', 'release']); assert.equal(r.of('release')[0].lease, 9);
  const n = r.of('input').length, m = await sentIn(); await tclick(p); await sleep(300); assert.equal(r.of('input').length, n, 'after the give back'); assert.equal(await sentIn(), m);
});

hubTest('B4 T15: the pointer carries the seq of the picture drawn now; seq 0 sends no pointer', async ({ hub, dir, page, jp }) => {
  const r = await hubRun(hub, dir, { tabs: [T1] }); const p = await (await page()).open(); await p.waitForSelector('.tile');
  r.live('t1', 0, 5, jp.red); await p.waitForFunction(() => document.querySelector('.tile canvas').width > 0); await takeOk(p, r);
  const draw = async (seq, jpg) => { const d = await p.draws(tile); r.live('t1', 0, seq, jpg); await p.waitForFunction(([, d]) => (document.querySelector('.tile canvas').__d?.length || 0) > d, [seq, d]); };
  await tclick(p); await until(() => mouseOf(r).length >= 2, 3000, 'mouse 1'); await sleep(300); assert.ok(mouseOf(r).every(m => m.i.seq === 5)); const n = mouseOf(r).length;
  await draw(0, jp.blue); await tclick(p); await sleep(300); assert.equal(mouseOf(r).length, n, 'seq 0');
  await draw(7, jp.red); await tclick(p); await until(() => mouseOf(r).length >= n + 2, 3000, 'mouse 2'); assert.ok(mouseOf(r).slice(n).every(m => m.i.seq === 7));
});

hubTest('B4 T16: a takeOk that comes after the give back is released with its own lease', async ({ hub, dir, page }) => {
  const r = await hubRun(hub, dir, { tabs: [T1] }); const p = await (await page()).open(); await p.waitForSelector('.tile');
  await take(p); await until(() => r.of('take').length === 1, 3000, 'take'); await take(p); r.reply(r.of('take')[0], { lease: 3 });
  await until(() => r.of('release').length === 1, 3000, 'release'); assert.equal(r.of('release')[0].lease, 3); await sleep(300);
  assert.equal(r.of('release').length, 1); assert.equal(r.of('input').length, 0); assert.equal(await owner(p), 0);
});

hubTest('B4 T17: the second take waits for the release of the first, whose takeOk came late', async ({ hub, dir, page }) => {
  const a = await hubRun(hub, dir, { tabs: [T1], label: 'AA' }), b = await hubRun(hub, dir, { tabs: [tabRec('t2')], label: 'BB' }); const p = await (await page()).open(); await p.waitForFunction(() => document.querySelectorAll('.tile').length === 2);
  await take(p, 'AA'); await until(() => a.of('take').length === 1, 3000, 'take A'); await p.locator('section.run', { hasText: 'BB' }).locator('.main button.take').click({ timeout: 1000 }); await sleep(200); assert.equal(b.of('take').length, 0, 'B waits');
  a.reply(a.of('take')[0], { lease: 1 }); await until(() => a.of('release').length === 1, 3000, 'release A'); assert.equal(a.of('release')[0].lease, 1); await sleep(300); assert.equal(b.of('take').length, 0, 'B waits for the release');
  a.reply(a.of('release')[0]); await until(() => b.of('take').length === 1, 3000, 'take B'); assert.deepEqual((await p.out()).filter(x => x.t === 'take' || x.t === 'release').map(x => x.t), ['take', 'release', 'take']);
});

hubTest('B4 T18: a take that can never be answered does not hold the next take', async ({ hub, dir, page }) => {
  for (const [i, how] of ['blocked', 'closed', 'ended'].entries()) {
    const a = await hubRun(hub, dir, { tabs: [T1], label: 'A' + i }), b = await hubRun(hub, dir, { tabs: [tabRec('t2')], label: 'B' + i }); const p = await (await page()).open(); await p.waitForFunction(() => document.querySelectorAll('.tile').length === 2);
    await take(p, 'A' + i); await until(() => a.of('take').length === 1, 3000, 'take A');
    if (how === 'blocked') a.block('t1', 1, 'https://x.test/'); else if (how === 'closed') a.delta({ t: 'closed', tabId: 't1' }); else a.send({ t: 'bye', reason: 'end' });
    await sleep(250); const t0 = Date.now(); await take(p, 'B' + i); await until(() => b.of('take').length === 1, 500, how + ': take B'); assert.ok(Date.now() - t0 < 700); b.reply(b.of('take')[0], { lease: 2 });
    await sleep(6000); assert.deepEqual(await p.evaluate(() => window.__rec.closes), [], how + ': no close'); stop(a, b);
  }
});

hubTest('B4 T19: lost taken ends the owner UI and later input and a block-unblock send nothing', async ({ hub, dir, page, jp }) => {
  const r = await hubRun(hub, dir, { tabs: [T1], frames: sid => [jframe(2, 0, 1, 5, sid, 't1', jp.red)] }); const p = await (await page()).open(); await p.waitForFunction(() => document.querySelector('.tile canvas')?.width > 0);
  const tk = await takeOk(p, r, 4); r.send({ t: 'lost', viewer: tk.viewer, tabId: 't1', lease: 4, why: 'taken' }); await p.waitForFunction(() => !document.querySelector('section.run .row.ctl'));
  const n = r.of('input').length; await tclick(p); await sleep(300); assert.equal(r.of('input').length, n);
  r.block('t1', 1, 'https://x.test/'); await p.waitForSelector('.tile.blocked'); r.put(tabRec('t1', 2)); await p.waitForFunction(() => !document.querySelector('.tile.blocked')); await sleep(300); assert.equal(r.of('take').length, 1);
});

hubTest('B4 T20: busy is retried 3 times 200 ms apart, then reported; give back stops the retry', async ({ hub, dir, page }) => {
  const r = await hubRun(hub, dir, { tabs: [T1] }); const p = await (await page()).open(); await p.waitForSelector('.tile'); const ts = () => r.of('take');
  await take(p); for (let i = 0; i < 3; i++) { await until(() => ts().length === i + 1, 3000, 'take ' + i); r.reply(ts()[i], i < 2 ? { ok: false, why: 'busy' } : { lease: 5 }); }
  await p.waitForFunction(() => document.querySelectorAll('section.run .row.ctl').length === 1); const o = (await p.out()).filter(x => x.t === 'take'); assert.equal(o.length, 3); assert.ok(o[0].rq < o[1].rq && o[1].rq < o[2].rq);
  for (let i = 1; i < 3; i++) { const g = o[i].at - o[i - 1].at; assert.ok(g >= 150 && g < 500, 'gap ' + g); }
  await take(p); await until(() => r.of('release').length === 1, 3000, 'release'); r.reply(r.of('release')[0]); await sleep(200);
  const base = ts().length; await take(p); for (let i = 0; i < 4; i++) { await until(() => ts().length === base + i + 1, 3000, 'busy take ' + i); r.reply(ts()[base + i], { ok: false, why: 'busy' }); }
  await p.waitForFunction(() => document.querySelector('.logs').textContent.includes('Control not available (busy)')); await sleep(500); assert.equal(ts().length, base + 4);
  const b2 = ts().length; await take(p); await until(() => ts().length === b2 + 1, 3000, 'take 5'); r.reply(ts()[b2], { ok: false, why: 'busy' }); await sleep(60); await take(p); await sleep(600); assert.equal(ts().length, b2 + 1, 'no take after the give back');
});

hubTest('B4 T21: no answer in 5 s closes the socket (1000) and the page reconnects', async ({ hub, dir, page }) => {
  for (const how of ['take', 'release']) {
    const r = await hubRun(hub, dir, { tabs: [T1], label: how }); const p = await (await page()).open(); await p.waitForSelector('.tile');
    if (how === 'take') await take(p); else { await takeOk(p, r); await take(p); }
    await until(() => r.of(how).length === 1, 3000, how); await p.waitForFunction(() => window.__rec.ctor.length === 2, null, { timeout: 8000 }); await p.waitState('live');
    assert.equal(await p.evaluate(() => window.__rec.closes[0]), 1000, how); stop(r);
  }
});

{ const h = uiHook(); hubTest('B4 T22: a message the page cannot apply ends the socket in one task: no release, no draw, reconnect', async ({ hub, dir, page, jp }) => {
  const a = await hubRun(hub, dir, { tabs: [T1], label: 'AA', frames: sid => [jframe(2, 0, 1, 1, sid, 't1', jp.red)] });await hubRun(hub, dir, { tabs: [tabRec('t2')], label: 'BB', frames: sid => [jframe(2, 0, 2, 1, sid, 't2', jp.red)] });
  const p = await (await page()).open(); await p.waitForFunction(() => [...document.querySelectorAll('.tile canvas')].filter(c => c.width > 0).length === 2); await takeOk(p, a, 6, 'AA');
  await p.evaluate(() => { window.__rec.holdNext = true; }); a.live('t1', 0, 2, jp.blue); await p.waitForFunction(() => window.__rec.held.length === 1);
  const old = await p.evaluate(() => window.__rec.canv.reduce((n, c) => n + (c.__d?.length || 0), 0));
  await p.evaluate(() => { window.__first = null; new MutationObserver(() => { window.__first ??= document.querySelectorAll('section.run').length; }).observe(document.body, { childList: true, subtree: true }); });
  h.raw({ t: 'tab', run: a.conn, n: 1, tab: { tabId: 't1', status: 'x', ep: 0 } }); await p.waitForFunction(() => window.__first !== null); assert.equal(await p.evaluate(() => window.__first), 0, 'both sections left together');
  await p.waitState('live'); await p.evaluate(() => window.__rec.release()); await sleep(300);
  assert.equal(await p.evaluate(() => window.__rec.closes[0]), 1000); assert.ok(!(await p.out()).some(x => x.t === 'release')); await until(() => a.of('leave').length >= 1, 3000, 'leave');
  assert.equal(await p.evaluate(() => window.__rec.canv.filter(c => !c.isConnected).reduce((n, c) => n + (c.__d?.length || 0), 0)), old, 'the held decode did not draw');
}, { _test: h }); }

hubTest('B4 T23: a paste is split in chunks of at most 2,048 units without cutting a pair', async ({ hub, dir, page, jp }) => {
  const r = await hubRun(hub, dir, { tabs: [T1], frames: sid => [jframe(2, 0, 1, 1, sid, 't1', jp.red)] }); const p = await (await page()).open(); await p.waitForFunction(() => document.querySelector('.tile canvas')?.width > 0); await takeOk(p, r);
  const paste = n => p.evaluate(n => { let t = ''; while (t.length < n) t += 'ab"\u{1F600}'; t = t.slice(0, n - 1) + 'z'; const d = new DataTransfer(); d.setData('text/plain', t); document.querySelector('textarea.kb').dispatchEvent(new ClipboardEvent('paste', { clipboardData: d, bubbles: true, cancelable: true })); return t; }, n);
  const texts = () => r.of('input').filter(m => m.i.kind === 'text');
  const t = await paste(10000); await until(() => texts().length >= 5, 3000, 'chunks'); await sleep(200);
  assert.equal(texts().map(m => m.i.text).join(''), t); for (const m of texts()) { assert.ok(m.i.text.length <= 2048); assert.ok(!/[\ud800-\udbff]$/.test(m.i.text) && !/^[\udc00-\udfff]/.test(m.i.text)); assert.ok(JSON.stringify(m).length <= 16384); }
  const n = texts().length; const big = await paste(2048 * 40); await until(() => texts().length >= n + 32, 4000, '32 chunks'); await sleep(300); assert.equal(texts().length, n + 32); assert.equal(texts().slice(n).map(m => m.i.text).join(''), big.slice(0, 2048 * 32 - (texts().slice(n).join('').length ? 0 : 0)).slice(0, texts().slice(n).map(m => m.i.text).join('').length));
  await p.waitForFunction(() => document.querySelector('.logs').textContent.includes('Paste too large'));
});

// ---- layout: grid, golden split, pin, follow, logs modal (UI only) ----
const boxOf = (p, sel) => p.evaluate(sel => [...document.querySelectorAll(sel)].map(e => { const r = e.getBoundingClientRect(); return { x: r.x, y: r.y, w: r.width, h: r.height }; }), sel);
const cells = (n, o = {}) => Array.from({ length: n }, (_, i) => tabRec('c' + i, 0, { win: 'w' + i, ...o }));
const evOf = (r, tabId, type, extra = {}) => r.delta({ t: 'event', tabId, ep: 0, ev: { type, ts: Date.now(), ...extra } });
const largeOf = (p, win) => p.evaluate(w => document.querySelectorAll('.row')[w || 0].querySelector('.main .tile')?.dataset.tab, win);

hubTest('B4 T24: grid columns and rows: 2 columns from 900 px, rows of 50%, a lone last cell keeps half the width, 1 column below 900 px', async ({ hub, dir, page }) => {
  const p = await (await page()).open(); await p.setViewportSize({ width: 1440, height: 900 });
  const r = await hubRun(hub, dir, { tabs: cells(1) }); await p.waitForSelector('.row'); const g = () => boxOf(p, '#grid').then(b => b[0]);
  let c = await boxOf(p, '.row'), gb = await g(); assert.ok(c.length === 1 && c[0].w > gb.w - 20 && c[0].h > gb.h - 20, 'one browser fills the grid ' + JSON.stringify([c, gb]));
  r.put(cells(2)[1]); await p.waitForFunction(() => document.querySelectorAll('.row').length === 2); c = await boxOf(p, '.row');
  assert.ok(Math.abs(c[0].w - c[1].w) < 2 && c[1].x > c[0].x && c[0].h > gb.h - 20, 'two browsers: two columns of full height ' + JSON.stringify(c));
  r.put(cells(3)[2]); await p.waitForFunction(() => document.querySelectorAll('.row').length === 3); c = await boxOf(p, '.row');
  assert.ok(Math.abs(c[2].w - c[0].w) < 2 && c[2].y > c[0].y + 100 && Math.abs(c[0].h - gb.h / 2) < 12 && c[0].h >= 280, 'three: second row, half height, lone cell keeps half width ' + JSON.stringify(c));
  for (const i of [3, 4]) r.put(cells(5)[i]); await p.waitForFunction(() => document.querySelectorAll('.row').length === 5); c = await boxOf(p, '.row');
  assert.ok(c[4].y >= gb.y + gb.h - 1, 'five: the third row is below the fold'); assert.equal(await p.evaluate(() => getComputedStyle(document.querySelector('#grid')).scrollSnapType), 'y mandatory');
  await p.setViewportSize({ width: 700, height: 900 }); await sleep(100); c = await boxOf(p, '.row'); assert.ok(c.every(x => x.x === c[0].x && x.w > 600), 'one column under 900 px ' + JSON.stringify(c));
});

hubTest('B4 T25: golden split: 76.4% large tab and a snapping column on the right; a tall cell puts the thumbnails below; one tab fills the cell', async ({ hub, dir, page }) => {
  const tabs = ['a', 'b', 'c'].map(t => tabRec(t, 0, { win: 'w0' })); const p = await (await page()).open(); await p.setViewportSize({ width: 1440, height: 900 });
  const r = await hubRun(hub, dir, { tabs: tabs.slice(0, 1) }); await p.waitForSelector('.tile');
  let m = (await boxOf(p, '.main'))[0], t = (await boxOf(p, '.tiles'))[0]; assert.ok(m.w > t.w - 16, 'one tab fills the cell');
  r.put(tabs[1]); r.put(tabs[2]); await p.waitForFunction(() => document.querySelectorAll('.strip .tile').length === 2);
  m = (await boxOf(p, '.main'))[0]; const s = (await boxOf(p, '.strip'))[0];
  assert.ok(Math.abs(m.w / (m.w + s.w) - 0.764) < 0.01 && s.x > m.x + m.w && Math.abs(m.h - s.h) < 2, 'wide cell: column on the right ' + JSON.stringify([m, s]));
  assert.equal(await p.evaluate(() => getComputedStyle(document.querySelector('.strip')).scrollSnapType), 'y mandatory'); assert.equal(await largeOf(p), 'c');
  await p.locator('.strip .tile[data-tab="a"]').click(); assert.equal(await largeOf(p), 'a'); assert.deepEqual(await p.evaluate(() => [...document.querySelectorAll('.strip .tile')].map(x => x.dataset.tab)), ['b', 'c'], 'strip keeps tab order');
  assert.equal(await p.evaluate(() => document.querySelectorAll('canvas').length), 3, 'one canvas per tab, none cloned');
  r.put(tabRec('d', 0, { win: 'w1' })); await p.waitForFunction(() => document.querySelectorAll('.row').length === 2);
  const m2 = (await boxOf(p, '.main'))[0], s2 = (await boxOf(p, '.strip'))[0]; assert.ok(s2.y > m2.y + m2.h && s2.w > m2.w - 2 && Math.abs(m2.h / (m2.h + s2.h) - 0.618) < 0.02, 'tall cell: row below ' + JSON.stringify([m2, s2]));
  assert.equal(await p.evaluate(() => getComputedStyle(document.querySelector('.strip')).scrollSnapType), 'x mandatory');
});

hubTest('B4 T26: pin browser and pin tab fill the grid; a pinned tab never moves; unpin and Esc restore the grid', async ({ hub, dir, page }) => {
  const p = await (await page()).open(); await p.setViewportSize({ width: 1440, height: 900 });
  const tabs = [...['a', 'b', 'c'].map(t => tabRec(t, 0, { win: 'w0' })), ...cells(5).slice(1)]; const r = await hubRun(hub, dir, { tabs }); await p.waitForFunction(() => document.querySelectorAll('.row').length === 5);
  await p.locator('.row').first().getByRole('button', { name: 'Pin browser', exact: true }).click(); const g = (await boxOf(p, '#grid'))[0], f = (await boxOf(p, '.row.pin'))[0];
  assert.ok(f.w > g.w - 20 && f.h > g.h - 20 && await p.evaluate(() => [...document.querySelectorAll('.row')].filter(r => getComputedStyle(r).display !== 'none').length === 1), 'one cell fills the grid');
  await p.keyboard.press('Escape'); await p.waitForFunction(() => !document.querySelector('.row.pin')); assert.equal(await p.evaluate(() => [...document.querySelectorAll('.row')].filter(r => getComputedStyle(r).display !== 'none').length), 5);
  await p.locator('.row').first().locator('.main .tile').getByRole('button', { name: 'Pin tab', exact: true }).click(); await p.waitForSelector('.row.pin-tab');
  assert.equal(await p.evaluate(() => getComputedStyle(document.querySelector('.strip')).display), 'none');
  r.put(tabRec('pop', 0, { win: 'w0', opener: 'c' })); evOf(r, 'a', 'node:popup', { opened: 'pop' }); evOf(r, 'b', 'click'); await sleep(300);
  assert.equal(await largeOf(p), 'a', 'the pinned tab holds'); assert.match(await p.locator('.row').first().locator('.more').textContent(), /\+3 tabs/);
  await p.getByRole('button', { name: 'Unpin tab', exact: true }).click(); await p.waitForFunction(() => !document.querySelector('.row.pin')); assert.equal(await largeOf(p), 'a'); assert.equal(await p.locator('.more').first().textContent(), '');
});

hubTest('B4 T27: follow: counted events move the large tab at once; other events, iframes and the snapshot do not; a user click holds', async ({ hub, dir, page }) => {
  const tabs = ['a', 'b', 'c', 'd'].map(t => tabRec(t, 0, { win: 'w0' })); const r = await hubRun(hub, dir, { tabs, events: [{ tabId: 'b', ep: 0, ev: { type: 'click' } }] });
  const p = await (await page()).open(); await p.waitForFunction(() => document.querySelectorAll('.tile').length === 4); assert.equal(await largeOf(p), 'a', 'snapshot replay moves nothing');
  const to = async (tab, type, extra, want) => { evOf(r, tab, type, extra); await p.waitForFunction(w => document.querySelector('.main .tile')?.dataset.tab === w, want, { timeout: 2000 }); };
  const no = async (tab, type, extra) => { const was = await largeOf(p); evOf(r, tab, type, extra); await sleep(120); assert.equal(await largeOf(p), was, type + ' does not move'); };
  for (const [tab, type, ex] of [['b', 'click'], ['c', 'input'], ['d', 'change'], ['a', 'node:navigated'], ['b', 'popstate'], ['c', 'hashchange'], ['d', 'doc-start', { top: true }], ['a', 'load', { top: true }]]) await to(tab, type, ex, tab);
  for (const [tab, type, ex] of [['b', 'fetch-start'], ['b', 'xhr-end'], ['b', 'console.log'], ['b', 'error'], ['b', 'unhandledrejection'], ['b', 'node:requestfailed'], ['b', 'node:http404'], ['b', 'node:close'], ['b', 'node:input'], ['b', 'doc-start', { top: false }], ['b', 'load', { top: false }], ['b', 'weird']]) await no(tab, type, ex);
  await to('a', 'node:popup', { opened: 'c' }, 'c'); await p.locator('.strip .tile[data-tab="b"]').click(); assert.equal(await largeOf(p), 'b'); evOf(r, 'b', 'click'); await sleep(100); assert.equal(await largeOf(p), 'b');
  await to('d', 'click', {}, 'd');
});

hubTest('B4 T28: logs modal: no log in the cell, the same node opens in a dialog, closes by button, Esc and backdrop; a blocked tab empties it', async ({ hub, dir, page }) => {
  const r = await hubRun(hub, dir, { tabs: [tabRec('a', 0, { win: 'w0' })], label: 'LL', events: [{ tabId: 'a', ep: 0, ev: { type: 'console.log', text: 'LINE-ONE' } }] });
  const p = await (await page()).open(); await p.setViewportSize({ width: 1440, height: 900 }); await p.waitForSelector('.tile'); const btn = p.getByRole('button', { name: 'Logs', exact: true });
  assert.equal(await p.evaluate(() => getComputedStyle(document.querySelector('.logs')).display), 'none'); assert.equal(await p.evaluate(() => document.querySelector('#logdlg').open), false);
  await p.evaluate(() => { window.__logs = document.querySelector('.logs'); }); await btn.click(); await p.waitForSelector('#logdlg[open] .logs');
  assert.ok(await p.evaluate(() => window.__logs === document.querySelector('#logdlg .logs') && document.querySelectorAll('.logs').length === 1)); const d = (await boxOf(p, '#logdlg'))[0]; assert.ok(Math.abs(d.w - 960) < 2 && Math.abs(d.h - 640) < 2 && Math.abs(d.x + d.w / 2 - 720) < 2, JSON.stringify(d));
  assert.match(await p.textContent('#logdlg .logs'), /LINE-ONE/); evOf(r, 'a', 'console.log', { text: 'LINE-TWO' }); await p.waitForFunction(() => document.querySelector('#logdlg .logs').textContent.includes('LINE-TWO'));
  await p.keyboard.press('Escape'); await p.waitForFunction(() => !document.querySelector('#logdlg').open && window.__logs.parentNode.className === 'row'); assert.deepEqual(await p.evaluate(() => [document.activeElement.getAttribute('aria-label'), window.__logs.parentNode.className]), ['Logs', 'row']);
  await btn.click(); await p.getByRole('button', { name: 'Close' }).click(); assert.equal(await p.evaluate(() => document.querySelector('#logdlg').open), false);
  await btn.click(); await p.mouse.click(5, 5); assert.equal(await p.evaluate(() => document.querySelector('#logdlg').open), false);
  await btn.click(); r.block('a', 1, 'https://app.test/login'); await p.waitForFunction(() => document.querySelector('.tile.blocked')); assert.equal(await p.evaluate(() => document.querySelector('#logdlg .log').childElementCount), 0);
  assert.ok(!(await p.textContent('#logdlg')).includes('LINE-'), 'no line of the blocked tab'); r.send({ t: 'bye', reason: 'end' }); await p.waitForFunction(() => !document.querySelector('#logdlg').open && !document.querySelector('.logs'));
});

hubTest('B4 T29: closing a pinned tab removes pin-tab and shows the strip', async ({ hub, dir, page }) => {
  const r = await hubRun(hub, dir, { tabs: ['a', 'b', 'c'].map(t => tabRec(t, 0, { win: 'w0' })) });
  const p = await (await page()).open(); await p.waitForFunction(() => document.querySelectorAll('.tile').length === 3);
  await p.getByRole('button', { name: 'Pin tab', exact: true }).first().click(); await p.waitForSelector('.row.pin-tab');
  r.delta({ t: 'closed', tabId: 'a' });
  await p.waitForFunction(() => document.querySelector('.main .tile')?.dataset.tab === 'b');
  assert.equal(await p.evaluate(() => document.querySelector('.row').classList.contains('pin-tab')), false);
  assert.notEqual(await p.evaluate(() => getComputedStyle(document.querySelector('.strip')).display), 'none');
});

hubTest('B4 T30: a new tab opened while a single tab is pinned is visible after unpin', async ({ hub, dir, page }) => {
  const r = await hubRun(hub, dir, { tabs: [tabRec('a', 0, { win: 'w0' })] });
  const p = await (await page()).open(); await p.waitForSelector('.tile');
  await p.getByRole('button', { name: 'Pin tab', exact: true }).click(); await p.waitForSelector('.row.pin-tab');
  r.put(tabRec('b', 0, { win: 'w0' }));
  await p.waitForFunction(() => document.querySelectorAll('.tile').length === 2);
  await p.getByRole('button', { name: 'Unpin tab', exact: true }).click();
  await p.waitForFunction(() => !document.querySelector('.row.pin'));
  assert.equal(await p.evaluate(() => document.querySelector('.tiles').classList.contains('one')), false);
  assert.notEqual(await p.evaluate(() => getComputedStyle(document.querySelector('.strip')).display), 'none');
});

hubTest('B4 T34: icon buttons: the tab icons live in each tile header, the bar keeps the browser icons; pin tab from a thumbnail; pressed states', async ({ hub, dir, page }) => {
  const r = await hubRun(hub, dir, { tabs: ['a', 'b', 'c'].map(t => tabRec(t, 0, { win: 'w0' })) });
  const p = await (await page()).open(); await p.setViewportSize({ width: 1440, height: 900 }); await p.waitForFunction(() => document.querySelectorAll('.tile').length === 3);
  const bar = await p.evaluate(() => [...document.querySelectorAll('.bar button')].map(b => b.getAttribute('aria-label')).join());
  assert.equal(bar, 'Pin browser', 'the bar has only Pin browser');
  assert.deepEqual(await p.evaluate(() => [...document.querySelectorAll('.tile')].map(t => [...t.querySelectorAll('.thead button')].map(b => b.getAttribute('aria-label') + '|' + b.dataset.tip + '|' + b.hasAttribute('title') + '|' + !!b.querySelector('svg[aria-hidden=true]')).join())), Array(3).fill('Reload|Reload|false|true,Take control|Take control|false|true,Pin tab|Pin tab|false|true,Logs|Logs|false|true'));
  const th = t => p.locator(`.tile[data-tab="${t}"]`);
  assert.equal(await p.evaluate(() => getComputedStyle(document.querySelector('.strip .tact')).opacity), '0', 'thumbnail icons hidden at rest'); assert.equal(await p.evaluate(() => getComputedStyle(document.querySelector('.main .tact')).opacity), '1', 'large tab icons always shown');
  await th('b').hover(); assert.equal(await p.evaluate(() => getComputedStyle(document.querySelector('.strip .tile[data-tab="b"] .tact')).opacity), '1', 'shown on hover');
  await th('b').getByRole('button', { name: 'Pin tab', exact: true }).click(); await p.waitForSelector('.row.pin-tab');
  assert.equal(await largeOf(p), 'b', 'a thumbnail pinned becomes the large one and is pinned'); assert.equal(await th('b').getByRole('button', { name: 'Unpin tab', exact: true }).getAttribute('aria-pressed'), 'true');
  assert.equal(await p.getByRole('button', { name: 'Pin browser', exact: true }).getAttribute('aria-pressed'), 'false');
  await p.getByRole('button', { name: 'Pin browser', exact: true }).click(); await p.waitForFunction(() => document.querySelector('.row.pin') && !document.querySelector('.row.pin-tab'));
  assert.equal(await p.getByRole('button', { name: 'Unpin browser', exact: true }).getAttribute('aria-pressed'), 'true'); assert.equal(await p.locator('button[aria-label="Unpin tab"]').count(), 0);
  await p.getByRole('button', { name: 'Unpin browser', exact: true }).click(); await p.waitForFunction(() => !document.querySelector('.row.pin'));
  await th('c').hover(); await th('c').getByRole('button', { name: 'Pin tab', exact: true }).click(); await p.waitForSelector('.row.pin-tab'); assert.equal(await largeOf(p), 'c');
  r.delta({ t: 'closed', tabId: 'c' }); await p.waitForFunction(() => !document.querySelector('.row.pin-tab'));
  assert.ok(await th('c').locator('button[aria-label^="Pin tab"], button[aria-label^="Unpin tab"]').evaluate(b => b.hidden), 'closed tab: no pin tab'); assert.equal(await th('c').getByRole('button', { name: 'Logs', exact: true }).isVisible(), true);
  assert.equal(await th('c').getByRole('button', { name: 'Logs', exact: true }).isEnabled(), true, 'a closed tab keeps Logs enabled');
});

hubTest('B4 T35: logs of one tab: only its log, stays on it when the active tab changes, title follows its head, closes when its card goes', async ({ hub, dir, page }) => {
  const r = await hubRun(hub, dir, { tabs: ['a', 'b'].map(t => tabRec(t, 0, { win: 'w0' })), label: 'LL', events: ['a', 'b'].map(t => ({ tabId: t, ep: 0, ev: { type: 'console.log', text: 'LINE-' + t } })) });
  const p = await (await page()).open(); await p.setViewportSize({ width: 1440, height: 900 }); await p.waitForFunction(() => document.querySelectorAll('.tile').length === 2);
  const th = t => p.locator(`.tile[data-tab="${t}"]`), shown = () => p.evaluate(() => [...document.querySelectorAll('#logdlg .log')].filter(l => !l.classList.contains('hidden')).map(l => l.dataset.tab + ':' + l.textContent.includes('LINE-' + l.dataset.tab)).join());
  assert.equal(await largeOf(p), 'a'); await th('b').hover(); await th('b').getByRole('button', { name: 'Logs', exact: true }).click(); await p.waitForSelector('#logdlg[open]');
  assert.equal(await shown(), 'b:true', 'the thumbnail tab log only'); assert.equal(await largeOf(p), 'a', 'the icon does not activate the tile'); assert.match(await p.textContent('#logt'), /^Logs · LL · w0 · b · open · https?:/);
  evOf(r, 'a', 'click'); evOf(r, 'a', 'node:popup', { opened: 'b' }); await p.waitForFunction(() => document.querySelector('.main .tile').dataset.tab === 'b'); assert.equal(await shown(), 'b:true');
  r.put(tabRec('b', 0, { win: 'w0', url: 'https://app.test/moved' })); await p.waitForFunction(() => document.querySelector('#logt').textContent.endsWith('https://app.test/moved'));
  await p.keyboard.press('Escape'); await p.waitForFunction(() => !document.querySelector('#logdlg').open);
  assert.equal(await p.evaluate(() => document.activeElement.getAttribute('aria-label')), 'Logs'); assert.equal(await p.evaluate(() => document.activeElement.closest('.tile').dataset.tab), 'b');
  assert.equal(await p.evaluate(() => [...document.querySelectorAll('.log')].filter(l => !l.classList.contains('hidden')).map(l => l.dataset.tab).join()), 'b', 'after close the active tab log is the shown one');
  await th('a').hover(); await th('a').getByRole('button', { name: 'Logs', exact: true }).click(); await p.waitForSelector('#logdlg[open]'); assert.equal(await shown(), 'a:true');
  r.delta({ t: 'closed', tabId: 'a' }); await p.waitForFunction(() => !document.querySelector('#logdlg').open, null, { timeout: 8000 });
  assert.ok(await p.evaluate(() => document.querySelector('.logs')?.parentNode.classList.contains('row')), 'the logs node is back in its row');
  assert.equal(await p.evaluate(() => document.activeElement.classList.contains('row')), true, 'focus goes to the row when the button is gone');
});

hubTest('B4 T36: tooltips: hover (delayed) and keyboard focus show the label; the disabled Take control shows its reason', async ({ hub, dir, page }) => {
  await hubRun(hub, dir, { interactive: false, tabs: ['a', 'b'].map(t => tabRec(t, 0, { win: 'w0' })) });
  const p = await (await page()).open(); await p.setViewportSize({ width: 1440, height: 900 }); await p.waitForFunction(() => document.querySelectorAll('.tile').length === 2);
  const tipText = () => p.evaluate(() => { const t = document.querySelector('#tip'); return t.hidden ? '' : t.textContent; });
  assert.equal(await p.getAttribute('#tip', 'role'), 'tooltip'); assert.equal(await tipText(), '');
  await p.locator('.row .bb.ib').hover(); await sleep(100); assert.equal(await tipText(), '', 'not at once'); await p.waitForFunction(() => !document.querySelector('#tip').hidden && document.querySelector('#tip').textContent === 'Pin browser', null, { timeout: 2000 });
  assert.equal(await p.evaluate(() => {
    document.querySelector('.main .take').dispatchEvent(new PointerEvent('pointerover', { bubbles: true }));
    const t = document.querySelector('#tip'); return t.hidden ? '' : t.textContent;
  }), 'Start the run with --interactive to take control', 'moving from a visible tip shows the next at once');
  await p.mouse.move(700, 500);
  await p.locator('.row .bb.ib').hover(); await p.waitForFunction(() => !document.querySelector('#tip').hidden && document.querySelector('#tip').textContent === 'Pin browser', null, { timeout: 2000 });
  const [bx, tx] = await p.evaluate(() => [document.querySelector('.row .bb.ib').getBoundingClientRect(), document.querySelector('#tip').getBoundingClientRect()].map(r => ({ cx: r.x + r.width / 2, top: r.y, bottom: r.bottom, right: r.right })));
  assert.ok(tx.top >= bx.bottom && (Math.abs(tx.cx - bx.cx) < 3 || Math.abs(tx.right - (1440 - 4)) < 2), 'below the button, centered (or kept inside the window at its right edge)');
  await p.mouse.move(700, 500); assert.equal(await tipText(), '', 'hidden on leave');
  await p.locator('.main .take').hover({ force: true }); await p.waitForFunction(() => document.querySelector('#tip').textContent === 'Start the run with --interactive to take control' && !document.querySelector('#tip').hidden, null, { timeout: 2000 });
  assert.equal(await p.evaluate(() => document.querySelector('.main .take').disabled), true); await p.mouse.move(700, 500);
  await p.locator('.main .tile').focus(); await p.keyboard.press('Tab'); assert.equal(await tipText(), 'Pin tab', 'keyboard focus (the disabled button is skipped)'); await p.keyboard.press('Tab'); assert.equal(await tipText(), 'Logs');
  await p.keyboard.press('Escape'); assert.equal(await tipText(), '', 'Escape hides it');
});

hubTest('B4 T38: a narrow pinned browser keeps the whole thumbnail image', async ({ hub, dir, page, jp }) => {
  const p = await (await page()).open();
  await p.setViewportSize({ width: 500, height: 400 });
  const r = await hubRun(hub, dir, {
    tabs: ['a', 'b'].map(t => tabRec(t, 0, { win: 'w0' }))
  });
  await p.waitForSelector('.strip .tile');
  r.live('b', 0, 1, jp.red);
  await p.waitForFunction(() =>
    document.querySelector('.strip canvas')?.width === 64);
  await p.getByRole('button', { name: 'Pin browser', exact: true }).click();
  assert.ok(await p.evaluate(() => {
    const s = document.querySelector('.strip');
    const c = s.querySelector('canvas');
    const r = c.getBoundingClientRect();
    const w = Math.min(r.width, r.height * c.width / c.height);
    return r.left + (r.width + w) / 2
      <= s.getBoundingClientRect().left + s.clientWidth + 1;
  }));
});

hubTest('B4 T37: portrait thumbnail controls fit inside the tile', async ({ hub, dir, page }) => {
  const p = await (await page()).open(); await p.setViewportSize({ width: 900, height: 1000 });
  const jpg = await p.evaluate(() => { const c = document.createElement('canvas'); c.width = 360; c.height = 900; return c.toDataURL('image/jpeg').split(',')[1]; });
  const r = await hubRun(hub, dir, { tabs: [...cells(4), tabRec('b', 0, { win: 'w0' })] });
  const t = p.locator('.strip .tile[data-tab="b"]'); await t.waitFor();
  r.live('b', 0, 1, Buffer.from(jpg, 'base64'));
  await p.waitForFunction(() => document.querySelector('.strip .tile[data-tab="b"] canvas')?.width === 360);
  await t.hover();
  assert.ok(await t.getByRole('button', { name: 'Pin tab', exact: true }).evaluate(b => b.getBoundingClientRect().right <= b.closest('.tile').getBoundingClientRect().right));
  assert.ok(await t.getByRole('button', { name: 'Logs', exact: true }).evaluate(b => b.getBoundingClientRect().right <= b.closest('.tile').getBoundingClientRect().right), 'Logs fits');
});

hubTest('B4 T31: horizontal thumbnails in a tall cell use the height-based width', async ({ hub, dir, page, jp }) => {
  const p = await (await page()).open(); await p.setViewportSize({ width: 1440, height: 900 });
  await hubRun(hub, dir, {
    tabs: [tabRec('a', 0, { win: 'w0' }), tabRec('b', 0, { win: 'w0' }), tabRec('c', 0, { win: 'w1' })],
    frames: sid => [jframe(2, 0, 1, 1, sid, 'a', jp.red), jframe(2, 0, 2, 1, sid, 'b', jp.red)],
  });
  await p.waitForFunction(() => [...(document.querySelectorAll('.row')[0]?.querySelectorAll('canvas') ?? [])].filter(c => c.width > 0).length === 2);
  const s = (await boxOf(p, '.strip'))[0], t = (await boxOf(p, '.strip .tile'))[0];
  const want = (s.h - 24) * (64 / 48) + 2;
  assert.ok(Math.abs(t.w - want) < 4, `got ${t.w}, want ${want}`);
});

hubTest('B4 T32: an unpainted or blocked thumbnail keeps 16:9 height with the default --ar', async ({ hub, dir, page }) => {
  const p = await (await page()).open(); await p.setViewportSize({ width: 1440, height: 900 });
  await hubRun(hub, dir, { tabs: [tabRec('a', 1, { win: 'w0', url: 'https://app.test/login' }), tabRec('b', 0, { win: 'w0' })] });
  await p.waitForSelector('.strip .tile');
  const s = (await boxOf(p, '.strip'))[0], t = (await boxOf(p, '.strip .tile'))[0];
  const want = 24 + (s.w - 2) / (16 / 9);
  assert.ok(Math.abs(t.h - want) < 4, `got ${t.h}, want ${want}`);
});

hubTest('B4 T33: pinning w0 while a take on w1 is pending leaves the controlled w1 visible', async ({ hub, dir, page }) => {
  const r = await hubRun(hub, dir, { tabs: [tabRec('a', 0, { win: 'w0' }), tabRec('b', 0, { win: 'w1' })] });
  const p = await (await page()).open(); await p.setViewportSize({ width: 1440, height: 900 });
  await p.waitForFunction(() => document.querySelectorAll('.row').length === 2);
  await p.locator('.row').nth(1).locator('.take').click();
  await until(() => r.of('take').length === 1, 3000, 'take w1');
  await p.locator('.row').nth(0).getByRole('button', { name: 'Pin browser', exact: true }).click();
  await p.waitForSelector('.row.pin');
  r.reply(r.of('take')[0], { lease: 1 });
  await p.waitForSelector('.row.ctl');
  const [g, ctl] = [await boxOf(p, '#grid'), await boxOf(p, '.row.ctl')];
  assert.equal(await p.evaluate(() => document.querySelectorAll('.row.full').length), 1);
  assert.ok(ctl[0].y < g[0].y + g[0].h, `controlled row clipped off-screen: ${JSON.stringify([g[0], ctl[0]])}`);
});

// ---- app window (B5): the hub's window in headless Chromium; openUrl is always a stub ---------------------------------
const winTest = (name, fn, { launchFn, headless = true, platform } = {}) => test('app window ' + name, async () => {
  const dir = hubDir(), opened = [], calls = [];
  // No executablePath: Playwright's headless shell runs, so a machine without the full Chromium build still tests the window.
  const launch = launchFn ?? ((profile, { executablePath, ...opts }) => launchPersistentChromium(profile, { ...opts, args: [...opts.args, '--use-mock-keychain'] }));
  const hub = await startHub({ dir, port: 0, _window: { headless, ...(platform && { platform }), openUrl: u => opened.push(u), launch: (p, o) => { calls.push(o.channel); return launch(p, o); } } });
  try { await fn({ hub, dir, opened, calls, origin: 'http://127.0.0.1:' + hub.port }); }
  finally { await hub.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});
const showOf = async (hub, dir, focus = true) => {
  const k = await connectHub({ dir, role: 'ctl', path: '/ctl', onMessage: () => {} });
  const m = new Promise(r => k.ws.once('message', d => r(JSON.parse(d.toString()))));
  k.ws.send(JSON.stringify({ t: 'show', focus })); const r = await m; k.ws.close(); return r;
};

winTest('W1: show opens the page with the ticket; the page keeps a session', async ({ hub, dir, origin }) => {
  assert.deepEqual(await showOf(hub, dir), { t: 'show', state: 'open' });
  const p = hub.window.page; await until(async () => p.url() === origin + '/', 5000, 'url');
  await until(async () => (await p.evaluate(() => sessionStorage.getItem('e2ebot.session')))?.length === 43, 5000, 'session');
});

winTest('W1b: show on an expired view reloads it and gets a new session', async ({ hub, dir }) => {
  await showOf(hub, dir); const p = hub.window.page;
  await until(async () => (await p.evaluate(() => sessionStorage.getItem('e2ebot.session')))?.length === 43, 5000, 'session');
  for (let i = 0; i < 8; i++) { const u = await wsUi(hub, { t: 'ticket', v: await ticketOf(hub, dir) }); assert.equal((await u.next()).t, 'session'); u.ws.close(); await u.closed; }
  await p.waitForFunction(() => document.body.dataset.state === 'hub-auth', null, { timeout: 5000 });
  assert.deepEqual(await showOf(hub, dir), { t: 'show', state: 'open' });
  await until(() => p.evaluate(() => sessionStorage.getItem('e2ebot.session')?.length === 43 && document.body.dataset.state !== 'hub-auth'), 5000, 'new session');
});

// A launch wrapper that records every CDP command the window sends; `fail` makes Browser.setDockTile throw.
const dockSpy = ({ fail = false } = {}) => {
  const sent = [];
  const launchFn = async (profile, { executablePath, ...opts }) => {
    const ctx = await launchPersistentChromium(profile, { ...opts, args: [...opts.args, '--use-mock-keychain'] });
    const real = ctx.newCDPSession.bind(ctx);
    ctx.newCDPSession = async pg => { const s = await real(pg); const send = s.send.bind(s); s.send = (m, a) => { if (m === 'Browser.setDockTile') { sent.push(a); if (fail) throw new Error('boom'); } return send(m, a); }; return s; };
    return ctx;
  };
  return { sent, launchFn };
};
{
  const ok = dockSpy();
  winTest('W1c: on macOS each launch sets the Dock icon once', async ({ hub, dir }) => {
    const run = await clientOn(dir, { interactive: false }); // a run keeps the hub alive when its window closes
    await showOf(hub, dir); await showOf(hub, dir);
    assert.equal(ok.sent.length, 1); assert.match(ok.sent[0].image, /^iVBORw0KGgo/); assert.ok(ok.sent[0].image.length > 1000);
    await hub.window.page.close(); await until(() => hub.window.page === null, 5000, 'page null');
    await showOf(hub, dir); assert.equal(ok.sent.length, 2); await run.close();
  }, { launchFn: ok.launchFn, platform: 'darwin' });
  const bad = dockSpy({ fail: true });
  winTest('W1d: a failing setDockTile does not stop the window', async ({ hub, dir, origin }) => {
    assert.deepEqual(await showOf(hub, dir), { t: 'show', state: 'open' });
    await until(async () => hub.window.page.url() === origin + '/', 5000, 'url'); assert.equal(bad.sent.length, 1);
  }, { launchFn: bad.launchFn, platform: 'darwin' });
  const off = dockSpy();
  winTest('W1e: off macOS no Dock icon is set', async ({ hub, dir }) => { await showOf(hub, dir); assert.equal(off.sent.length, 0); }, { launchFn: off.launchFn, platform: 'linux' });
}

winTest('W2: a closed window is launched again by the next show', async ({ hub, dir, calls }) => {
  const run = await clientOn(dir, { interactive: false }); // a run keeps the hub alive when its window closes
  await showOf(hub, dir); const first = hub.window.page; await first.close();
  await until(() => hub.window.page === null, 5000, 'page null');
  assert.deepEqual(await showOf(hub, dir), { t: 'show', state: 'open' });
  assert.ok(hub.window.page && hub.window.page !== first); assert.equal(calls.length, 2); await run.close();
});

winTest('W3: concurrent shows make one launch and one page', async ({ hub, dir, calls }) => {
  const r = await Promise.all([showOf(hub, dir), showOf(hub, dir)]); r.push(await showOf(hub, dir, false));
  for (const x of r) assert.deepEqual(x, { t: 'show', state: 'open' });
  assert.equal(calls.length, 1); assert.equal(hub.window.page.context().pages().length, 1);
});

winTest('W4: a popup to an external URL goes to openUrl and its page closes', async ({ hub, dir, opened }) => {
  await showOf(hub, dir); const p = hub.window.page;
  await p.evaluate(() => { window.open('https://example.invalid/p'); });
  await until(() => opened.includes('https://example.invalid/p'), 5000, 'opened'); await until(() => p.context().pages().length === 1, 5000, 'one page');
});

winTest('W5: an external navigation and an external fetch are aborted', async ({ hub, dir, opened, origin }) => {
  await showOf(hub, dir); const p = hub.window.page; await until(async () => p.url() === origin + '/', 5000, 'url');
  await p.evaluate(() => { location.href = 'https://example.invalid/n'; });
  await until(() => opened.includes('https://example.invalid/n'), 5000, 'opened'); await sleep(500);
  assert.ok(p.url().startsWith(origin)); const n = opened.length;
  assert.equal(await p.evaluate(() => fetch('https://example.invalid/f').then(() => 'ok', () => 'rejected')), 'rejected');
  assert.equal(opened.length, n);
});

winTest('W6: every launch attempt fails: failed reply with a link that redeems', async ({ hub, dir, calls, origin }) => {
  const r = await showOf(hub, dir);
  assert.deepEqual(calls, [undefined, 'chrome', 'msedge']);
  assert.deepEqual({ t: r.t, state: r.state, why: r.why }, { t: 'show', state: 'failed', why: 'no browser' });
  assert.match(r.url, new RegExp('^' + origin + '/#t=[A-Za-z0-9_-]{22}$'));
  const u = await wsUi(hub, { t: 'ticket', v: r.url.split('#t=')[1] }); assert.equal((await u.next()).t, 'session');
}, { launchFn: async () => { throw new Error('no browser'); } });

winTest('W8: a new page with no opener (Dock reopen, Cmd+N) is closed at once; the window stays', async ({ hub, dir }) => {
  await showOf(hub, dir); const p = hub.window.page, ctx = p.context(), cdp = await ctx.newCDPSession(p);
  const t0 = Date.now(); await cdp.send('Target.createTarget', { url: 'about:blank', newWindow: true });
  await until(() => ctx.pages().length === 1, 1500, 'opener-less page closed'); assert.ok(Date.now() - t0 < 1500);
  await sleep(300); assert.equal(ctx.pages().length, 1); assert.ok(!p.isClosed()); assert.equal(ctx.pages()[0], p);
});

winTest('W8b: a popup with an opener is left to the popup path; the window page survives', async ({ hub, dir, opened }) => {
  await showOf(hub, dir); const p = hub.window.page;
  await p.evaluate(() => { window.open('https://example.invalid/q'); });
  await until(() => opened.includes('https://example.invalid/q'), 5000, 'opened'); await until(() => p.context().pages().length === 1, 5000, 'one page');
  assert.ok(!p.isClosed());
});

winTest('W9: closing the window with no run connected stops the hub', async ({ hub, dir }) => {
  await showOf(hub, dir); const info = path.join(dir, 'ui.json'); assert.ok(fs.existsSync(info));
  await hub.window.page.close();
  await Promise.race([hub.closed, sleep(5000).then(() => { throw new Error('hub did not close'); })]);
  assert.ok(!fs.existsSync(info));
});

winTest('W9b: closing the window with a run connected keeps the hub, and the run says how to reopen it', async ({ hub, dir }) => {
  const { closedHint } = await import('../src/cli-window.mjs');
  const live = await clientOn(dir, { interactive: false }), said = []; closedHint(live, m => said.push(m));
  try {
    await showOf(hub, dir); await until(() => live.viewers() > 0, 5000, 'window viewer'); assert.deepEqual(said, []);
    await hub.window.page.close(); await sleep(1500);
    assert.ok(fs.existsSync(path.join(dir, 'ui.json'))); assert.equal(live.hub.state, 'connected');
    assert.deepEqual(said, ['the e2ebot window was closed; run "npx e2ebot" to open it again']);
  } finally { await live.close(); }
  assert.equal(said.length, 1); // closing the run prints nothing more
});

winTest('W9d: stopping the hub sends no reopen hint', async ({ hub, dir }) => {
  const { closedHint } = await import('../src/cli-window.mjs');
  const live = await clientOn(dir, { interactive: false }), said = []; closedHint(live, m => said.push(m));
  try {
    await showOf(hub, dir); await until(() => live.viewers() === 1, 5000, 'window viewer');
    const viewerGone = new Promise(r => { live.onViewers(w => { if (!w) r(); }); });
    const closeWindow = hub.window.close.bind(hub.window);
    hub.window.close = async () => { await closeWindow(); await Promise.race([viewerGone, sleep(2000)]); await sleep(1500); }; // a slow window teardown
    const ctl = await connectHub({ dir, role: 'ctl', path: '/ctl', onMessage: () => {} });
    ctl.ws.send(JSON.stringify({ t: 'stop', reason: 'cli' }));
    await until(() => live.hub.state !== 'connected', 8000, 'run leaves the hub'); await sleep(1500);
    assert.deepEqual(said, []);
  } finally { await live.close(); }
});

winTest('W9c: hub.close() closes the window once, without errors', async ({ hub, dir }) => {
  await showOf(hub, dir); const ctx = hub.window.page.context(); let closes = 0; ctx.on('close', () => closes++);
  await hub.close(); await sleep(300); assert.equal(closes, 1); await hub.close();
});

test('app window W7: bare CLI with --no-open prints a link that redeems, then stop', async () => {
  const dir = hubDir(), env = { ...process.env, E2EBOT_STATE_DIR: dir, E2EBOT_HUB_PORT: '0', E2EBOT_OPEN: '0' };
  const out = await new Promise((res, rej) => { const c = spawn(process.execPath, [BIN, '--no-open'], { env }); let b = ''; c.stdout.on('data', d => { b += d; }); c.on('exit', code => res({ code, b })); setTimeout(() => { c.kill(); rej(new Error('bare CLI took over 10 s')); }, 10000).unref(); });
  try {
    assert.equal(out.code, 0, out.b); const m = /UI link \(single use, 60 s\): http:\/\/127\.0\.0\.1:(\d+)\/#t=([A-Za-z0-9_-]{22})/.exec(out.b); assert.ok(m, out.b);
    const u = await wsUi({ port: Number(m[1]) }, { t: 'ticket', v: m[2] }); assert.equal((await u.next()).t, 'session');
  } finally {
    const k = await connectHub({ dir, role: 'ctl', path: '/ctl', onMessage: () => {} }).catch(() => null);
    if (k) { const bye = new Promise(r => k.ws.once('message', r)); k.ws.send('{"t":"stop","reason":"cli"}'); await bye; await until(() => !fs.existsSync(path.join(dir, 'ui.json')), 5000, 'hub gone'); }
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

const cliHub = dir => ({ ...process.env, E2EBOT_STATE_DIR: dir, E2EBOT_HUB_PORT: '0', E2EBOT_OPEN: '0' });
const cliOut = (args, env) => new Promise((res, rej) => { const c = spawn(process.execPath, [BIN, ...args], { env }); let o = '', e = ''; c.stdout.on('data', d => { o += d; }); c.stderr.on('data', d => { e += d; }); c.on('exit', code => res({ code, o, e })); setTimeout(() => { c.kill(); rej(new Error('CLI took over 15 s')); }, 15000).unref(); });
const alive = pid => { try { process.kill(pid, 0); return true; } catch { return false; } };

test('CLI stop: no hub exits 0; a running hub stops (pid gone, port closed, stopped.json); bad usage exits 2', async () => {
  const dir = hubDir(), env = cliHub(dir);
  try {
    let r = await cliOut(['stop'], env); assert.equal(r.code, 0, r.e); assert.match(r.o, /\[e2ebot\] no hub running/);
    for (const a of [['stop', 'x'], ['stop', '--no-open'], ['stop', '--port', '3000']]) assert.equal((await cliOut(a, env)).code, 2, a.join(' '));
    r = await cliOut(['--no-open'], env); assert.equal(r.code, 0, r.e);
    const m = /http:\/\/127\.0\.0\.1:(\d+)\//.exec(r.o); assert.ok(m, r.o); const port = Number(m[1]);
    const pid = JSON.parse(fs.readFileSync(path.join(dir, 'ui.json'), 'utf8')).pid; assert.ok(alive(pid));
    r = await cliOut(['stop'], env); assert.equal(r.code, 0, r.e); assert.match(r.o, new RegExp(`\\[e2ebot\\] hub stopped \\(pid ${pid}\\)`));
    assert.ok(!alive(pid), 'hub pid gone'); assert.ok(fs.existsSync(path.join(dir, 'stopped.json')), 'stopped.json');
    await assert.rejects(new Promise((res, rej) => { const s = net.connect(port, '127.0.0.1', () => { s.destroy(); res(); }); s.on('error', rej); }), 'port closed');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});


test('site: landing and 404 pages clear tokens from the address bar', async () => {
  const root = path.join(ROOT, 'site');
  const types = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml' };
  const csp = /Content-Security-Policy:\s*(.+)/.exec(fs.readFileSync(path.join(root, '_headers'), 'utf8'))[1].trim();
  const server = http.createServer((q, r) => {
    let p = decodeURIComponent(q.url.split('?')[0]); if (p === '/') p = '/index.html';
    const f = path.join(root, p), ok = f.startsWith(root + '/') && fs.existsSync(f) && fs.statSync(f).isFile();
    r.writeHead(ok ? 200 : 404, { 'Content-Type': types[path.extname(ok ? f : '404.html')], 'Content-Security-Policy': csp });
    r.end(fs.readFileSync(ok ? f : path.join(root, '404.html')));
  });
  await new Promise(res => server.listen(0, '127.0.0.1', res));
  const base = `http://127.0.0.1:${server.address().port}`;
  const br = await launchChromium();
  try {
    const errors = [];
    const cases = [['//example.invalid/legacy?token=a#t', 404, '//example.invalid/legacy'], ['/local#control=probe', 404, '/local'], ['/?port=1#control=probe', 200, '/'], ['/nope?token=a', 404, '/nope']];
    for (const [url, status, href] of cases) {
      const page = await br.newPage();
      page.on('pageerror', e => errors.push(`${url}: ${e.message}`));
      const resp = await page.goto(base + url, { waitUntil: 'load' });
      assert.equal(resp.status(), status, url);
      assert.equal(await page.evaluate(() => location.href), base + href, url);
      await page.close();
    }
    assert.deepEqual(errors, []);
    assert.ok(!/id=["']upgrade["']/.test(fs.readFileSync(path.join(root, 'index.html'), 'utf8')), 'no #upgrade');
  } finally { await br.close(); await new Promise(res => server.close(res)); }
});

test('site: the deploy script stages both pages with cache-busted landing.js and css, and no _redirects', () => {
  const env = { ...process.env, DRY_RUN: '1' }; delete env.CLOUDFLARE_API_TOKEN; delete env.CLOUDFLARE_ACCOUNT_ID;
  // The staged dir is deleted on exit; the script itself exits 1 when a page lacks landing.js?v= or landing.css?v=, so exit 0 proves the cache-bust.
  const out = execFileSync('bash', [path.join(ROOT, 'scripts/deploy-site.sh')], { env, encoding: 'utf8' });
  assert.match(out, /^staged: /m);
  assert.match(out, /\.\/index\.html$/m); assert.match(out, /\.\/404\.html$/m);
  assert.doesNotMatch(out, /_redirects/);
});

test('hub client: a stop during a rejoin adoption does not start a second rejoin loop', async () => {
  const G1 = 'c'.repeat(32), G2 = 'd'.repeat(32); let fh1, fh2;
  fh1 = await fhRun(ws => { ws.on('message', d => { if (/"t":"base"/.test(d.toString())) { writePrivateJson(path.join(fh1.dir, 'stopped.json'), { list: [{ generation: G1, ts: Date.now() }] }); ws.send('{"t":"bye","reason":"stop"}'); ws.close(1000); } }); }, { gen: G1 });
  const live = createHubClient({ dir: fh1.dir, interactive: false, log: () => {}, timing: { ...fastT, rejoinMs: 80 }, _spawn: () => { throw new Error('no spawn'); } });
  const orig = console.error; console.error = () => {};
  try {
    await live.listen(); await until(() => live.hub.state === 'log-only', 4000, 'log-only 1');
    fh2 = await fhRun(ws => {
      ws.send('{"t":"bye","reason":"stop"}');
      ws.on('message', d => { if (/"t":"run"/.test(d.toString())) writePrivateJson(path.join(fh1.dir, 'stopped.json'), { list: [{ generation: G1, ts: 1 }, { generation: G2, ts: 2 }] }); });
    }, { gen: G2 });
    fs.writeFileSync(path.join(fh1.dir, 'ui.json'), fs.readFileSync(path.join(fh2.dir, 'ui.json')), { mode: 0o600 });
    await until(() => msgsOf(fh2).filter(m => m.t === 'run').length === 1 && live.hub.state === 'log-only', 4000, 'stopped by fh2');
    await sleep(30);
    assert.equal(live._test.timers(), 1, 'expected 1 rejoin timer, got ' + live._test.timers());
  } finally { console.error = orig; await live.close(); await fh1.stop(); await fh2?.stop(); }
});

test('hub client: a loss after a rejoin while a superseded drive() is sleeping still reconnects', async () => {
  const dir = hubDir(); let proc, fh2;
  const live = createHubClient({ dir, interactive: false, log: () => {}, timing: { ...fastT, backoffMs: 1000, backoffMax: 1000, rejoinMs: 30 }, _spawn: () => (proc = fakeProc()) });
  const orig = console.error; console.error = () => {};
  try {
    await live.listen(); await until(() => proc, 2000, 'spawn');
    proc.emit('exit', 76);
    await until(() => live.hub.state === 'log-only', 2000, 'log-only');
    fh2 = await fhRun((ws, i) => { if (i === 1) ws.on('message', d => { if (/"t":"base"/.test(d.toString())) setTimeout(() => ws.close(4010), 40); }); }, { gen: 'd'.repeat(32) });
    fs.writeFileSync(path.join(dir, 'ui.json'), fs.readFileSync(path.join(fh2.dir, 'ui.json')), { mode: 0o600 });
    await until(() => live.hub.state === 'connected', 2000, 'rejoined fh2');
    await until(() => msgsOf(fh2).filter(m => m.t === 'run').length >= 2 && live.hub.state === 'connected', 3000, 'reconnected to fh2 after the loss');
  } finally { console.error = orig; await live.close(); await fh2?.stop(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('enterShows: Enter still opens the window after a hub stop and rejoin', async () => {
  const { enterShows } = await import('../src/cli-window.mjs');
  const G1 = 'c'.repeat(32), G2 = 'd'.repeat(32); let fh1, fh2, shows = 0;
  fh1 = await fhRun(ws => { ws.on('message', d => { if (/"t":"base"/.test(d.toString())) { writePrivateJson(path.join(fh1.dir, 'stopped.json'), { list: [{ generation: G1, ts: Date.now() }] }); ws.send('{"t":"bye","reason":"stop"}'); ws.close(1000); } }); }, { gen: G1 });
  const live = createHubClient({ dir: fh1.dir, interactive: false, log: () => {}, timing: fastT, _spawn: () => { throw new Error('no spawn'); } });
  const input = new EventEmitter(), signals = new EventEmitter(), orig = console.error; console.error = () => {};
  const stopKeys = enterShows(live, { input, signals, foreground: () => true, say: () => {}, show: async () => { shows++; return { state: 'open' }; } });
  try {
    await live.listen(); await until(() => live.hub.state === 'log-only', 4000, 'log-only');
    assert.equal(live.hub.waiting, true); input.emit('data', '\n'); assert.equal(shows, 0, 'Enter is ignored while the run waits for a hub');
    fh2 = await fhRun(() => {}, { gen: G2 });
    fs.writeFileSync(path.join(fh1.dir, 'ui.json'), fs.readFileSync(path.join(fh2.dir, 'ui.json')), { mode: 0o600 });
    await until(() => live.hub.state === 'connected', 4000, 'rejoined');
    input.emit('data', '\n');
    assert.equal(shows, 1, 'Enter should open the window after rejoining');
  } finally { console.error = orig; stopKeys(); await live.close(); await fh1.stop(); await fh2?.stop(); }
});

test('readStoppedStrict fails closed on a dangling symlink, a symlink and a directory', () => {
  const dir = hubDir();
  try {
    fs.symlinkSync(path.join(dir, 'missing'), path.join(dir, 'stopped.json'));
    assert.equal(readStoppedStrict(dir), null);
    fs.rmSync(path.join(dir, 'stopped.json')); assert.equal(readStoppedStrict(dir)?.size, 0, 'absent: empty set');
    fs.mkdirSync(path.join(dir, 'stopped.json')); assert.equal(readStoppedStrict(dir), null, 'a directory');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('hub client: an unreadable stopped.json during the wait gets no run at the next hub', async () => {
  const G1 = 'c'.repeat(32), G2 = 'd'.repeat(32); let fh1, fh2;
  fh1 = await fhRun(ws => { ws.on('message', d => { if (/"t":"base"/.test(d.toString())) { writePrivateJson(path.join(fh1.dir, 'stopped.json'), { list: [{ generation: G1, ts: Date.now() }] }); ws.send('{"t":"bye","reason":"stop"}'); ws.close(1000); } }); }, { gen: G1 });
  const live = createHubClient({ dir: fh1.dir, interactive: false, log: () => {}, timing: fastT, _spawn: () => { throw new Error('no spawn'); } });
  const orig = console.error; console.error = () => {};
  try {
    await live.listen(); await until(() => live.hub.state === 'log-only', 4000, 'log-only');
    const sf = path.join(fh1.dir, 'stopped.json'); fs.rmSync(sf); fs.mkdirSync(sf);
    fh2 = await fhRun(() => {}, { gen: G2 });
    fs.writeFileSync(path.join(fh1.dir, 'ui.json'), fs.readFileSync(path.join(fh2.dir, 'ui.json')), { mode: 0o600 });
    await sleep(400);
    assert.equal(msgsOf(fh2).filter(m => m.t === 'run').length, 0, 'no run at the next hub'); assert.equal(live.hub.state, 'log-only');
  } finally { console.error = orig; await live.close(); await fh1.stop(); await fh2?.stop(); }
});

hubTest('B4 T39: Take control and Reload live on the tab; a thumbnail takes its own tab; popup follow moves the buttons', async ({ hub, dir, page }) => {
  const r = await hubRun(hub, dir, { tabs: ['a', 'b'].map(t => tabRec(t, 0, { win: 'w0' })) });
  const p = await (await page()).open(); await p.setViewportSize({ width: 1440, height: 900 }); await p.waitForFunction(() => document.querySelectorAll('.tile').length === 2);
  assert.equal(await p.evaluate(() => [...document.querySelectorAll('.bar button')].map(b => b.getAttribute('aria-label')).join()), 'Pin browser');
  await p.locator('.tile[data-tab="b"]').hover(); await p.locator('.tile[data-tab="b"] .take').click();
  await until(() => r.of('take').length === 1, 3000, 'take b'); assert.equal(r.of('take')[0].tabId, 'b', 'the thumbnail takes its own tab');
  r.reply(r.of('take')[0], { lease: 1 }); await p.waitForSelector('.row.ctl');
  const shown = () => p.evaluate(() => [...document.querySelectorAll('.tile')].sort((x, y) => x.dataset.tab.localeCompare(y.dataset.tab)).map(t => t.dataset.tab + ':' + [...t.querySelectorAll('.take,.reload')].filter(b => !b.hidden && b.getAttribute('aria-label') !== 'Take control').map(b => b.getAttribute('aria-label')).join('+')).join());
  assert.equal(await shown(), 'a:,b:Reload+Give back to the bot', 'Reload and Give back show on the controlled tab only');
  assert.equal(await p.evaluate(() => document.querySelector('.tile.active').dataset.tab), 'b');
  await p.locator('.tile[data-tab="b"] .take').click(); await until(() => r.of('release').length === 1, 3000, 'release');
  r.reply(r.of('release')[0], {}); await p.waitForFunction(() => !document.querySelector('.row.ctl'));
  assert.equal(await shown(), 'a:,b:');
  r.put(tabRec('pop', 0, { win: 'w0', opener: 'b' })); evOf(r, 'b', 'node:popup', { opened: 'pop' }); await p.waitForFunction(() => document.querySelector('.main .tile').dataset.tab === 'pop');
  await p.locator('.main .take').click(); await until(() => r.of('take').length === 2, 3000, 'take pop'); assert.equal(r.of('take')[1].tabId, 'pop');
  r.reply(r.of('take')[1], { lease: 2 }); await p.waitForSelector('.row.ctl');
  assert.equal(await shown(), 'a:,b:,pop:Reload+Give back to the bot', 'after a popup follow the buttons show on the popup tab');
});

hubTest('B4 T40: Take control on another thumbnail hands control to that tab', async ({ hub, dir, page }) => {
  const r = await hubRun(hub, dir, { tabs: ['a', 'b'].map(t => tabRec(t, 0, { win: 'w0' })) });
  const p = await (await page()).open(); await p.setViewportSize({ width: 1440, height: 900 }); await p.waitForFunction(() => document.querySelectorAll('.tile').length === 2);
  await p.locator('.main .take').click(); await until(() => r.of('take').length === 1, 3000, 'take a');
  await p.locator('.strip .tile').hover(); await p.locator('.strip .take').click();
  r.reply(r.of('take')[0], { lease: 1 }); await until(() => r.of('release').length === 1, 3000, 'release a');
  r.reply(r.of('release')[0], {}); await until(() => r.of('take').length === 2, 3000, 'take b');
  assert.equal(r.of('take')[1].tabId, 'b');
});

hubTest('B4 T41: a blocked thumbnail of a non-interactive run has no Take control', async ({ hub, dir, page }) => {
  await hubRun(hub, dir, { interactive: false, tabs: [tabRec('a', 0, { win: 'w0' }), tabRec('b', 1, { win: 'w0' })] });
  const p = await (await page()).open(); await p.waitForSelector('.strip .tile.blocked');
  assert.equal(await p.locator('.strip .tile.blocked .take').evaluate(b => b.hidden), true);
});

// ---- run colors (one color per test) ----
const G = c => 'g-' + c.repeat(16);
test('colors 1: concurrent groups get different colors, a group shares one, the lowest free index is reused, an older hello is its own group', () => relayHub(async (hub, dir) => {
  const a1 = await fakeRun(hub, dir, { group: G('a') }), b1 = await fakeRun(hub, dir, { group: G('b') }), a2 = await fakeRun(hub, dir, { group: G('a') }), old = await fakeRun(hub, dir, { proto: [1, 1] });
  const u = await fakeUi(hub, dir); const by = Object.fromEntries(u.of('runs')[0].list.map(x => [x.run, x]));
  assert.deepEqual([a1, b1, a2, old].map(r => by[r.conn].color), [0, 1, 0, 2]);
  assert.deepEqual([a1, b1, a2].map(r => by[r.conn].group), [G('a'), G('b'), G('a')]); assert.equal(by[old.conn].group, old.conn, 'no group: its own');
  b1.send({ t: 'bye', reason: 'end' }); await u.wait(m => m.t === 'run-removed' && m.run === b1.conn);
  const c1 = await fakeRun(hub, dir, { group: G('c') }); await u.wait(m => m.t === 'run-added' && m.run === c1.conn); assert.equal(u.of('run-added').find(m => m.run === c1.conn).color, 1, 'the freed index');
  a1.send({ t: 'bye', reason: 'end' }); await u.wait(m => m.t === 'run-removed' && m.run === a1.conn);
  const a3 = await fakeRun(hub, dir, { group: G('a') }); await u.wait(m => m.t === 'run-added' && m.run === a3.conn); assert.equal(u.of('run-added').find(m => m.run === a3.conn).color, 0, 'a2 still holds the group');
  stop(u, a2, a3, old, c1);
}, { idleMs: 60000 }));

test('colors 2: more than 12 live groups wrap around the palette', () => relayHub(async (hub, dir) => {
  const rs = []; for (let i = 0; i < 13; i++) rs.push(await fakeRun(hub, dir, { group: 'g-' + i.toString(16).padStart(16, '0') }));
  const u = await fakeUi(hub, dir); const list = u.of('runs')[0].list;
  assert.deepEqual(rs.map(r => list.find(x => x.run === r.conn).color), [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 0]); // all 12 in use: 12 live groups % 12
  stop(u, ...rs);
}, { idleMs: 60000 }));

test('colors 3: an invalid group, or a group on protocol 1, ends the run (fail closed)', async () => {
  for (const [what, o] of [['no hex', { group: 'g-zzzzzzzzzzzzzzzz' }], ['short', { group: 'g-abc' }], ['number', { group: 5 }], ['upper', { group: 'g-AAAAAAAAAAAAAAAA' }], ['long', { group: 'g-' + 'a'.repeat(40) }], ['name', { group: 'my-test-name' }], ['proto 1 with group', { group: G('a'), proto: [1, 1] }]]) {
    await relayHub(async (hub, dir) => {
      const r = await fakeRun(hub, dir, o); assert.equal(await r.closed, 4400, what); const u = await fakeUi(hub, dir); assert.equal(u.of('runs')[0].list.length, 0, what); stop(u);
    }, { idleMs: 60000 });
  }
});

test('colors 4: the client sends a hash of the group, never the name; a protocol-1 hub gets none', async () => {
  const NAME = 'secret-test-name-' + crypto.randomBytes(3).toString('hex');
  await relayHub(async (hub, dir) => {
    const l1 = await clientOn(dir, { group: NAME }), l2 = await clientOn(dir, { group: NAME }), l3 = await clientOn(dir, {}), l4 = await clientOn(dir, { groupKey: 'pw:1' });
    const u = await fakeUi(hub, dir); const list = u.of('runs')[0].list, g = l => list.find(x => x.runId === l.runId);
    for (const l of [l1, l2, l3, l4]) assert.match(g(l).group, /^g-[0-9a-f]{16}$/);
    assert.equal(g(l1).group, g(l2).group); assert.equal(g(l1).color, g(l2).color);
    assert.equal(new Set([l1, l3, l4].map(l => g(l).group)).size, 3);
    assert.ok(!JSON.stringify(u.msgs).includes(NAME), 'the name never reaches a viewer'); stop(u);
    for (const l of [l1, l2, l3, l4]) await l.close();
  }, { idleMs: 60000 });
  const fh = await fakeHub((ws, { key, gen }) => { const sn = hello(ws, gen); ws.on('message', d => { const f = checkAuth(key, JSON.parse(d.toString()), { path: '/run', gen, sn, sp: [1, 1] }); if (f) ws.send(JSON.stringify(serverProof(key, f, 1, 'r1'))); }); });
  try {
    const live = createHubClient({ dir: fh.dir, group: NAME, interactive: false, log: () => {} }); await live.listen();
    await until(() => fh.got.some(m => /"t":"run"/.test(m)), 4000, 'run hello');
    const h = JSON.parse(fh.got.find(m => /"t":"run"/.test(m))); assert.ok(!('group' in h), 'protocol 1: no group'); assert.ok(!fh.got.join('').includes(NAME));
    await live.close();
  } finally { await fh.stop(); }
});

test('colors 8: createLive reads E2EBOT_GROUP', () => relayHub(async (hub, dir) => {
  const { createLive } = await import('../src/index.mjs');
  const saved = process.env.E2EBOT_GROUP; process.env.E2EBOT_GROUP = 'review-group';
  const a = createLive({ stateDir: dir, ui: true, runId: 'rv-a' }), b = createLive({ stateDir: dir, ui: true, runId: 'rv-b', group: 'review-group' });
  try {
    await a.listen(); await b.listen(); await until(() => a.hub.state === 'connected' && b.hub.state === 'connected', 5000, 'connected');
    const u = await fakeUi(hub, dir); const list = u.of('runs')[0].list, g = l => list.find(r => r.runId === l.runId).group;
    assert.equal(g(a), g(b), 'E2EBOT_GROUP is the default group'); stop(u);
  } finally { if (saved === undefined) delete process.env.E2EBOT_GROUP; else process.env.E2EBOT_GROUP = saved; for (const l of [a, b]) await l.close(); }
}, { idleMs: 60000 }));

test('colors 9: long group names that differ late stay distinct', () => relayHub(async (hub, dir) => {
  const x = await clientOn(dir, { group: 'x'.repeat(256) + 'a' }), y = await clientOn(dir, { group: 'x'.repeat(256) + 'b' });
  const u = await fakeUi(hub, dir); const list = u.of('runs')[0].list, g = l => list.find(r => r.runId === l.runId).group;
  assert.notEqual(g(x), g(y), 'names that share 256 chars stay distinct'); stop(u); await x.close(); await y.close();
}, { idleMs: 60000 }));

test('colors 5: a protocol-1 client works against the hub (own group, a color)', () => relayHub(async (hub, dir) => {
  const old = await fakeRun(hub, dir, { proto: [1, 1], tabs: [tabRec('t1')] }); const u = await fakeUi(hub, dir); const x = u.of('runs')[0].list[0];
  assert.equal(x.run, old.conn); assert.equal(typeof x.color, 'number'); assert.equal(x.group, old.conn); stop(u, old);
}, { idleMs: 60000 }));

hubTest('colors 6: the UI orders runs by group, ignores an out-of-range color and group, and tints rows', async ({ hub, dir, page }) => {
  const a1 = await hubRun(hub, dir, { label: 'A1', group: G('a'), tabs: [tabRec('t1')] }), b1 = await hubRun(hub, dir, { label: 'B1', group: G('b'), tabs: [tabRec('t1')] });
  const p = await (await page()).open(); await p.waitState('live');
  const a2 = await hubRun(hub, dir, { label: 'A2', group: G('a'), tabs: [tabRec('t1')] });
  await p.waitForFunction(() => document.querySelectorAll('section.run').length === 3 && document.querySelectorAll('.row').length === 3);
  const order = () => p.evaluate(() => [...document.querySelectorAll('.row .wl')].map(e => e.textContent.split(' ')[0]));
  assert.deepEqual(await order(), ['A1', 'A2', 'B1']);
  assert.deepEqual(await p.evaluate(() => [...document.querySelectorAll('.row')].map(r => r.dataset.c)), ['0', '0', '1']);
  assert.equal(await p.evaluate(() => document.querySelectorAll('.row .gdot').length), 3);
  assert.notEqual(await p.evaluate(() => getComputedStyle(document.querySelector('.row .bar')).backgroundColor), 'rgb(49, 49, 49)');
  const c1 = await hubRun(hub, dir, { label: 'C1', group: G('c'), tabs: [tabRec('t1')] }); await p.waitForFunction(() => document.querySelectorAll('.row').length === 4);
  assert.deepEqual(await order(), ['A1', 'A2', 'B1', 'C1'], 'a new group goes last; rows of other groups stay');
  stop(a1, a2, b1, c1);
});

{ const h = uiHook(); hubTest('colors 7: an out-of-range or malformed color and group fail closed to the neutral look and an own group', async ({ hub, dir, page }) => {
  const r0 = await hubRun(hub, dir, { label: 'keep' }); const p = await (await page()).open(); await p.waitState('live');
  const bads = [12, -1, 1.5, '3', null, 99999999999, true];
  bads.forEach((color, i) => {
    const run = 'r9' + i; h.raw({ t: 'run-added', run, runId: 'bad' + i, label: 'bad' + i, interactive: false, color, group: i % 2 ? 'x'.repeat(65) : 5 });
    h.raw({ t: 'snapshot', run, n: 1, tabs: [tabRec('t1')], events: [] });
  });
  await p.waitForFunction(n => document.querySelectorAll('.row').length === n, bads.length);
  assert.equal(await p.evaluate(() => document.querySelectorAll('.row[data-c], .gdot').length), 0, 'neutral look');
  assert.equal(await p.evaluate(() => getComputedStyle(document.querySelector('.row .bar')).backgroundColor), 'rgb(49, 49, 49)');
  assert.deepEqual(await p.evaluate(() => [...document.querySelectorAll('.row .wl')].map(e => e.textContent.split(' ')[0])), [...bads.map((_, i) => 'bad' + i)], 'each its own group: arrival order');
  stop(r0);
}, { _test: h }); }
