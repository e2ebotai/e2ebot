// Mutual authentication of the hub's /run and /ctl sockets, and the client side (connectHub). Both sides prove they hold
// the key of ui.json (HMAC-SHA-256 over a transcript) before anything else is sent, so a stranger on 127.0.0.1 learns
// nothing and a fake hub gets nothing. The client never sends a byte after `auth` unless the hub's proof verifies.
import crypto from 'node:crypto';
import path from 'node:path';
import WebSocket from 'ws';
import { trustedDir, readPrivateJson } from './state-files.mjs';

// Protocol 2 adds `group` to the run hello (one color per test). A peer on protocol 1 still works: it has no group.
export const HUB_PROTO = 2;
export const HUB_RANGE = [1, 2];
export const APP = 'e2ebot-hub';
const ROLE_OF = { '/run': 'run', '/ctl': 'ctl' };
const HEX32 = /^[0-9a-f]{32}$/;
const int = (n, lo, hi) => Number.isInteger(n) && n >= lo && n <= hi;

/** True when `x` is a string of `len` base64url characters that round-trips (one canonical encoding). */
export const canon = (x, len) => typeof x === 'string' && x.length === len && /^[A-Za-z0-9_-]+$/.test(x) && Buffer.from(x, 'base64url').toString('base64url') === x;
/** True when `m` is a plain object with exactly the keys `ks`. */
export const exact = (m, ...ks) => !!m && typeof m === 'object' && !Array.isArray(m) && Object.keys(m).length === ks.length && ks.every(k => Object.hasOwn(m, k));
const range = r => Array.isArray(r) && r.length === 2 && int(r[0], 1, 1000) && int(r[1], 1, 1000) && r[0] <= r[1];
/** Constant-time comparison of two canonical base64url strings. */
const safeEq = (a, b) => { const x = Buffer.from(a, 'base64url'), y = Buffer.from(b, 'base64url'); return x.length === y.length && crypto.timingSafeEqual(x, y); };
const rand = n => crypto.randomBytes(n).toString('base64url');

/** The hub's ui.json, or null when the dir is not trusted or the file is missing, unsafe or malformed. */
export function readHubInfo(dir) {
  let real; try { real = trustedDir(dir, { create: false }); } catch { return null; }
  const r = readPrivateJson(path.join(real, 'ui.json'), 4096, { private: true });
  if (!r || typeof r !== 'object') return null;
  const ok = r.app === APP && int(r.pid, 1, Infinity) && int(r.port, 1024, 65535) && canon(r.key, 43)
    && typeof r.version === 'string' && r.version.length <= 32 && int(r.proto, 1, Infinity) && typeof r.generation === 'string' && HEX32.test(r.generation);
  return ok ? r : null;
}

const rng = r => `${r[0]}-${r[1]}`;
// kind: c (client auth), s (hub ok), x (hub reject). Every part is validated ASCII without `|`.
const transcript = (kind, f) => ['e2ebot/' + kind, f.role, f.path, f.gen, f.sn, f.cn, rng(f.cp), rng(f.sp), ...(kind === 's' ? [f.sel, f.conn] : [])].join('|');
/** HMAC of a handshake transcript as base64url. `f`: role, path, gen, sn, cn, cp, sp (and sel, conn for kind s). */
export const authMac = (key, kind, f) => crypto.createHmac('sha256', key).update(transcript(kind, f)).digest('base64url');

/** Highest protocol both ranges allow, or 0. */
export const selectProto = (cp, sp) => { const lo = Math.max(cp[0], sp[0]), hi = Math.min(cp[1], sp[1]); return hi >= lo ? hi : 0; };

export const serverHello = gen => { const sn = rand(16); return { sn, msg: { t: 'hello', gen, sn, sp: HUB_RANGE } }; };
/** Client side: the hello's { sn, sp } when it is well formed and names `gen`, else null. */
const checkHello = (m, gen) => exact(m, 't', 'gen', 'sn', 'sp') && m.t === 'hello' && m.gen === gen && canon(m.sn, 22) && range(m.sp) ? { sn: m.sn, sp: m.sp } : null;

/** Hub side: the transcript fields of a valid `auth` message for `ctx` ({ path, gen, sn, sp }), else null. */
export function checkAuth(key, msg, { path: p, gen, sn, sp }) {
  if (!exact(msg, 't', 'role', 'cn', 'proto', 'mac') || msg.t !== 'auth' || !Object.hasOwn(ROLE_OF, p) || msg.role !== ROLE_OF[p] || !canon(msg.cn, 22) || !canon(msg.mac, 43) || !range(msg.proto)) return null;
  const f = { role: msg.role, path: p, gen, sn, cn: msg.cn, cp: msg.proto, sp };
  return safeEq(authMac(key, 'c', f), msg.mac) ? f : null;
}
/** Hub side: the `ok` message (sel > 0) or the `reject` message (sel 0) for a checked auth `f`. */
export const serverProof = (key, f, sel, conn) => sel
  ? { t: 'ok', conn, proto: sel, mac: authMac(key, 's', { ...f, sel, conn }) }
  : { t: 'reject', why: 'proto', mac: authMac(key, 'x', f) };

