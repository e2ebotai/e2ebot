#!/usr/bin/env node
// e2ebot CLI: stream headless Chromium tabs to the e2ebot UI (through a local hub).
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import net from 'node:net';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { liveView, launchChromium, launchPersistentChromium, mergeOptions, splitList, parsePort } from '../src/index.mjs';
import { startHub, readHubInfo, HubBusyError, HubRefusedError } from '../src/hub.mjs';
import { cleanUrl } from '../src/attach.mjs';
import { connectHub } from '../src/hub-auth.mjs';
import { noWindow, askHub, showWindow, autoOpen, closedHint, enterShows, terminalJob, scrubTicket } from '../src/cli-window.mjs';
import { spawnDetached } from '../src/single-instance.mjs';
import { stateDir, trustedDir } from '../src/state-files.mjs';

const VERSION = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;
const HELP = `e2ebot ${VERSION}: watch headless Chromium tabs live in your browser.

Usage:
  npx e2ebot [--no-open] [--port <n>]       Open the e2ebot UI window (starts the hub when none runs), or bring the open one
                                            to the front. With --no-open (E2EBOT_OPEN=0, CI) print a single-use link instead.
  npx e2ebot demo [options]                 Built-in demo: local test pages driven for ~60 s.
  npx e2ebot open [options] <url...>        Open the URLs and stream them until Ctrl-C (Enter opens the window).
  npx e2ebot run [options] <script.mjs> [script args...]
        Run your script: export default async ({ context, page, live, args }) => { ... }
        Everything after <script.mjs> goes to the script.
  npx e2ebot stop                           Stop the hub and its UI window. Runs then keep only their JSONL log.

Options:
  --block <rules>    Comma-separated URL prefixes (or "/path" prefixes on any host) whose pages are never
                     streamed, e.g. login pages; the card header only names the origin and the rule.
                     Added to E2EBOT_BLOCK.
  --no-open          Do not open the e2ebot window by itself (open, demo: Enter does).  Env: E2EBOT_OPEN=0 (CI sets it)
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
  --cdp-port <n>     open: let other processes drive the browser over CDP on 127.0.0.1:<n> (Playwright
                     connectOverCDP). Any local process can then drive it.
  -v, --version
  -h, --help

Other env: E2EBOT_UI (0 = no UI stream, 1 = stream even under CI), E2EBOT_LOG (JSONL log file),
E2EBOT_LABEL (name of this run in the UI, default: folder and git branch),
E2EBOT_STATE_DIR (hub and run folder, default ~/.e2ebot),
E2EBOT_HUB_PORT (port of a hub this run starts, default 3223; 0 = any free port),
E2EBOT_CHROME_EXE (Chromium binary to use instead of Playwright's).

Every run streams to one local hub, which the first run starts and which ends by itself when idle.`;

