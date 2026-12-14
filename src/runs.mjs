// Run registry and index server. Every run with a live server writes <stateDir>/runs/<runId>.json; the index server
// (ws://127.0.0.1:<port>/runs) tells the dashboard page which runs exist. Frames never pass through it: the page
// connects to each run's own live server.
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { WebSocketServer } from 'ws';
import { withLegacyEnv } from './legacy-env.mjs';

export const RUNS_PORT = 3223;
const MAX_FILE = 4096;
const MAX_LABEL = 120;
const MAX_BACKLOG = 1024 * 1024;
const MAX_LIST = 200;
const VERSION = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;

const BIN = fileURLToPath(new URL('../bin/e2ebot.mjs', import.meta.url));

export const stateDir = () => process.env.E2EBOT_STATE_DIR || path.join(os.homedir(), '.e2ebot');
const runsDir = () => path.join(stateDir(), 'runs');

/** Strips control characters, trims, caps at 120 characters. */
export const cleanLabel = s => String(s ?? '').replace(/[\p{Cc}\u2028\u2029]/gu, '').trim().slice(0, MAX_LABEL);

// The runs directory, created private, or null (fail closed) with one warning when it cannot be trusted.
let warnedDir = false;
function ensureDir() {
  const dir = runsDir();
  try {
    fs.mkdirSync(stateDir(), { recursive: true, mode: 0o700 });
    for (const d of [stateDir(), dir]) {
      if (d === dir) { try { fs.mkdirSync(d, { mode: 0o700 }); } catch (e) { if (e.code !== 'EEXIST') throw e; } }
      const st = fs.lstatSync(d);
      if (st.isSymbolicLink()) throw new Error(`${d} is a symlink`);
      if (!st.isDirectory()) throw new Error(`${d} is not a directory`);
      if (typeof process.getuid === 'function' && st.uid !== process.getuid()) throw new Error(`${d} is owned by another user`);
    }
    fs.chmodSync(dir, 0o700);
    return dir;
  } catch (e) {
    if (!warnedDir) { warnedDir = true; console.error('[e2ebot] run registry disabled: ' + e.message); }
    return null;
  }
}

export const stateHash = () => crypto.createHash('sha256').update(path.resolve(stateDir())).digest('hex').slice(0, 12);
const alive = pid => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };
const warnOnce = msg => { if (!warnedDir) { warnedDir = true; console.error('[e2ebot] run registry disabled: ' + msg); } };
// One id rule for writer, reader and unregister: a plain file-name stem that never starts with a dot.
const ID_RE = /^[A-Za-z0-9_-][A-Za-z0-9._-]{0,63}$/;
const validId = id => typeof id === 'string' && ID_RE.test(id);
// Temp names start with a dot, so no valid id can match them.
const TMP_RE = /^\.tmp-\d+-[0-9a-f]{16}$/;
const TMP_MAX_AGE = 60000;
const ours = st => typeof process.getuid !== 'function' || st.uid === process.getuid();

// Reads one record file: a regular file of ours, not a symlink, within the size cap. Null otherwise.
// Opens without blocking (a FIFO swapped in after lstat cannot hang us) and reads at most MAX_FILE + 1 bytes.
function readRecord(f) {
  let fd;
  try {
    const l = fs.lstatSync(f);
    if (!l.isFile() || l.size > MAX_FILE || !ours(l)) return null;
    const c = fs.constants;
    fd = fs.openSync(f, c.O_RDONLY | (c.O_NOFOLLOW ?? 0) | (c.O_NONBLOCK ?? 0));
    const st = fs.fstatSync(fd);
    if (!st.isFile() || st.size > MAX_FILE || !ours(st) || st.ino !== l.ino || st.dev !== l.dev) return null;
    const buf = Buffer.alloc(MAX_FILE + 1); let n = 0;
    for (;;) {
      const k = fs.readSync(fd, buf, n, buf.length - n, null);
      if (k === 0) break;
      n += k;
      if (n > MAX_FILE) return null;
    }
    return JSON.parse(buf.toString('utf8', 0, n));
  } catch { return null; } finally { if (fd !== undefined) try { fs.closeSync(fd); } catch {} }
}

