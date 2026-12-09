#!/usr/bin/env node
// e2e.bot CLI: watch headless Chromium tabs live at https://e2e.bot.
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { liveView, launchChromium, launchPersistentChromium, mergeOptions, splitList, parsePort } from '../src/index.mjs';

const VERSION = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;
const HELP = `e2e.bot ${VERSION}: watch headless Chromium tabs live in your browser.

Usage:
  npx e2e.bot demo [options]                 Built-in demo: local test pages driven for ~60 s.
  npx e2e.bot open [options] <url...>        Open the URLs and stream them until Ctrl-C.
  npx e2e.bot run [options] <script.mjs> [script args...]
        Run your script: export default async ({ context, page, live, args }) => { ... }
        Everything after <script.mjs> goes to the script.

Options:
  --block <rules>    Comma-separated URL prefixes (or "/path" prefixes on any host) whose pages are never
                     streamed, e.g. login pages; the card header only names the origin and the rule.
                     Added to E2E_BOT_BLOCK.
  --no-open          Do not open the dashboard.                          Env: E2E_BOT_OPEN=0 (or CI set)
  --port <n>         Live server port (default 8787; 0 = any free port). Env: E2E_BOT_PORT
  --values           Show typed field values in the event log (secret-looking fields stay masked).
                                                                         Env: E2E_BOT_VALUES=1
  --full-urls        Show query strings and URL fragments.               Env: E2E_BOT_FULL_URLS=1
  --interactive      Let the dashboard opened with the printed control link click, scroll and type into the
                     tabs (to fill forms or pass a human check). Blocked tabs stay out of reach.
                                                                         Env: E2E_BOT_INTERACTIVE=1
  --profile <dir>    Keep cookies and logins in this folder between runs (headless persistent Chromium profile).
                     Use a dedicated folder, never your everyday Chrome profile.   Env: E2E_BOT_PROFILE
  -v, --version
  -h, --help

Other env: E2E_BOT_ORIGINS (dashboard origins, default https://e2e.bot), E2E_BOT_LOG (JSONL log file),
E2E_BOT_CHROME_EXE (Chromium binary to use instead of Playwright's).

Dashboard: https://e2e.bot (Chrome asks to let it reach apps on this device: allow it).`;

function fail(msg) { console.error('e2e.bot: ' + msg + '\nRun "npx e2e.bot --help" for usage.'); process.exit(2); }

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
    else if (k === '--port') { try { o.port = parsePort(val()); } catch (e) { fail(e.message.replace('e2e.bot: ', '')); } }
    else if (k === '--profile') o.profile = val();
    else if (k === '--no-open' && inline === undefined) o.open = false;
    else if (k === '--values' && inline === undefined) o.values = true;
    else if (k === '--full-urls' && inline === undefined) o.fullUrls = true;
    else if (k === '--interactive' && inline === undefined) o.interactive = true;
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
if (!cmd) { console.log(HELP); process.exit(2); }
if (!['demo', 'open', 'run'].includes(cmd)) fail(`unknown command "${cmd}"`);
if (cmd === 'demo' && pos.length) fail('demo takes no arguments');
if (cmd === 'open' && !pos.length) fail('open needs at least one URL');
if (cmd === 'run' && pos.length !== 1) fail('run needs a script: npx e2e.bot run <script.mjs> [args...]');
// Options here plus E2E_BOT_* (validated now, so a bad env value fails before anything starts).
let opts; try { opts = mergeOptions({ port: o.port, open: o.open, values: o.values, fullUrls: o.fullUrls, interactive: o.interactive, profile: o.profile, block: o.block }); } catch (e) { fail(e.message.replace('e2e.bot: ', '')); }

let scriptUrl = null;
if (cmd === 'run') {
  const file = path.resolve(pos[0]);
  try { if (!fs.statSync(file).isFile()) fail(`not a file: ${pos[0]}`); fs.accessSync(file, fs.constants.R_OK); }
  catch (e) { fail(`script not readable: ${pos[0]} (${e.code || e.message})`); }
  scriptUrl = pathToFileURL(file).href;
}
const urls = cmd === 'open' ? pos.map(u => { try { return new URL(u).href; } catch { return fail(`not a URL: ${u}`); } }) : [];

// Resources are released in reverse order; the live view closes first so the dashboard leaves at once.
let demo = null, browser = null, browserStart = null, view = null, viewStart = null, closing = null;
const startup = new AbortController(); // a signal during liveView() start-up makes it close its server itself
function shutdown(code) {
  if (closing) { if (code >= 128) { console.error('[e2e.bot] forced exit'); process.exit(code); } return closing; }
  closing = (async () => {
    const force = setTimeout(() => { console.error('[e2e.bot] cleanup timed out'); process.exit(code); }, 8000); force.unref();
    startup.abort();
    await (view ?? await viewStart?.catch(() => null))?.close().catch(() => {});
    await (browser ?? await browserStart?.catch(() => null))?.close().catch(() => {});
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
  const launchOpts = { handleSIGINT: false, handleSIGTERM: false, handleSIGHUP: false }; // shutdown() closes it
  // With a profile the context is the browser (closing it closes Chromium) and its blank first page is reused.
  browserStart = opts.profile ? launchPersistentChromium(opts.profile, launchOpts) : launchChromium(launchOpts);
  browser = await browserStart;
  if (closing) await closing;
  const context = opts.profile ? browser : await browser.newContext();
  const firstPage = async () => (opts.profile && context.pages()[0]) || context.newPage();
  // liveView() adds E2E_BOT_BLOCK itself: pass only the CLI rules (and the demo's login page).
  viewStart = liveView(context, { port: opts.port, open: o.open, values: o.values ?? (demo ? true : undefined), fullUrls: o.fullUrls, interactive: o.interactive, block: [...o.block, ...(demo ? demo.block : [])], signal: startup.signal });
  view = await viewStart;
  if (closing) await closing;

  if (cmd === 'demo') await demo.scenario(context, { interactive: view.live.interactive, firstPage: opts.profile ? context.pages()[0] : undefined });
  else if (cmd === 'open') {
    for (const [i, url] of urls.entries()) await (await (i === 0 ? firstPage() : context.newPage())).goto(url).catch(e => console.log('[e2e.bot] ' + url + ': ' + e.message.split('\n')[0]));
    console.log('[e2e.bot] streaming; Ctrl-C to stop');
    await new Promise(() => {});
  } else {
    const mod = await import(scriptUrl);
    if (typeof mod.default !== 'function') throw new Error(pos[0] + ' must export a default (async) function');
    await mod.default({ context, page: await firstPage(), live: view.live, args: o.rest });
  }
  await shutdown(0);
} catch (e) {
  if (!closing) { console.error('[e2e.bot] ' + (e?.code === 'PROFILE_IN_USE' ? e.message : e?.stack || e)); await shutdown(1); }
}
