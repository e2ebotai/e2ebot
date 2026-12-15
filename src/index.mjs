// Library entry: liveView() for any Playwright BrowserContext, plus the building blocks.
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { createLive, parsePort, parseOrigins, DEFAULT_PORT, DEFAULT_ORIGIN } from './live-server.mjs';
import { attachLive, blockMatcher, cleanUrl } from './attach.mjs';
import { showDashboard, openUrl } from './dashboard.mjs';
import { withLegacyEnv } from './legacy-env.mjs';
import { ensureRunsIndex, RUNS_PORT } from './runs.mjs';

export { createLive, attachLive, showDashboard, openUrl, blockMatcher, cleanUrl, parsePort, parseOrigins, DEFAULT_PORT, DEFAULT_ORIGIN };

export const splitList = s => String(s || '').split(',').map(x => x.trim()).filter(Boolean);
const flag = v => v === '1' || v === 'true';
/** True with the internal 0.7 switch (see createLive()); read at call time. */
export const isLegacyLive = () => process.env.E2EBOT_LEGACY_LIVE === '1';
const portGone = () => { throw new Error('e2ebot: --port was removed in 0.8: runs connect to the e2ebot hub'); };
const off = v => ['0', 'false', 'no', 'off'].includes(String(v).trim().toLowerCase());

/** Options read from E2EBOT_* environment variables (explicit options win over these). */
export function envOptions(rawEnv = process.env, { skipPort = false, index = true } = {}) { // index: read the runs index settings (E2EBOT_INDEX_PORT); mergeOptions turns it off in hub mode
  const env = withLegacyEnv(rawEnv, { skip: skipPort ? ['_PORT'] : [] });
  const o = {};
  if (!skipPort && env.E2EBOT_PORT !== undefined && env.E2EBOT_PORT !== '') o.port = isLegacyLive() ? parsePort(env.E2EBOT_PORT) : portGone();
  if (env.E2EBOT_BLOCK) o.block = splitList(env.E2EBOT_BLOCK);
  if (env.E2EBOT_ORIGINS) o.origins = env.E2EBOT_ORIGINS;
  if (env.E2EBOT_LOG) o.logFile = env.E2EBOT_LOG;
  if (rawEnv.E2EBOT_LABEL) o.label = rawEnv.E2EBOT_LABEL;
  if (env.E2EBOT_OPEN === '0' || env.CI) o.open = false;
  if (env.E2EBOT_OPEN === '1') o.open = true;
  if (flag(env.E2EBOT_VALUES)) o.values = true;
  if (flag(env.E2EBOT_FULL_URLS)) o.fullUrls = true;
  if (flag(env.E2EBOT_INTERACTIVE)) o.interactive = true;
  else if (off(env.E2EBOT_INTERACTIVE)) o.interactive = false; // an explicit "no": the demo then stays view only
  if (env.E2EBOT_PROFILE) o.profile = env.E2EBOT_PROFILE; // used by the CLI only
  if (index && rawEnv.E2EBOT_INDEX_PORT !== undefined && rawEnv.E2EBOT_INDEX_PORT !== '') o.indexPort = parsePort(rawEnv.E2EBOT_INDEX_PORT); // no legacy name
  else if (index && isLegacyLive() && env.CI) o.indexPort = 0; // CI: no background index
  return o;
}

/**
 * Explicit options over E2EBOT_* variables (undefined options do not count). Block rules from both are combined.
 * An explicit port skips E2EBOT_PORT entirely, so a bad value there does not matter.
 */
export function mergeOptions(opts = {}, env = process.env) {
  const own = Object.fromEntries(Object.entries(opts || {}).filter(([, v]) => v !== undefined));
  // env is never spread: a copy of Windows' process.env would lose its case-insensitive lookups.
  const eo = envOptions(env, { skipPort: own.port !== undefined, index: isLegacyLive() }); // the index settings matter only to the old per-run server
  return { ...eo, ...own, block: [...(eo.block || []), ...(own.block || [])] };
}

/** The createLive() options of merged options `o`: hub mode takes no port, origins or dashboard (legacy keeps them). */
export const liveOpts = (o, extra = {}) => ({
  ...(isLegacyLive() && { port: o.port, origins: o.origins, dashboardUrl: o.dashboardUrl }),
  ...(!isLegacyLive() && o.port !== undefined && { port: o.port }), // createLive() rejects it
  logFile: o.logFile, runId: o.runId, interactive: !!o.interactive, label: o.label, register: o.register, ui: o.ui, stateDir: o.stateDir, ...extra,
});

const defaultLog = m => console.log('[e2ebot] ' + m);