/** Writes this run's record; returns { remove() }. Never throws: without a trusted directory or a safe, free id nothing is registered. */
export function registerRun({ runId, port, label, origins }) {
  const none = { remove() {} };
  if (typeof runId !== 'string' || !validId(runId)) { warnOnce(`run id "${String(runId).slice(0, 40)}" is not usable as a file name; this run is not listed`); return none; }
  const dir = ensureDir();
  if (!dir) return none;
  const file = path.join(dir, runId + '.json');
  const tmp = path.join(dir, `.tmp-${process.pid}-${crypto.randomBytes(8).toString('hex')}`);
  let published = false;
  try {
    const rec = { v: 1, runId, pid: process.pid, port, label: cleanLabel(label), origins, startedAt: Date.now() };
    fs.writeFileSync(tmp, JSON.stringify(rec), { flag: 'wx', mode: 0o600 });
    fs.linkSync(tmp, file); // exclusive: never replaces another run's record
    published = true;
  } catch (e) {
    warnOnce(e.code === 'EEXIST' ? `run id ${runId} is already registered; this run is not listed` : e.message);
  } finally {
    try { fs.unlinkSync(tmp); } catch {} // the record stays published even if this fails
  }
  if (!published) return none;
  let removed = false;
  // Only removes the file while it still holds this run's pid and id.
  const unlink = () => { try { const r = readRecord(file); if (r && r.pid === process.pid && r.runId === runId) fs.unlinkSync(file); } catch {} };
  const onExit = () => unlink();
  process.on('exit', onExit);
  return { remove() { if (removed) return; removed = true; process.off('exit', onExit); unlink(); } };
}

const valid = r => r && typeof r === 'object' && validId(r.runId)
  && Number.isInteger(r.port) && r.port >= 1 && r.port <= 65535 && Number.isInteger(r.pid) && r.pid > 0
  && typeof r.label === 'string' && r.label.length <= MAX_LABEL && Array.isArray(r.origins) && r.origins.every(o => typeof o === 'string')
  && typeof r.startedAt === 'number' && Number.isFinite(r.startedAt);

/** Valid records of live runs. Invalid files are skipped; files of dead processes are removed. */
export function readRuns() {
  const dir = ensureDir();
  if (!dir) return [];
  let names; try { names = fs.readdirSync(dir); } catch { return []; }
  const out = [];
  for (const n of names) {
    const f = path.join(dir, n);
    if (n.startsWith('.')) { // leftover of an interrupted atomic write
      if (!TMP_RE.test(n)) continue;
      try { const st = fs.lstatSync(f); if (st.isFile() && ours(st) && Date.now() - st.mtimeMs > TMP_MAX_AGE) fs.unlinkSync(f); } catch {}
      continue;
    }
    if (!n.endsWith('.json')) continue;
    try {
      const r = readRecord(f);
      if (!valid(r) || r.runId + '.json' !== n) continue;
      if (!alive(r.pid)) { try { fs.unlinkSync(f); } catch {} continue; }
      out.push(r);
    } catch {}
  }
  return out.sort((a, b) => a.startedAt - b.startedAt);
}