/** Client side: { msg, f } for the `auth` message. `ctx`: role, path, gen, sn, sp, cp. */
export function clientAuth(key, ctx) {
  const f = { ...ctx, cn: rand(16) };
  return { f, msg: { t: 'auth', role: f.role, cn: f.cn, proto: f.cp, mac: authMac(key, 'c', f) } };
}
/** Client side: { conn, proto } for a verified `ok`, { reject: true } for a verified reject, else null. */
function checkServerProof(key, f, m) {
  if (exact(m, 't', 'conn', 'proto', 'mac') && m.t === 'ok') {
    const sel = selectProto(f.cp, f.sp);
    if (typeof m.conn !== 'string' || !new RegExp(`^${f.role === 'run' ? 'r' : 'k'}[0-9]{1,9}$`).test(m.conn) || !sel || m.proto !== sel || !canon(m.mac, 43)) return null;
    return safeEq(authMac(key, 's', { ...f, sel, conn: m.conn }), m.mac) ? { conn: m.conn, proto: sel } : null;
  }
  if (exact(m, 't', 'why', 'mac') && m.t === 'reject' && m.why === 'proto' && canon(m.mac, 43)) return safeEq(authMac(key, 'x', f), m.mac) ? { reject: true } : null;
  return null;
}

export class HubProtoError extends Error {
  /** `serverRange`: the [lo, hi] the hub signed in its hello (the reject is verified against it). */
  constructor(serverRange) { super('e2ebot: the hub does not speak a protocol version this client supports'); this.name = 'HubProtoError'; this.serverRange = serverRange; }
}

/**
 * Connects to the hub of `dir` as `role` on `path` ('/run' or '/ctl') and runs the mutual handshake. Resolves to
 * { ws, conn, proto, info }. Rejects with HubProtoError only after the hub's signed reject; any other failure
 * (no hub, bad proof, other generation, timeout) is Error('hub absent'). One deadline covers upgrade, hello and ok.
 * `onMessage(data, isBinary)` gets every message after `ok`, in order, and is installed before the socket opens.
 * `signal`: an abort before `ok` terminates the socket and rejects (Error('hub absent')); nothing it receives afterwards counts.
 */
export function connectHub({ dir, role, path: p, onMessage, timeoutMs = 5000, proto = HUB_RANGE, signal }) {
  if (!Object.hasOwn(ROLE_OF, p) || ROLE_OF[p] !== role) throw new TypeError('e2ebot: connectHub needs role run with /run or ctl with /ctl');
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new Error('hub absent')); // before any socket exists
    const info = readHubInfo(dir);
    if (!info) return reject(new Error('hub absent'));
    const key = Buffer.from(info.key, 'base64url');
    const ws = new WebSocket(`ws://127.0.0.1:${info.port}${p}`, { perMessageDeflate: false, maxPayload: 8 << 20, handshakeTimeout: timeoutMs });
    let stage = 0, f, done = false, timer;
    const fail = e => { if (done) return; done = true; clearTimeout(timer); signal?.removeEventListener('abort', absent); ws.terminate(); reject(e); };
    const absent = () => fail(new Error('hub absent'));
    timer = setTimeout(absent, timeoutMs);
    signal?.addEventListener('abort', absent, { once: true });
    ws.on('error', absent); ws.on('close', absent);
    ws.on('message', (data, isBinary) => {
      if (stage === 2) return onMessage?.(data, isBinary);
      if (done || isBinary) return absent();
      let m; try { m = JSON.parse(data.toString('utf8')); } catch { return absent(); }
      if (stage === 0) {
        const h = checkHello(m, info.generation);
        if (!h) return absent();
        const a = clientAuth(key, { role, path: p, gen: info.generation, sn: h.sn, sp: h.sp, cp: proto });
        f = a.f; stage = 1; ws.send(JSON.stringify(a.msg));
      } else {
        const r = checkServerProof(key, f, m);
        if (!r) return absent();
        if (r.reject) return fail(new HubProtoError(f.sp));
        stage = 2; done = true; clearTimeout(timer); signal?.removeEventListener('abort', absent);
        resolve({ ws, conn: r.conn, proto: r.proto, info });
      }
    });
  });
}
