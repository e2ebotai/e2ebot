#!/usr/bin/env node
// e2ebot CLI: watch headless Chromium tabs live at https://e2ebot.ai.
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { liveView, launchChromium, launchPersistentChromium, mergeOptions, isLegacyLive, envOptions, splitList, parsePort, parseOrigins, openUrl, DEFAULT_ORIGIN } from '../src/index.mjs';
import { focusChromeTab } from '../src/dashboard.mjs';
import { startHub, readHubInfo, HubBusyError, HubRefusedError } from '../src/hub.mjs';
import { connectHub } from '../src/hub-auth.mjs';
import { spawnDetached } from '../src/single-instance.mjs';
import { stateDir, trustedDir } from '../src/state-files.mjs';
import { withLegacyEnv } from '../src/legacy-env.mjs';
import { installChromium } from '../src/app-window.mjs';
import { createRunsIndex, ensureRunsIndex, indexStatus, RUNS_PORT } from '../src/runs.mjs';

const VERSION = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;
const HELP = `e2ebot ${VERSION}: watch headless Chromium tabs live in your browser.

Usage:
  npx e2ebot [--no-open] [--port <n>]       Open the e2ebot UI window (starts the hub when none runs), or bring the open one
                                            to the front. With --no-open (E2EBOT_OPEN=0, CI) print a single-use link instead.
  npx e2ebot demo [options]                 Built-in demo: local test pages driven for ~60 s.
  npx e2ebot open [options] <url...>        Open the URLs and stream them until Ctrl-C.
  npx e2ebot run [options] <script.mjs> [script args...]
        Run your script: export default async ({ context, page, live, args }) => { ... }
        Everything after <script.mjs> goes to the script.
  npx e2ebot watch [--port <n>] [--no-open] Watch every e2ebot run of this computer on one page
        (https://e2ebot.ai/local). Starts a small index server (default port 3223) when none is running.

Options:
  --block <rules>    Comma-separated URL prefixes (or "/path" prefixes on any host) whose pages are never
                     streamed, e.g. login pages; the card header only names the origin and the rule.
                     Added to E2EBOT_BLOCK.
  --no-open          Accepted and ignored: a run never opens a window.   Env: E2EBOT_OPEN=0
  --no-ui            Do not stream to the e2ebot UI; keep only the JSONL log.
                                                                         Env: E2EBOT_UI=0 (CI sets it)
  --values           Show typed field values in the event log (secret-looking fields stay masked).
                                                                         Env: E2EBOT_VALUES=1
  --full-urls        Show query strings and URL fragments.               Env: E2EBOT_FULL_URLS=1
  --interactive      Let a person with the e2ebot UI click, scroll and type into the tabs (to fill forms or
                     pass a human check). Blocked tabs stay out of reach.
                     On by default for "demo"; turn it off with --no-interactive or E2EBOT_INTERACTIVE=0.
                                                                         Env: E2EBOT_INTERACTIVE=1
  --profile <dir>    Keep cookies and logins in this folder between runs (headless persistent Chromium profile).
                     Use a dedicated folder, never your everyday Chrome profile.   Env: E2EBOT_PROFILE
  -v, --version
  -h, --help

Other env: E2EBOT_UI (0 = no UI stream, 1 = stream even under CI), E2EBOT_LOG (JSONL log file),
E2EBOT_LABEL (name of this run in the UI, default: folder and git branch),
E2EBOT_STATE_DIR (hub and run folder, default ~/.e2ebot),
E2EBOT_HUB_PORT (port of a hub this run starts, default 3223; 0 = any free port),
E2EBOT_CHROME_EXE (Chromium binary to use instead of Playwright's).

Every run streams to one local hub, which the first run starts and which ends by itself when idle.`;

function fail(msg) { console.error('e2ebot: ' + msg + '\nRun "npx e2ebot --help" for usage.'); process.exit(2); }