function fail(msg) { console.error('e2ebot: ' + msg + '\nRun "npx e2ebot --help" for usage.'); process.exit(2); }
function failHelp(msg) { console.error('e2ebot: ' + msg + '\n\n' + HELP); process.exit(2); }
const RUNS = ['demo', 'open', 'run']; // --port belongs to the bare command only
function parse(argv) {
  const o = { block: [], positionals: [], rest: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const isRun = o.positionals[0] === 'run';
    if (isRun && o.positionals.length === 2) { o.rest = argv.slice(i); break; } // script args, untouched
    if (a === '--') { o.positionals.push(...argv.slice(i + 1, isRun ? i + 2 : undefined)); if (isRun) o.rest = argv.slice(i + 2); break; }
    if (!a.startsWith('-') || a === '-') { o.positionals.push(a); continue; }
    const [k, inline] = a.includes('=') ? [a.slice(0, a.indexOf('=')), a.slice(a.indexOf('=') + 1)] : [a, undefined];
    if (!['-h', '--help', '-v', '--version'].includes(k)) o.firstOpt ??= a;
    const val = () => {
      if (inline !== undefined) { if (inline === '') fail(`${k} needs a value`); return inline; }
      if (i + 1 >= argv.length || argv[i + 1].startsWith('-')) fail(`${k} needs a value`);
      return argv[++i];
    };
    if (k === '--block') { const r = splitList(val()); if (!r.length) fail('--block needs at least one rule'); o.block.push(...r); }
    else if (k === '--port') {
      if (RUNS.includes(o.positionals[0])) failHelp(`unknown option: ${a}`); // rejected before its value is parsed
      try { o.port = parsePort(val()); } catch (e) { o.portBad = e.message.replace('e2ebot: ', ''); o.portSeen = true; }
      o.portSeen = true; o.badFlag ??= a;
    }
    else if (k === '--no-ui' && inline === undefined) o.ui = false;
    else if (k === '--state-dir') o.stateDir = val();
    else if (k === '--replaces') o.replaces = val();
    else if (k === '--profile') o.profile = val();
    else if (k === '--cdp-port') { try { o.cdpPort = parsePort(val()); if (!o.cdpPort) throw 0; } catch { fail('--cdp-port needs a port from 1 to 65535'); } }
    else if (k === '--no-open' && inline === undefined) { o.open = false; if (!RUNS.includes(o.positionals[0])) o.badFlag ??= a; }
    else if (k === '--values' && inline === undefined) o.values = true;
    else if (k === '--full-urls' && inline === undefined) o.fullUrls = true;
    else if (k === '--interactive' && inline === undefined) o.interactive = true;
    else if (k === '--no-interactive' && inline === undefined) o.interactive = false;
    else if ((k === '-h' || k === '--help') && inline === undefined) o.help = true;
    else if ((k === '-v' || k === '--version') && inline === undefined) o.version = true;
    else failHelp(`unknown option: ${a}`);
  }
  return o;
}

const o = parse(process.argv.slice(2));
const [cmd, ...pos] = o.positionals;
if (cmd && ![...RUNS, 'stop', '__hub-serve'].includes(cmd)) failHelp(`unknown command: ${cmd}`);
if (RUNS.includes(cmd) && o.badFlag) failHelp(`unknown option: ${o.badFlag}`); // an option given before the command
if (cmd === 'stop' && o.firstOpt) failHelp(`unknown option: ${o.firstOpt}`);
if (o.help) { console.log(HELP); process.exit(0); }
if (o.version) { console.log(VERSION); process.exit(0); }
if (cmd === 'demo' && pos.length) fail('demo takes no arguments');
if (cmd === 'stop' && pos.length) fail('stop takes no arguments');
if (cmd === 'open' && !pos.length) fail('open needs at least one URL');
if (cmd === 'run' && pos.length !== 1) fail('run needs a script: npx e2ebot run <script.mjs> [args...]');
if (o.portBad) fail(o.portBad);
if (o.cdpPort !== undefined && cmd !== 'open') fail('--cdp-port works only with open');
// ---- hub: the internal server, `stop` and the bare command --------------------------------------------------------------------------------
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
} else if (cmd === 'stop') {
  const dir = trustedDir(stateDir());
  let k = null; try { k = await connectHub({ dir, role: 'ctl', path: '/ctl', onMessage: () => {} }); } catch {}
  if (!k) { console.log('[e2ebot] no hub running'); process.exit(0); }
  const pid = readHubInfo(dir)?.pid;
  const gone = () => { try { process.kill(pid, 0); return false; } catch (e) { return e.code === 'ESRCH'; } };
  k.ws.send(JSON.stringify({ t: 'stop', reason: 'cli' }));
  for (const t = Date.now(); !gone() && Date.now() - t < 5000; ) await wait(100);
  k.ws.close();
  if (!gone()) { console.error('e2ebot: the hub did not stop in 5 s'); process.exit(1); }
  console.log(`[e2ebot] hub stopped (pid ${pid})`); process.exit(0);
} else if (!cmd) {
  // ---- bare command: the UI window of the hub --------------------------------------------------------------------------
  if (o.block.length || ['ui', 'values', 'fullUrls', 'interactive', 'profile', 'cdpPort', 'stateDir', 'replaces'].some(k => o[k] !== undefined)) fail('with no command only --no-open and --port are accepted');
  // Link mode: --no-open, E2EBOT_OPEN=0 or CI print a single-use link; E2EBOT_OPEN=1 (without --no-open) wins over CI.
  const link = noWindow({ noOpen: o.open === false });
  const dir = trustedDir(stateDir(), { create: true });
  const open = () => connectHub({ dir, role: 'ctl', path: '/ctl', onMessage: () => {} });
  const ask = (m, ms) => askHub(dir, m, ms);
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
      const r = await showWindow(dir, m => console.log('[e2ebot] ' + m));
      if (!r) console.log('[e2ebot] the e2ebot window is still starting');
      else if (r.state === 'open') console.log('[e2ebot] the e2ebot window is open');
      else console.log(`[e2ebot] could not open the e2ebot window: ${scrubTicket(r.why)}\n[e2ebot] open this link once (single use, 60 s): ${r.url}`);
    }
  } catch (e) { console.error('e2ebot: ' + e.message); process.exit(1); }
  process.exit(0);
}
// Options here plus E2EBOT_* (validated now, so a bad env value fails before anything starts).
let opts; try { opts = mergeOptions({ ui: o.ui, values: o.values, fullUrls: o.fullUrls, interactive: o.interactive, profile: o.profile, block: o.block }); } catch (e) { fail(e.message.replace('e2ebot: ', '')); }
const interactive = cmd === 'demo' ? opts.interactive ?? true : opts.interactive; // demo: on unless turned off explicitly

