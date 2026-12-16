// The hub's App Mode window: one Chromium app window (no tabs, no address bar) that shows the UI served by this hub.
// The hub owns it: it launches it, holds the context and closes it. Nothing outside the hub origin loads in it.
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { launchPersistentChromium } from './index.mjs';

// The Chromium build matching the installed playwright-core: installed once (~150 MB) when missing.
export async function installChromium() {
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

const httpUrl = url => { const u = new URL(url); if (u.protocol !== 'https:' && u.protocol !== 'http:') throw new Error('not an http(s) URL: ' + url); return u.href; };

/** Opens an http(s) URL in the person's default browser. Never throws; failures go to `log`. */
export function openUrl(url, log = console.log) {
  let href; try { href = httpUrl(url); } catch (e) { return log('open dashboard failed: ' + e.message); }
  // No shell anywhere: the URL is a single argv entry. On Windows, rundll32 avoids cmd.exe metacharacter parsing.
  const [cmd, args] = process.platform === 'darwin' ? ['open', [href]]
    : process.platform === 'win32' ? ['rundll32', ['url.dll,FileProtocolHandler', href]]
    : ['xdg-open', [href]];
  try { spawn(cmd, args, { stdio: 'ignore', detached: true }).on('error', e => log('open dashboard failed: ' + e.message)).unref(); }
  catch (e) { log('open dashboard failed: ' + e.message); }
}

let dockIcon; // the e2ebot icon (base64 PNG), read once
/** macOS: the Dock shows the e2ebot icon instead of Chrome for Testing's (CDP Browser.setDockTile, as Playwright's trace viewer does). Never throws. */
async function setDockIcon(page) {
  try {
    dockIcon ??= fs.readFileSync(fileURLToPath(new URL('./ui/app-icon.png', import.meta.url))).toString('base64');
    const s = await page.context().newCDPSession(page);
    try { await s.send('Browser.setDockTile', { image: dockIcon }); } finally { await s.detach().catch(() => {}); }
  } catch {}
}

const CHANNELS = [undefined, 'chrome', 'msedge'];
const TERMINAL = 'hub-auth'; // the dashboard's state when its view expired

/** `show(focus)` opens the window (or reuses it) and resolves `{ state: 'open' }` or `{ state: 'failed', why, url }`. */
export function createAppWindow({ dir, origin, mintTicket, openUrl: open = openUrl, headless = false, launch = launchPersistentChromium, platform = process.platform, onClosed = () => {} }) {
  let cur = null, live = null, closing = Promise.resolve(), quitting = false; // onClosed: the shown window went away without close() (its X, a crash) // cur: the launch promise; live: { ctx, page, drop } of the open window
  const link = () => origin + '/#t=' + mintTicket();

  async function attempt(channel) {
    const { chromium } = await import('playwright-core');
    const exe = process.env.E2EBOT_CHROME_EXE || chromium.executablePath();
    const ctx = await launch(path.join(dir, channel ? 'ui-profile-' + channel : 'ui-profile'), {
      headless, viewport: null, chromiumSandbox: true, acceptDownloads: false, serviceWorkers: 'block', ignoreDefaultArgs: ['--enable-automation'],
      handleSIGINT: false, handleSIGTERM: false, handleSIGHUP: false, args: ['--app=data:text/html,', '--window-size=1280,900'],
      ...(channel ? { channel } : { executablePath: exe }),
    });
    try {
      const page = ctx.pages()[0] ?? await ctx.newPage();
      if (platform === 'darwin') await setDockIcon(page);
      const me = { ctx, page, drop: () => { if (live !== me) return closing; live = null; cur = null; return closing = ctx.close().catch(() => {}); } };
      await ctx.route('**/*', route => {
        const req = route.request(), url = req.url();
        if (url.startsWith(origin + '/')) return route.continue();
        const nav = req.isNavigationRequest() && (() => { try { return !req.frame().parentFrame(); } catch { return true; } })(); // a popup's request has no frame yet
        if (!nav) return route.abort();
        if (/^https?:/.test(url)) open(url);
        return route.fulfill({ status: 204 }); // no navigation happens: the page keeps its document
      });
      // The Dock icon (macOS reopen) and Cmd+N open a tabbed window with no opener: close it at its first CDP event,
      // before it paints, instead of after its load like a popup below. The UI opens no popups of its own.
      const cdp = await ctx.newCDPSession(page);
      let found = false; // discovery reports the targets that already exist first: never close those
      cdp.on('Target.targetCreated', ({ targetInfo: t }) => {
        if (found && t.type === 'page' && !t.openerId) cdp.send('Target.closeTarget', { targetId: t.targetId }).catch(() => {});
      });
      await cdp.send('Target.setDiscoverTargets', { discover: true });
      found = true;
      ctx.on('page', async p => { // a popup is closed after its first request went through the route above
        if (p === page) return;
        await p.waitForLoadState('domcontentloaded').catch(() => {});
        p.close().catch(() => {}); page.bringToFront().catch(() => {});
      });
      for (const p of ctx.pages()) if (p !== page) p.close().catch(() => {});
      const lost = () => { const was = live === me && me.up; me.drop(); if (was && !quitting) onClosed(); };
      page.on('close', lost); ctx.on('close', lost);
      live = me;
      await page.goto(origin + '/#t=' + mintTicket());
      me.up = true;
      return me;
    } catch (e) { await ctx.close().catch(() => {}); throw e; }
  }

  async function start() {
    await closing;
    let last;
    for (const channel of CHANNELS) { try { return await attempt(channel); } catch (e) { last = e; } }
    throw last;
  }

  return {
    get page() { return live?.page ?? null; },
    async show(focus) {
      try {
        const fresh = !cur;
        cur ??= start().catch(e => { cur = null; throw e; });
        const w = await cur;
        if (!fresh) { // reuse: a view that ended gets a new ticket; any other window only comes to the front
          const dead = await w.page.evaluate(t => globalThis.document.body?.dataset.state === t, TERMINAL).catch(() => true);
          if (dead) { await w.page.goto(link()); await w.page.reload(); } // the goto only changes the fragment; the reload makes the dashboard read the ticket
          else if (focus) await w.page.bringToFront();
        }
        return { state: 'open' };
      } catch (e) { return { state: 'failed', why: String(e?.message ?? e).split('\n')[0].slice(0, 200), url: link() }; }
    },
    async close() { quitting = true; try { await cur; } catch {} await live?.drop(); await closing; },
  };
}
