// Library entry: liveView() for any Playwright BrowserContext, plus the building blocks.
import path from 'node:path';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { createLive, parsePort, parseOrigins, DEFAULT_PORT, DEFAULT_ORIGIN } from './live-server.mjs';
import { attachLive, blockMatcher, cleanUrl } from './attach.mjs';
import { showDashboard, openUrl } from './dashboard.mjs';

export { createLive, attachLive, showDashboard, openUrl, blockMatcher, cleanUrl, parsePort, parseOrigins, DEFAULT_PORT, DEFAULT_ORIGIN };

export const splitList = s => String(s || '').split(',').map(x => x.trim()).filter(Boolean);
const flag = v => v === '1' || v === 'true';

/** Options read from E2E_BOT_* environment variables (explicit options win over these). */
export function envOptions(env = process.env) {
  const o = {};
  if (env.E2E_BOT_PORT !== undefined && env.E2E_BOT_PORT !== '') o.port = parsePort(env.E2E_BOT_PORT);
  if (env.E2E_BOT_BLOCK) o.block = splitList(env.E2E_BOT_BLOCK);
  if (env.E2E_BOT_ORIGINS) o.origins = env.E2E_BOT_ORIGINS;
  if (env.E2E_BOT_LOG) o.logFile = env.E2E_BOT_LOG;
  if (env.E2E_BOT_OPEN === '0' || env.CI) o.open = false;
  if (env.E2E_BOT_OPEN === '1') o.open = true;
  if (flag(env.E2E_BOT_VALUES)) o.values = true;
  if (flag(env.E2E_BOT_FULL_URLS)) o.fullUrls = true;
  if (flag(env.E2E_BOT_INTERACTIVE)) o.interactive = true;
  return o;
}

/**
 * Explicit options over E2E_BOT_* variables (undefined options do not count). Block rules from both are combined.
 * An explicit port skips E2E_BOT_PORT entirely, so a bad value there does not matter.
 */
export function mergeOptions(opts = {}, env = process.env) {
  const own = Object.fromEntries(Object.entries(opts || {}).filter(([, v]) => v !== undefined));
  const eo = envOptions(own.port !== undefined ? { ...env, E2E_BOT_PORT: '' } : env);
  return { ...eo, ...own, block: [...(eo.block || []), ...(own.block || [])] };
}

const defaultLog = m => console.log('[e2e.bot] ' + m);

/**
 * Starts the live server, streams `context` to it, then opens (or focuses) the dashboard.
 * @returns {Promise<{ live: ReturnType<typeof createLive>, attachment: Awaited<ReturnType<typeof attachLive>>,
 *   attach: (ctx: any) => ReturnType<typeof attachLive>, close: () => Promise<void> }>}
 */
export async function liveView(context, opts = {}) {
  const o = mergeOptions(opts);
  if (opts.signal?.aborted) throw new Error('e2e.bot: live view start aborted');
  const log = o.log || defaultLog;
  const live = createLive({ port: o.port, origins: o.origins, dashboardUrl: o.dashboardUrl, logFile: o.logFile, runId: o.runId, interactive: !!o.interactive });
  await live.listen();
  const attached = []; const inflight = new Set();
  let closing = null;
  // `inflight` holds whole attach operations, including the detach of one that finished after close() started.
  const attach = async ctx => {
    if (closing) throw new Error('e2e.bot: this live view is closed');
    const run = (async () => {
      const a = await attachLive(ctx, { live, block: o.block, values: o.values, fullUrls: o.fullUrls, fallbackShots: o.fallbackShots, emulateFocus: o.emulateFocus, log });
      if (closing) { await a.detach().catch(() => {}); throw new Error('e2e.bot: this live view is closed'); }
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
    log(`live view on ws://127.0.0.1:${live.port}/live (${live.runId})`);
    // Single-use: the first dashboard that opens it gets control of the tabs (see docs/remote-input.md).
    if (live.interactive) log(`interactive: control link (single use) ${live.controlUrl}`);
    // opts.signal aborts the start-up (a Ctrl-C while waiting for the dashboard): everything is closed, then it throws.
    const s = opts.signal; let fire;
    const abort = new Promise((_, rej) => {
      if (!s) return;
      fire = () => rej(new Error('e2e.bot: live view start aborted'));
      if (s.aborted) fire(); else s.addEventListener('abort', fire, { once: true });
    });
    abort.catch(() => {});
    try {
      const attachment = context ? await Promise.race([attach(context), abort]) : null;
      if (o.open !== false) await Promise.race([showDashboard(live, { log, waitMs: o.waitMs, signal: s }), abort]);
      if (s?.aborted) throw new Error('e2e.bot: live view start aborted');
      return { live, attachment, attach, close };
    } finally { if (fire) s.removeEventListener('abort', fire); }
  } catch (e) { await close(); throw e; }
}

// The Chromium build matching the installed playwright-core: installed once (~150 MB) when missing.
async function installChromium() {
  const req = createRequire(import.meta.url);
  const pkgDir = path.dirname(req.resolve('playwright-core/package.json'));
  const cli = path.join(pkgDir, 'cli.js');
  console.log('[e2e.bot] Chromium not found: installing it once (playwright install chromium)…');
  const child = spawn(process.execPath, [cli, 'install', 'chromium'], { stdio: 'inherit' });
  const kill = () => { try { child.kill(); } catch {} }; // do not leave the download running if we exit first
  process.once('exit', kill);
  const code = await new Promise((res, rej) => child.on('error', rej).on('exit', res)).finally(() => process.off('exit', kill));
  if (code !== 0) throw new Error(`playwright install chromium failed (exit ${code}). On Linux you may also need: npx playwright-core install-deps chromium`);
}

/**
 * Launches headless Chromium (E2E_BOT_CHROME_EXE overrides the binary). Installs Playwright's build when it is missing,
 * unless an executablePath or a channel (installed Chrome/Edge) was asked for.
 */
export async function launchChromium(opts = {}) {
  const { chromium } = await import('playwright-core');
  const o = { headless: true, ...opts };
  if (!o.executablePath && process.env.E2E_BOT_CHROME_EXE) o.executablePath = process.env.E2E_BOT_CHROME_EXE;
  try { return await chromium.launch(o); } catch (e) {
    if (o.executablePath || o.channel || !/Executable doesn't exist|playwright install/i.test(e.message)) throw e;
    await installChromium();
    return chromium.launch(o);
  }
}
