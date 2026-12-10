// Run registry and index server. Every run with a live server writes <stateDir>/runs/<runId>.json; the index server
// (ws://127.0.0.1:<port>/runs) tells the dashboard page which runs exist. Frames never pass through it: the page
// connects to each run's own live server.
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { WebSocketServer } from 'ws';
import { withLegacyEnv } from './legacy-env.mjs';

export const RUNS_PORT = 8786;
const MAX_FILE = 4096;
const MAX_LABEL = 120;
const MAX_BACKLOG = 1024 * 1024;
const VERSION = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;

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
const SAFE_ID = /^[A-Za-z0-9._-]{1,64}$/;
const TMP_MAX_AGE = 60000;
const ours = st => typeof process.getuid !== 'function' || st.uid === process.getuid();

// Reads one record file: a regular file of ours, not a symlink, within the size cap. Null otherwise.
function readRecord(f) {
  let fd;
  try {
    const l = fs.lstatSync(f);
    if (!l.isFile() || l.size > MAX_FILE || !ours(l)) return null;
    fd = fs.openSync(f, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
    const st = fs.fstatSync(fd);
    if (!st.isFile() || st.size > MAX_FILE || !ours(st) || st.ino !== l.ino || st.dev !== l.dev) return null;
    return JSON.parse(fs.readFileSync(fd, 'utf8'));
  } catch { return null; } finally { if (fd !== undefined) try { fs.closeSync(fd); } catch {} }
}

/** Writes this run's record; returns { remove() }. Never throws: without a trusted directory or a safe, free id nothing is registered. */
export function registerRun({ runId, port, label, origins }) {
  const none = { remove() {} };
  if (typeof runId !== 'string' || !SAFE_ID.test(runId) || runId === '.' || runId === '..') { warnOnce(`run id "${String(runId).slice(0, 40)}" is not usable as a file name; this run is not listed`); return none; }
  const dir = ensureDir();
  if (!dir) return none;
  const file = path.join(dir, runId + '.json');
  const tmp = path.join(dir, `.tmp-${process.pid}-${crypto.randomBytes(4).toString('hex')}`);
  try {
    const rec = { v: 1, runId, pid: process.pid, port, label: cleanLabel(label), origins, startedAt: Date.now() };
    fs.writeFileSync(tmp, JSON.stringify(rec), { flag: 'wx', mode: 0o600 });
    fs.linkSync(tmp, file); // exclusive: never replaces another run's record
    fs.unlinkSync(tmp);
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch {}
    warnOnce(e.code === 'EEXIST' ? `run id ${runId} is already registered; this run is not listed` : e.message);
    return none;
  }
  let removed = false;
  // Only removes the file while it still holds this run's pid and id.
  const unlink = () => { try { const r = readRecord(file); if (r && r.pid === process.pid && r.runId === runId) fs.unlinkSync(file); } catch {} };
  const onExit = () => unlink();
  process.on('exit', onExit);
  return { remove() { if (removed) return; removed = true; process.off('exit', onExit); unlink(); } };
}

const valid = r => r && typeof r === 'object' && typeof r.runId === 'string' && /^run-[a-z0-9-]{1,40}$/.test(r.runId)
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
    if (n.startsWith('.tmp-')) { // leftover of an interrupted atomic write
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
 */
export function createRunsIndex({ port = RUNS_PORT, origins, idleMs = 600000, pollMs = 1000, pingMs = 10000, onIdle } = {}) {
  const allowedSet = new Set((Array.isArray(origins) ? origins : String(origins || withLegacyEnv().E2EBOT_ORIGINS || 'https://e2e.bot').split(',')).map(s => s.trim()).filter(Boolean).map(s => new URL(s).origin));
  let boundPort = null, closed = false, runs = [], emptySince = Date.now(), timer = null;
  const clients = new Set();
  const hostOk = req => boundPort !== null && req.headers.host === `127.0.0.1:${boundPort}`;
  const server = http.createServer((req, res) => {
    if (req.method === 'GET' && req.url === '/status' && hostOk(req)) {
      emptySince = Date.now(); // a health check counts as activity: a just-confirmed index does not exit right away
      return res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ app: 'e2ebot-runs', version: VERSION, runs: runs.length, viewers: clients.size, stateHash: stateHash(), origins: [...allowedSet] }));
    }
    res.writeHead(404).end();
  });
  const wss = new WebSocketServer({
    server, path: '/runs', maxPayload: 1024,
    verifyClient: ({ req, origin }, cb) => (!closed && origin && allowedSet.has(origin) && hostOk(req)) ? cb(true) : cb(false, 403, 'Forbidden'),
  });
  wss.on('error', () => {});
  const visible = ws => runs.filter(r => r.origins.includes(ws.origin)).map(({ runId, port: p, label, startedAt }) => ({ runId, port: p, label, startedAt }));
  const push = ws => {
    if (ws.readyState !== 1) return;
    const msg = JSON.stringify({ type: 'runs', runs: visible(ws) });
    if (ws.bufferedAmount > MAX_BACKLOG) { ws.terminate(); return; } // a stalled viewer is dropped
    if (msg !== ws.last) { ws.last = msg; ws.send(msg); }
  };
  wss.on('connection', (ws, req) => {
    ws.origin = req.headers.origin; ws.last = null; ws.alive = true; clients.add(ws);
    ws.on('pong', () => { ws.alive = true; });
    ws.on('close', () => clients.delete(ws)); ws.on('error', () => {}); ws.on('message', () => {});
    runs = readRuns(); push(ws);
  });
  let hb = null;
  const beat = () => { for (const c of clients) { if (!c.alive) { c.terminate(); continue; } c.alive = false; try { c.ping(); } catch {} } };
  const tick = () => {
    runs = readRuns();
    for (const c of clients) push(c);
    if (runs.length || clients.size) emptySince = Date.now();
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