const PORT_GONE = '--port was removed in 0.8: runs connect to the e2ebot hub';
function parse(argv) {
  const o = { block: [], positionals: [], rest: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const isRun = o.positionals[0] === 'run';
    if (isRun && o.positionals.length === 2) { o.rest = argv.slice(i); break; } // script args, untouched
    if (a === '--') { o.positionals.push(...argv.slice(i + 1, isRun ? i + 2 : undefined)); if (isRun) o.rest = argv.slice(i + 2); break; }
    if (!a.startsWith('-') || a === '-') { o.positionals.push(a); continue; }
    const [k, inline] = a.includes('=') ? [a.slice(0, a.indexOf('=')), a.slice(a.indexOf('=') + 1)] : [a, undefined];
    const val = () => {
      if (inline !== undefined) { if (inline === '') fail(`${k} needs a value`); return inline; }
      if (i + 1 >= argv.length || argv[i + 1].startsWith('-')) fail(`${k} needs a value`);
      return argv[++i];
    };
    if (k === '--block') { const r = splitList(val()); if (!r.length) fail('--block needs at least one rule'); o.block.push(...r); }
    else if (k === '--port') {
      if (!isLegacyLive() && ['demo', 'open', 'run'].includes(o.positionals[0])) fail(PORT_GONE); // rejected before its value is parsed
      try { o.port = parsePort(val()); } catch (e) { o.portBad = e.message.replace('e2ebot: ', ''); o.portSeen = true; }
      o.portSeen = true;
    }
    else if (k === '--no-ui' && inline === undefined) o.ui = false;
    else if (k === '--state-dir') o.stateDir = val();
    else if (k === '--replaces') o.replaces = val();
    else if (k === '--profile') o.profile = val();
    else if (k === '--no-open' && inline === undefined) o.open = false;
    else if (k === '--values' && inline === undefined) o.values = true;
    else if (k === '--full-urls' && inline === undefined) o.fullUrls = true;
    else if (k === '--interactive' && inline === undefined) o.interactive = true;
    else if (k === '--no-interactive' && inline === undefined) o.interactive = false;
    else if ((k === '-h' || k === '--help') && inline === undefined) o.help = true;
    else if ((k === '-v' || k === '--version') && inline === undefined) o.version = true;
    else fail(`unknown option ${a}`);
  }
  return o;
}

const o = parse(process.argv.slice(2));
if (o.help) { console.log(HELP); process.exit(0); }
if (o.version) { console.log(VERSION); process.exit(0); }
const [cmd, ...pos] = o.positionals;
if (cmd && !['demo', 'open', 'run', 'watch', '__runs-serve', '__hub-serve'].includes(cmd)) fail(`unknown command "${cmd}"`);
if (cmd === 'demo' && pos.length) fail('demo takes no arguments');
if (cmd === 'watch' && pos.length) fail('watch takes no arguments');
if (cmd === 'open' && !pos.length) fail('open needs at least one URL');
if (cmd === 'run' && pos.length !== 1) fail('run needs a script: npx e2ebot run <script.mjs> [args...]');
// --port stays for `watch` and the internal hub command only. Script args are never parsed (parse() stops at them).
if (!isLegacyLive() && ['demo', 'open', 'run'].includes(cmd) && (o.portSeen || ['E2EBOT_PORT', 'E2E_BOT_PORT'].some(k => process.env[k] !== undefined && process.env[k] !== ''))) fail(PORT_GONE);
if (o.portBad) fail(o.portBad);
// ---- watch: one page for every run --------------------------------------------------------------------------------
const originsOf = () => { try { return parseOrigins(envOptions(process.env, { skipPort: true }).origins ?? DEFAULT_ORIGIN); } catch (e) { return fail(e.message.replace('e2ebot: ', '')); } };
const wait = ms => new Promise(r => setTimeout(r, ms));