/** `<folder>` plus ` · <branch>` when the folder is in a git checkout. Reads .git files only; never throws. */
export function defaultLabel(cwd = process.cwd()) {
  let base = '';
  try {
    base = path.basename(cwd);
    let dir = path.resolve(cwd);
    for (;;) {
      const g = path.join(dir, '.git');
      let st = null; try { st = fs.lstatSync(g); } catch {}
      if (st) {
        let gitdir = g;
        if (st.isFile()) {
          const m = /^gitdir:\s*(.+)$/m.exec(fs.readFileSync(g, 'utf8'));
          if (!m) break;
          gitdir = path.resolve(dir, m[1].trim());
        }
        const head = fs.readFileSync(path.join(gitdir, 'HEAD'), 'utf8').trim();
        const ref = /^ref:\s*refs\/heads\/(.+)$/.exec(head);
        const branch = ref ? ref[1] : /^[0-9a-f]{40,64}$/i.test(head) ? head.slice(0, 7) : '';
        return cleanLabel(branch ? `${base} · ${branch}` : base);
      }
      const up = path.dirname(dir);
      if (up === dir) break;
      dir = up;
    }
  } catch {}
  return cleanLabel(base);
}

/**
 * The index server: ws://127.0.0.1:<port>/runs sends { type: 'runs', runs } to each viewer (only the runs that list the
 * viewer's Origin), on connect and whenever that list changes. GET /status answers for health checks.
 * A socket opened on /runs?peek=1 (the banner of a single-run page) gets the same list but is not a viewer: it is not
 * counted in /status `viewers` and does not keep an idle index alive.
 */
export function createRunsIndex({ port = RUNS_PORT, origins, idleMs = 600000, pollMs = 1000, pingMs = 10000, onIdle } = {}) {
  const allowedSet = new Set((Array.isArray(origins) ? origins : String(origins || withLegacyEnv().E2EBOT_ORIGINS || 'https://e2ebot.ai').split(',')).map(s => s.trim()).filter(Boolean).map(s => new URL(s).origin));
  let boundPort = null, closed = false, runs = [], emptySince = Date.now(), timer = null;
  const clients = new Set();
  const viewers = () => { let n = 0; for (const c of clients) if (!c.peek) n++; return n; };
  const hostOk = req => boundPort !== null && req.headers.host === `127.0.0.1:${boundPort}`;
  const server = http.createServer((req, res) => {
    if (req.method === 'GET' && req.url === '/status' && hostOk(req)) {
      emptySince = Date.now(); // a health check counts as activity: a just-confirmed index does not exit right away
      return res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ app: 'e2ebot-runs', version: VERSION, runs: runs.length, viewers: viewers(), stateHash: stateHash(), origins: [...allowedSet] }));
    }
    res.writeHead(404).end();
  });
  const wss = new WebSocketServer({
    server, path: '/runs', maxPayload: 1024,
    verifyClient: ({ req, origin }, cb) => (!closed && origin && allowedSet.has(origin) && hostOk(req)) ? cb(true) : cb(false, 403, 'Forbidden'),
  });
  wss.on('error', () => {});
  const visible = ws => runs.filter(r => r.origins.includes(ws.origin)).slice(-MAX_LIST).map(({ runId, port: p, label, startedAt }) => ({ runId, port: p, label, startedAt }));
  const push = ws => {
    if (ws.readyState !== 1) return;
    const msg = JSON.stringify({ type: 'runs', runs: visible(ws) });
    if (ws.bufferedAmount + Buffer.byteLength(msg) > MAX_BACKLOG) { ws.terminate(); return; } // a stalled viewer is dropped
    if (msg !== ws.last) { ws.last = msg; ws.send(msg); }
  };
  wss.on('connection', (ws, req) => {
    ws.origin = req.headers.origin; ws.peek = req.url === '/runs?peek=1'; ws.last = null; ws.alive = true; clients.add(ws);
    ws.on('pong', () => { ws.alive = true; });
    ws.on('close', () => clients.delete(ws)); ws.on('error', () => {}); ws.on('message', () => {});
    runs = readRuns(); push(ws);
  });
  let hb = null;
  const beat = () => { for (const c of clients) { if (!c.alive) { c.terminate(); continue; } c.alive = false; try { c.ping(); } catch {} } };
  const tick = () => {
    runs = readRuns();
    for (const c of clients) push(c);
    if (runs.length || viewers()) emptySince = Date.now();
    else if (Date.now() - emptySince >= idleMs) { clearInterval(timer); clearInterval(hb); onIdle?.(); }
  };
  return {
    server, wss,
    get port() { return boundPort ?? port; },
    listen() {
      return new Promise((res, rej) => {
        const onErr = e => { server.off('listening', onOk); rej(e.code === 'EADDRINUSE' ? Object.assign(new Error(`e2ebot: port ${port} is in use`), { code: e.code }) : e); };
        const onOk = () => { server.off('error', onErr); boundPort = server.address().port; runs = readRuns(); emptySince = Date.now(); timer = setInterval(tick, pollMs); timer.unref?.(); hb = setInterval(beat, pingMs); hb.unref?.(); res(boundPort); };
        server.once('error', onErr).once('listening', onOk).listen(port, '127.0.0.1');
      });
    },
    async close() {
      closed = true; clearInterval(timer); clearInterval(hb);
      for (const c of clients) { try { c.terminate(); } catch {} }
      await new Promise(r => wss.close(() => r()));
      await new Promise(r => { if (!server.listening) return r(); server.close(() => r()); server.closeAllConnections?.(); });
    },
  };
}