let scriptUrl = null;
if (cmd === 'run') {
  const file = path.resolve(pos[0]);
  try { if (!fs.statSync(file).isFile()) fail(`not a file: ${pos[0]}`); fs.accessSync(file, fs.constants.R_OK); }
  catch (e) { fail(`script not readable: ${pos[0]} (${e.code || e.message})`); }
  scriptUrl = pathToFileURL(file).href;
}
const persistent = !!(opts.profile || o.cdpPort);
const urls = cmd === 'open' ? pos.map(u => { try { return new URL(u).href; } catch { return fail(`not a URL: ${u}`); } }) : [];

// Resources are released in reverse order; the live view closes first so the UI sees the run end at once.
let cdpDir = null, demo = null, browser = null, browserStart = null, view = null, viewStart = null, closing = null, closingAt = 0;
const startup = new AbortController(); // a signal during liveView() start-up makes it close its server itself
function shutdown(code) {
  if (code >= 128 && !closing) console.log('[e2ebot] stopped');
  if (closing) {
    // `npm exec` forwards a group signal a few ms after the direct one: that echo is not a second Ctrl-C.
    if (code >= 128 && Date.now() - closingAt >= 1000) { console.error('[e2ebot] forced exit'); process.exit(code); }
    return closing;
  }
  closingAt = Date.now();
  closing = (async () => {
    const force = setTimeout(() => { console.error('[e2ebot] cleanup timed out'); process.exit(code); }, 8000); force.unref();
    startup.abort();
    await (view ?? await viewStart?.catch(() => null))?.close().catch(() => {});
    // On a loaded machine Chromium can take 10 s or more to exit after a graceful close. Wait 2 s (a persistent profile
    // 6 s, so it can flush to disk), then go on: Playwright's own exit handler kills the browser and removes its temp dir.
    const b = browser ?? await browserStart?.catch(() => null);
    if (b) await Promise.race([b.close().catch(() => {}), new Promise(r => setTimeout(r, persistent ? 6000 : 2000).unref())]);
    if (cdpDir) fs.rmSync(cdpDir, { recursive: true, force: true });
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
  let profileDir = opts.profile;
  if (o.cdpPort) {
    await new Promise((res, rej) => { const s = net.createServer(); s.once('error', e => rej(e.code === 'EADDRINUSE' ? new Error(`--cdp-port ${o.cdpPort}: the port is in use`) : e)); s.listen(o.cdpPort, '127.0.0.1', () => s.close(res)); });
    if (!profileDir) profileDir = cdpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'e2ebot-cdp-'));
    launchOpts.args.push(`--remote-debugging-port=${o.cdpPort}`, '--remote-debugging-address=127.0.0.1');
  }
  browserStart = persistent ? launchPersistentChromium(profileDir, launchOpts) : launchChromium(launchOpts);
  browser = await browserStart;
  // Registered after the launch, so it runs after Playwright's exit handler has killed Chromium: a forced exit still removes the temp profile.
  if (cdpDir) process.on('exit', () => { try { fs.rmSync(cdpDir, { recursive: true, force: true }); } catch {} });
  if (closing) await closing;
  if (o.cdpPort) {
    let up = false;
    for (const t = Date.now(); !up && Date.now() - t < 5000; ) { up = await fetch(`http://127.0.0.1:${o.cdpPort}/json/version`).then(r => r.ok, () => false); if (!up) await wait(100); }
    if (!up) throw new Error(`Chromium did not open the CDP port ${o.cdpPort}`);
  }
  const context = persistent ? browser : await browser.newContext();
  const firstPage = async () => (persistent && context.pages()[0]) || context.newPage();
  // liveView() adds E2EBOT_BLOCK itself: pass only the CLI rules (and the demo's login page).
  viewStart = liveView(context, { ui: o.ui, values: o.values ?? (demo ? true : undefined), fullUrls: o.fullUrls, interactive, block: [...o.block, ...(demo ? demo.block : [])], signal: startup.signal });
  view = await viewStart;
  if (closing) await closing;
  const showIt = focus => showWindow(trustedDir(stateDir()), m => console.log('[e2ebot] ' + m), focus);
  // In a terminal, Enter opens the window again (not for `run`: its script may read stdin).
  const keys = !view.live.closed && cmd !== 'run' && process.stdin.isTTY && view.live.hub.state !== 'log-only' && terminalJob() !== null;
  if (keys) enterShows(view.live, { show: () => showIt(true) });
  if (!view.live.closed) closedHint(view.live, undefined, 1000, keys ? 'press Enter' : undefined);
  // Started by hand in a terminal: bring the window to the front. Runs with no terminal (agents, CI) never take the focus.
  const raise = !!process.stdin.isTTY;
  const auto = view.live.closed ? null : autoOpen(view.live, { link: noWindow({ noOpen: o.open === false }), show: () => showIt(raise), raise });

  if (cmd === 'demo') await demo.scenario(context, { interactive: view.live.interactive, live: view.live, firstPage: persistent ? context.pages()[0] : undefined });
  else if (cmd === 'open') {
    for (const [i, url] of urls.entries()) {
      const failed = await (await (i === 0 ? firstPage() : context.newPage())).goto(url).then(() => null, e => e);
      const shown = cleanUrl(url, opts.fullUrls);
      console.log('[e2ebot] ' + (failed ? `could not load ${shown}: ${scrubTicket(failed.message.split('\n')[0].replace(/ at \S+$/, ''))}` : `loaded ${shown}`));
    }
    if (o.cdpPort) console.log(`[e2ebot] CDP endpoint http://127.0.0.1:${o.cdpPort} (connectOverCDP; every tab it opens streams too; any local process can drive this browser)`);
    await Promise.race([auto?.done, wait(15000)]);
    const n = context.pages().length;
    console.log(`[e2ebot] streaming ${n} ${n === 1 ? 'tab' : 'tabs'}; ${keys ? 'press Enter to show the e2ebot window, Ctrl-C to stop' : 'press Ctrl-C to stop'}`);
    await new Promise(() => {});
  } else {
    console.log(`[e2ebot] running ${pos[0]}`);
    const mod = await import(scriptUrl);
    if (typeof mod.default !== 'function') throw new Error(pos[0] + ' must export a default (async) function');
    await mod.default({ context, page: await firstPage(), live: view.live, args: o.rest });
    console.log('[e2ebot] script done');
  }
  await shutdown(0);
} catch (e) {
  if (!closing) { console.error('[e2ebot] ' + (e?.code === 'PROFILE_IN_USE' ? e.message : e?.stack || e)); await shutdown(1); }
}