if (cmd === '__hub-serve') {
  if (pos.length) fail('__hub-serve takes no arguments');
  try {
    const envPort = process.env.E2EBOT_HUB_PORT;
    const hub = await startHub({ ...(o.stateDir && { dir: o.stateDir }), ...(o.replaces && { replaces: o.replaces }), ...(o.port !== undefined ? { port: o.port } : envPort ? { port: parsePort(envPort) } : {}) });
    console.error(`[e2ebot] hub on http://127.0.0.1:${hub.port}/ (pid ${process.pid})`);
    const stop = () => hub.close().finally(() => process.exit(0));
    for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(sig, stop);
    await hub.closed; process.exit(0);
  } catch (e) {
    // Exit codes: 0 done, 75 another hub holds the lock (busy), 76 the hub this start would replace was stopped on purpose.
    if (e instanceof HubBusyError) { console.error('[e2ebot] ' + e.message); process.exit(75); }
    if (e instanceof HubRefusedError) { console.error('[e2ebot] ' + e.message); process.exit(76); }
    console.error('e2ebot: ' + e.message); process.exit(1);
  }
} else if (cmd === '__runs-serve') {
  const idle = Number(process.env.E2EBOT_RUNS_IDLE_MS);
  let envIdx; try { envIdx = envOptions(process.env, { skipPort: true }).indexPort; } catch (e) { fail(e.message.replace('e2ebot: ', '')); }
  const index = createRunsIndex({ port: Number(pos[0]) || envIdx || RUNS_PORT, origins: originsOf(), ...(idle > 0 && { idleMs: idle }), onIdle: () => index.close().finally(() => process.exit(0)) });
  const stop = () => index.close().finally(() => process.exit(0));
  process.on('SIGINT', stop); process.on('SIGTERM', stop);
  try { await index.listen(); } catch (e) { console.error('e2ebot: ' + e.message); process.exit(1); }
} else if (!cmd) {
  // ---- bare command: the UI window of the hub --------------------------------------------------------------------------
  if (o.block.length || ['ui', 'values', 'fullUrls', 'interactive', 'profile', 'stateDir', 'replaces'].some(k => o[k] !== undefined)) fail('with no command only --no-open and --port are accepted');
  let link; try { link = mergeOptions({ open: o.open }).open === false; } catch (e) { fail(e.message.replace('e2ebot: ', '')); }
  const dir = trustedDir(stateDir(), { create: true });
  const open = () => connectHub({ dir, role: 'ctl', path: '/ctl', onMessage: () => {} });
  const ask = async (m, ms) => { // one short /ctl socket per question (it lives 10 s)
    const k = await open();
    try { return await new Promise(res => { const t = setTimeout(res, ms); k.ws.once('message', d => { clearTimeout(t); res(JSON.parse(d.toString())); }); k.ws.send(JSON.stringify(m)); }); } finally { k.ws.close(); }
  };
  try {
    try { (await open()).ws.close(); } catch {
      spawnDetached(fileURLToPath(import.meta.url), ['__hub-serve', '--state-dir', dir, ...(o.port !== undefined ? ['--port', String(o.port)] : [])], process.env);
      let up = false;
      for (const t = Date.now(); !up && Date.now() - t < 5000; ) { await wait(200); up = await open().then(k => { k.ws.close(); return true; }, () => false); }
      if (!up) { console.error('e2ebot: the hub did not start'); process.exit(1); }
    }
    const info = readHubInfo(dir);
    if (link) console.log(`[e2ebot] UI link (single use, 60 s): http://127.0.0.1:${info.port}/#t=${(await ask({ t: 'ticket' }, 9000)).v}`);
    else {
      if (!withLegacyEnv().E2EBOT_CHROME_EXE && !fs.existsSync((await import('playwright-core')).chromium.executablePath())) await installChromium().catch(e => console.log('[e2ebot] ' + e.message.split('\n')[0]));
      const r = await ask({ t: 'show', focus: true }, 9000);
      if (!r) console.log('[e2ebot] the UI window is still starting');
      else if (r.state === 'open') console.log(`[e2ebot] UI window open (hub http://127.0.0.1:${info.port}, pid ${info.pid})`);
      else console.log(`[e2ebot] could not open the UI window: ${r.why}\n[e2ebot] open this link once (single use, 60 s): ${r.url}`);
    }
  } catch (e) { console.error('e2ebot: ' + e.message); process.exit(1); }
  process.exit(0);
} else if (cmd === 'watch') {
  let envIndex; try { envIndex = envOptions(process.env, { skipPort: true }).indexPort; } catch (e) { fail(e.message.replace('e2ebot: ', '')); }
  const port = o.port ?? (envIndex || RUNS_PORT);
  if (port === 0) fail('watch needs a fixed port (1-65535)');
  const st = await ensureRunsIndex({ port, origins: originsOf(), wait: true });
  if (st.pid) console.log(`[e2ebot] runs index started on port ${port} (pid ${st.pid})`);
  if (st.problem) { console.error(`e2ebot: ${st.problem}` + (st.kind === 'index' ? '; stop it or pick another --port' : '')); process.exit(1); }
  const url = originsOf()[0] + '/local' + (port === RUNS_PORT ? '' : '?port=' + port);
  console.log(`[e2ebot] runs index on ws://127.0.0.1:${port}/runs`);
  console.log(`[e2ebot] watch: ${url}`);
  if (o.open ?? envOptions(process.env, { skipPort: true }).open ?? true) {
    let seen = false;
    for (let t = Date.now(); Date.now() - t < 3000 && !seen; ) { seen = (await indexStatus(port)).viewers > 0; if (!seen) await wait(200); }
    if (seen && process.platform === 'darwin') await focusChromeTab(url);
    else if (!seen) openUrl(url);
  }
  process.exit(0);
}
if (cmd === '__runs-serve') await new Promise(() => {}); // the server keeps the process alive
// Options here plus E2EBOT_* (validated now, so a bad env value fails before anything starts).
let opts; try { opts = mergeOptions({ port: o.port, open: o.open, ui: o.ui, values: o.values, fullUrls: o.fullUrls, interactive: o.interactive, profile: o.profile, block: o.block }); } catch (e) { fail(e.message.replace('e2ebot: ', '')); }
const interactive = cmd === 'demo' ? opts.interactive ?? true : opts.interactive; // demo: on unless turned off explicitly