/**
 * The runs index lists a run on the local runs page (/local) and in the banner of every dashboard page. When none
 * listens on `o.indexPort` (default 3223; 0: never), one is started in the background. Never throws: a port in use by
 * another program, or an index that cannot list this run, is a warning on stderr.
 */
export async function startRunsIndex(live, o, log = defaultLog) {
  if (live.transport === 'hub') return; // hub mode: the hub replaces the runs index
  const port = o.indexPort ?? RUNS_PORT;
  if (!port || o.register === false || live.closed) return;
  try {
    const st = await ensureRunsIndex({ port, origins: live.origins });
    if (st.pid) log(`runs index started on port ${port} (pid ${st.pid})`); // same line as \`watch\`
    if (st.problem) console.error(`[e2ebot] runs index: ${st.problem}; this run is not listed on ${live.origins[0]}/local`);
  } catch (e) { console.error('[e2ebot] runs index: ' + e.message); }
}

/**
 * Starts the live server, streams `context` to it, then opens (or focuses) the dashboard.
 * @returns {Promise<{ live: ReturnType<typeof createLive>, attachment: Awaited<ReturnType<typeof attachLive>>,
 *   attach: (ctx: any) => ReturnType<typeof attachLive>, close: () => Promise<void> }>}
 */
export async function liveView(context, opts = {}) {
  const o = mergeOptions(opts);
  if (opts.signal?.aborted) throw new Error('e2ebot: live view start aborted');
  const log = o.log || defaultLog;
  const live = createLive(liveOpts(o));
  await live.listen();
  const attached = []; const inflight = new Set();
  let closing = null;
  // `inflight` holds whole attach operations, including the detach of one that finished after close() started.
  const attach = async ctx => {
    if (closing) throw new Error('e2ebot: this live view is closed');
    const run = (async () => {
      const a = await attachLive(ctx, { live, block: o.block, values: o.values, fullUrls: o.fullUrls, fallbackShots: o.fallbackShots, emulateFocus: o.emulateFocus, log });
      if (closing) { await a.detach().catch(() => {}); throw new Error('e2ebot: this live view is closed'); }
      attached.push(a); return a;
    })();
    inflight.add(run);
    try { return await run; } finally { inflight.delete(run); }
  };
  // The server closes first (viewers see the run end at once), then every attachment, including in-flight ones.
  const close = () => closing ||= (async () => {
    const down = live.close();
    await Promise.allSettled([...inflight]);
    await Promise.all(attached.map(a => a.detach().catch(() => {})));
    await down;
  })();
  try {
    if (live.transport !== 'hub') {
      log(`live view on ws://127.0.0.1:${live.port}/live (${live.runId})`);
      await startRunsIndex(live, o, log);
      // Single-use: the first dashboard that opens it gets control of the tabs (see docs/remote-input.md).
      if (live.interactive) log(`interactive: control link (single use) ${live.controlUrl}`);
    }
    // opts.signal aborts the start-up (a Ctrl-C while waiting for the dashboard): everything is closed, then it throws.
    const s = opts.signal; let fire;
    const abort = new Promise((_, rej) => {
      if (!s) return;
      fire = () => rej(new Error('e2ebot: live view start aborted'));
      if (s.aborted) fire(); else s.addEventListener('abort', fire, { once: true });
    });
    abort.catch(() => {});
    try {
      const attachment = context ? await Promise.race([attach(context), abort]) : null;
      if (live.transport !== 'hub' && o.open !== false) await Promise.race([showDashboard(live, { log, waitMs: o.waitMs, signal: s }), abort]);
      if (s?.aborted) throw new Error('e2ebot: live view start aborted');
      return { live, attachment, attach, close };
    } finally { if (fire) s.removeEventListener('abort', fire); }
  } catch (e) { await close(); throw e; }
}

// The Chromium build matching the installed playwright-core: installed once (~150 MB) when missing.
async function installChromium() {
  const req = createRequire(import.meta.url);
  const pkgDir = path.dirname(req.resolve('playwright-core/package.json'));
  const cli = path.join(pkgDir, 'cli.js');
  console.log('[e2ebot] Chromium not found: installing it once (playwright install chromium)…');
  const child = spawn(process.execPath, [cli, 'install', 'chromium'], { stdio: 'inherit' });
  const kill = () => { try { child.kill(); } catch {} }; // do not leave the download running if we exit first
  process.once('exit', kill);
  const code = await new Promise((res, rej) => child.on('error', rej).on('exit', res)).finally(() => process.off('exit', kill));
  if (code !== 0) throw new Error(`playwright install chromium failed (exit ${code}). On Linux you may also need: npx playwright-core install-deps chromium`);
}

/**
 * Launches headless Chromium (E2EBOT_CHROME_EXE overrides the binary). Installs Playwright's build when it is missing,
 * unless an executablePath or a channel (installed Chrome/Edge) was asked for.
 */
