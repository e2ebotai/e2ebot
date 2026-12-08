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
  if (env.E2E_BOT_PORT) o.port = parsePort(env.E2E_BOT_PORT);
  if (env.E2E_BOT_BLOCK) o.block = splitList(env.E2E_BOT_BLOCK);
  if (env.E2E_BOT_ORIGINS) o.origins = env.E2E_BOT_ORIGINS;
  if (env.E2E_BOT_LOG) o.logFile = env.E2E_BOT_LOG;
  if (env.E2E_BOT_OPEN === '0' || env.CI) o.open = false;
  if (env.E2E_BOT_OPEN === '1') o.open = true;
  if (flag(env.E2E_BOT_VALUES)) o.values = true;
  if (flag(env.E2E_BOT_FULL_URLS)) o.fullUrls = true;
  return o;
}

const defaultLog = m => console.log('[e2e.bot] ' + m);

/**
 * Starts the live server, opens the dashboard and streams `context` to it.
 * Block rules from options and from E2E_BOT_BLOCK are combined.
 * @returns {Promise<{ live: ReturnType<typeof createLive>, attachment: Awaited<ReturnType<typeof attachLive>>,
 *   attach: (ctx: any) => ReturnType<typeof attachLive>, close: () => Promise<void> }>}
 */
export async function liveView(context, opts = {}) {
  const env = envOptions();
  const o = { ...env, ...Object.fromEntries(Object.entries(opts).filter(([, v]) => v !== undefined)) };
  o.block = [...(env.block || []), ...(opts.block || [])];
  const log = o.log || defaultLog;
  const live = createLive({ port: o.port, origins: o.origins, logFile: o.logFile, runId: o.runId });
  await live.listen();
  const attached = [];
  const attach = async ctx => {
    const a = await attachLive(ctx, { live, block: o.block, values: o.values, fullUrls: o.fullUrls, fallbackShots: o.fallbackShots, emulateFocus: o.emulateFocus, log });
    attached.push(a); return a;
  };
  let closed = false;
  const close = async () => {
    if (closed) return; closed = true;
    await Promise.all(attached.map(a => a.detach().catch(() => {})));
    await live.close();
  };
  try {
    log(`live view on ws://127.0.0.1:${live.port}/live (${live.runId})`);
    const shown = o.open === false ? Promise.resolve() : showDashboard(live, { log });
    const attachment = context ? await attach(context) : null;
    await shown;
    return { live, attachment, attach, close };
  } catch (e) { await close(); throw e; }
}

// The Chromium build matching the installed playwright-core: installed once (~150 MB) when missing.
async function installChromium() {
  const req = createRequire(import.meta.url);
  const pkgDir = path.dirname(req.resolve('playwright-core/package.json'));
  const cli = path.join(pkgDir, 'cli.js');
  console.log('[e2e.bot] Chromium not found: installing it once (playwright install chromium)…');
  const code = await new Promise((res, rej) => spawn(process.execPath, [cli, 'install', 'chromium'], { stdio: 'inherit' }).on('error', rej).on('exit', res));
  if (code !== 0) throw new Error(`playwright install chromium failed (exit ${code}). On Linux you may also need: npx playwright-core install-deps chromium`);
}

/** Launches headless Chromium (E2E_BOT_CHROME_EXE overrides the binary); installs Playwright's build when missing. */
export async function launchChromium(opts = {}) {
  const { chromium } = await import('playwright-core');
  const o = { headless: true, ...opts };
  if (!o.executablePath && process.env.E2E_BOT_CHROME_EXE) o.executablePath = process.env.E2E_BOT_CHROME_EXE;
  try { return await chromium.launch(o); } catch (e) {
    if (o.executablePath || !/Executable doesn't exist|playwright install/i.test(e.message)) throw e;
    await installChromium();
    return chromium.launch(o);
  }
}