let scriptUrl = null;
if (cmd === 'run') {
  const file = path.resolve(pos[0]);
  try { if (!fs.statSync(file).isFile()) fail(`not a file: ${pos[0]}`); fs.accessSync(file, fs.constants.R_OK); }
  catch (e) { fail(`script not readable: ${pos[0]} (${e.code || e.message})`); }
  scriptUrl = pathToFileURL(file).href;
}
const urls = cmd === 'open' ? pos.map(u => { try { return new URL(u).href; } catch { return fail(`not a URL: ${u}`); } }) : [];

// Resources are released in reverse order; the live view closes first so the UI sees the run end at once.
let demo = null, browser = null, browserStart = null, view = null, viewStart = null, closing = null;
const startup = new AbortController(); // a signal during liveView() start-up makes it close its server itself
function shutdown(code) {
  if (closing) { if (code >= 128) { console.error('[e2ebot] forced exit'); process.exit(code); } return closing; }
  closing = (async () => {
    const force = setTimeout(() => { console.error('[e2ebot] cleanup timed out'); process.exit(code); }, 8000); force.unref();
    startup.abort();
    await (view ?? await viewStart?.catch(() => null))?.close().catch(() => {});
    // On a loaded machine Chromium can take 10 s or more to exit after a graceful close. Wait 2 s (a persistent profile
    // 6 s, so it can flush to disk), then go on: Playwright's own exit handler kills the browser and removes its temp dir.
    const b = browser ?? await browserStart?.catch(() => null);
    if (b) await Promise.race([b.close().catch(() => {}), new Promise(r => setTimeout(r, opts.profile ? 6000 : 2000).unref())]);
    await demo?.stop().catch(() => {});
    process.exit(code);
  })();
  return closing;
}
process.on('SIGINT', () => shutdown(130));
process.on('SIGTERM', () => shutdown(143));
process.on('SIGHUP', () => shutdown(129));

try {
  if (cmd === 'demo') { demo = await import('../demo/demo.mjs'); await demo.start(); } // any free port
  if (closing) await closing;
  // shutdown() closes it. The CLI browser renders at 2x (frames up to 2x the CSS viewport; the CSS viewport and click geometry stay the same).
  const launchOpts = { handleSIGINT: false, handleSIGTERM: false, handleSIGHUP: false, args: ['--force-device-scale-factor=2'] };
  // With a profile the context is the browser (closing it closes Chromium) and its blank first page is reused.
  browserStart = opts.profile ? launchPersistentChromium(opts.profile, launchOpts) : launchChromium(launchOpts);
  browser = await browserStart;
  if (closing) await closing;
  const context = opts.profile ? browser : await browser.newContext();
  const firstPage = async () => (opts.profile && context.pages()[0]) || context.newPage();
  // liveView() adds E2EBOT_BLOCK itself: pass only the CLI rules (and the demo's login page).
  viewStart = liveView(context, { port: opts.port, open: o.open, ui: o.ui, values: o.values ?? (demo ? true : undefined), fullUrls: o.fullUrls, interactive, block: [...o.block, ...(demo ? demo.block : [])], signal: startup.signal });
  view = await viewStart;
  if (closing) await closing;

  if (cmd === 'demo') await demo.scenario(context, { interactive: view.live.interactive, live: view.live, firstPage: opts.profile ? context.pages()[0] : undefined });
  else if (cmd === 'open') {
    for (const [i, url] of urls.entries()) await (await (i === 0 ? firstPage() : context.newPage())).goto(url).catch(e => console.log('[e2ebot] ' + url + ': ' + e.message.split('\n')[0]));
    console.log('[e2ebot] streaming; Ctrl-C to stop');
    await new Promise(() => {});
  } else {
    const mod = await import(scriptUrl);
    if (typeof mod.default !== 'function') throw new Error(pos[0] + ' must export a default (async) function');
    await mod.default({ context, page: await firstPage(), live: view.live, args: o.rest });
  }
  await shutdown(0);
} catch (e) {
  if (!closing) { console.error('[e2ebot] ' + (e?.code === 'PROFILE_IN_USE' ? e.message : e?.stack || e)); await shutdown(1); }
}