/** GET /status of 127.0.0.1:<port>: { kind: 'index', ...status } (an e2ebot runs index), { kind: 'none' } (nothing listens) or { kind: 'other' }. */
export const indexStatus = port => new Promise(res => {
  const req = http.get({ host: '127.0.0.1', port, path: '/status', timeout: 1000 }, r => {
    let b = ''; r.setEncoding('utf8'); r.on('data', d => { if (b.length < 4096) b += d; });
    r.on('end', () => { try { const j = JSON.parse(b); res(r.statusCode === 200 && j?.app === 'e2ebot-runs' ? { kind: 'index', ...j } : { kind: 'other' }); } catch { res({ kind: 'other' }); } });
  });
  req.on('timeout', () => { req.destroy(); res({ kind: 'other' }); });
  req.on('error', e => res({ kind: e.code === 'ECONNREFUSED' ? 'none' : 'other' }));
});

/**
 * Makes sure a runs index listens on 127.0.0.1:<port>: when nothing does, starts one in the background (a detached
 * `e2ebot __runs-serve <port>` that allows `origins` and stops by itself after 10 minutes without runs or viewers).
 * `wait`: wait up to 5 s for it to answer. Returns the last status plus `pid` when it started one, and `problem`: why
 * this index cannot list a run of `origins` (null when it can, or when it did not answer yet).
 */
export async function ensureRunsIndex({ port = RUNS_PORT, origins, wait = false } = {}) {
  let st = await indexStatus(port), pid;
  if (st.kind === 'none') {
    const env = { ...process.env, E2EBOT_ORIGINS: origins.join(',') };
    try { const child = spawn(process.execPath, [BIN, '__runs-serve', String(port)], { detached: true, stdio: 'ignore', env }); child.on('error', () => {}); child.unref(); pid = child.pid; }
    catch (e) { return { ...st, problem: 'could not start it: ' + e.message }; }
    for (let t = Date.now(); wait && Date.now() - t < 5000 && st.kind !== 'index'; ) { await new Promise(r => setTimeout(r, 100)); st = await indexStatus(port); }
  }
  let problem = null;
  if (st.kind === 'other') problem = `port ${port} is in use by another program`;
  else if (st.kind === 'none') problem = wait ? `the runs index did not start on port ${port}` : null;
  else if (st.stateHash !== stateHash()) problem = `the runs index on port ${port} uses another state dir (E2EBOT_STATE_DIR)`;
  else if (!Array.isArray(st.origins) || !st.origins.includes(origins[0])) problem = `the runs index on port ${port} does not allow ${origins[0]} (E2EBOT_ORIGINS)`;
  return { ...st, pid, problem };
}