export async function launchChromium(opts = {}) {
  const { chromium } = await import('playwright-core');
  const o = { headless: true, ...opts };
  if (!o.executablePath && withLegacyEnv().E2EBOT_CHROME_EXE) o.executablePath = withLegacyEnv().E2EBOT_CHROME_EXE;
  try { return await chromium.launch(o); } catch (e) {
    if (o.executablePath || o.channel || !/Executable doesn't exist|playwright install/i.test(e.message)) throw e;
    await installChromium();
    return chromium.launch(o);
  }
}

/**
 * Launches headless Chromium with a persistent profile in `dir` (created if missing; cookies and logins stay on disk) and
 * returns its BrowserContext (its first page is a blank one). Same binary and install-on-missing rules as launchChromium.
 * Rejects with `err.code === 'PROFILE_IN_USE'` when another browser holds the profile.
 */
export async function launchPersistentChromium(dir, opts = {}) {
  if (typeof dir !== 'string' || !dir) throw new Error('e2ebot: a profile directory is required');
  const { chromium } = await import('playwright-core');
  dir = path.resolve(dir);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const o = { headless: true, ...opts };
  if (!o.executablePath && withLegacyEnv().E2EBOT_CHROME_EXE) o.executablePath = withLegacyEnv().E2EBOT_CHROME_EXE;
  // Another browser holds the profile when Chromium's SingletonLock (Linux, Windows: a symlink "<host>-<pid>") or our own
  // lock file names a live pid. Chromium on macOS keeps its lock elsewhere, hence the second file, which also makes two
  // e2ebot runs refuse each other. A stale lock (dead pid) is ignored.
  const alive = pid => { if (!pid) return false; try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };
  const ours = path.join(dir, '.e2ebot.lock');
  const busy = () => Object.assign(new Error(`profile ${dir} is in use by another browser`), { code: 'PROFILE_IN_USE' });
  try { if (alive(Number(/-(\d+)$/.exec(fs.readlinkSync(path.join(dir, 'SingletonLock')))?.[1]))) throw busy(); } catch (e) { if (e.code === 'PROFILE_IN_USE') throw e; }
  // Our lock is published atomically WITH its content: the pid is written to a unique temp file, which is hard-linked to the
  // lock name (EEXIST: held). So the lock never exists empty. An existing lock is taken over only when it is a regular file
  // naming a dead pid (re-read right before unlinking, one retry); anything else (live pid, symlink, empty or unreadable
  // content, a second race) refuses. The residual race of two takeovers is covered by Chromium's own profile singleton.
  let locked = false;
  const unlock = () => { if (!locked) return; locked = false; try { if (Number(fs.readFileSync(ours, 'utf8')) === process.pid) fs.unlinkSync(ours); } catch {} };
  const tmp = path.join(dir, `.e2ebot.lock.${process.pid}.${Math.random().toString(36).slice(2)}`);
  try {
    fs.writeFileSync(tmp, String(process.pid), { flag: 'wx', mode: 0o600 });
    for (let attempt = 0; !locked; attempt++) {
      try { fs.linkSync(tmp, ours); locked = true; } catch (e) {
        if (e.code !== 'EEXIST' || attempt) throw e.code === 'EEXIST' ? busy() : e;
        let st; try { st = fs.lstatSync(ours); } catch { continue; } // vanished meanwhile: retry once
        if (!st.isFile()) throw busy();
        const read = () => { try { return fs.readFileSync(ours, 'utf8'); } catch { return null; } };
        const text = read(), pid = text !== null && /^\d+$/.test(text) ? Number(text) : 0;
        if (!pid || alive(pid)) throw busy(); // empty, unparseable or live: in use
        if (read() !== text) throw busy();
        try { fs.unlinkSync(ours); } catch {}
      }
    }
  } finally { try { fs.unlinkSync(tmp); } catch {} }
  const inUse = e => /SingletonLock|ProcessSingleton|profile appears to be in use/i.test(e?.message || '');
  const start = async () => ctxOf(await chromium.launchPersistentContext(dir, o));
  const ctxOf = ctx => {
    const close = ctx.close.bind(ctx); ctx.close = async (...a) => { try { return await close(...a); } finally { unlock(); } };
    process.once('exit', unlock);
    return ctx;
  };
  try { return await start(); } catch (e) {
    if (o.executablePath || o.channel || !/Executable doesn't exist|playwright install/i.test(e.message)) { unlock(); throw inUse(e) ? busy() : e; }
    try { await installChromium(); return await start(); } catch (e2) { unlock(); throw inUse(e2) ? busy() : e2; }
  }
}
