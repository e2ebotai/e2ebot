// Shared by the CLI: ask the hub for the e2ebot UI window (the bare command and the runs).
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
import { connectHub } from './hub-auth.mjs';
import { installChromium } from './app-window.mjs';

/** Hides a navigation ticket (`#t=<ticket>`) in a diagnostic: the ticket belongs on the single-use link line only. */
export const scrubTicket = s => String(s).replace(/#t=[A-Za-z0-9_-]+/g, '#t=…');

/** Link mode (no window): `--no-open`, E2EBOT_OPEN=0 or CI; E2EBOT_OPEN=1 wins over CI unless `--no-open`. */
export function noWindow({ noOpen, env = process.env } = {}) {
  return noOpen === true || (env.E2EBOT_OPEN !== '1' && (env.E2EBOT_OPEN === '0' || !!env.CI));
}

/** One short /ctl socket per question (it lives 10 s). Resolves to the hub's answer, or undefined after `ms`. */
export async function askHub(dir, msg, ms = 9000) {
  const k = await connectHub({ dir, role: 'ctl', path: '/ctl', onMessage: () => {} });
  try { return await new Promise(res => { const t = setTimeout(res, ms); k.ws.once('message', d => { clearTimeout(t); res(JSON.parse(d.toString())); }); k.ws.send(JSON.stringify(msg)); }); } finally { k.ws.close(); }
}

/** Installs Chromium when missing, then asks the hub to show its window (raised when `focus`). Resolves to `{ state: 'open' }`, `{ state, why, url }` or undefined. */
export async function showWindow(dir, say = console.log, focus = true) {
  if (!process.env.E2EBOT_CHROME_EXE && !fs.existsSync((await import('playwright-core')).chromium.executablePath())) await installChromium().catch(e => say(e.message.split('\n')[0]));
  return askHub(dir, { t: 'show', focus });
}

/** Shows the window with `show` and prints one result line. Never throws. */
async function showAndSay(show, say, ok = 'opened the e2ebot window') {
  try {
    const r = await show();
    if (r?.state === 'open') say(ok);
    else if (r?.url) say(`could not open the e2ebot window: ${scrubTicket(r.why)}\n[e2ebot] open this link once (single use, 60 s): ${r.url}`);
    else say('the hub did not answer the window request; if no window shows up, run "npx e2ebot"');
  } catch (e) { say(`could not open the e2ebot window: ${String(e?.message || e).split('\n')[0]}`); }
}

/**
 * 'fg' when this process is in the terminal's foreground job, 'bg' when it is not, null when `ps` cannot tell (no `ps`,
 * or one without `tpgid`, such as BusyBox). A background job (`&`, or Ctrl-Z then `bg`) that reads the terminal is
 * stopped by SIGTTIN, so it must not read. Windows has no jobs.
 */
export function terminalJob() {
  if (process.platform === 'win32') return 'fg';
  try {
    const [pgid, tpgid] = execFileSync('ps', ['-o', 'pgid=,tpgid=', '-p', String(process.pid)], { encoding: 'utf8', timeout: 2000, stdio: ['ignore', 'pipe', 'ignore'] }).trim().split(/\s+/).map(Number);
    return pgid > 0 && Number.isInteger(tpgid) ? (pgid === tpgid ? 'fg' : 'bg') : null;
  } catch { return null; }
}

/**
 * For `open` and `demo` in a terminal: each Enter on `input` opens the e2ebot window, or brings it to the front, while
 * the run streams to the hub. One request at a time; lines typed meanwhile are ignored. It reads only while the process
 * is in the foreground job: checked at start, on each SIGCONT (Ctrl-Z then `bg`/`fg`) and every `every` ms while it does
 * not read (`fg` of a running job sends no signal). It stops for good when the run goes log-only. Returns a function
 * that stops listening and lets the process exit.
 */
export function enterShows(live, { show, say = m => console.log('[e2ebot] ' + m), input = process.stdin, foreground = () => terminalJob() === 'fg', signals = process, every = 1000 }) {
  let busy = false, on = false, poll = null;
  const onData = d => {
    if (busy || !/[\r\n]/.test(String(d)) || live.closed) return;
    if (live.hub.state === 'log-only') { if (!live.hub.waiting) stop(); return; } // waiting for a new hub: ignore; a final log-only: detach
    if (live.hub.state !== 'connected') return say('not connected to the e2ebot hub; try again in a moment');
    busy = true; showAndSay(show, say, 'the e2ebot window is open').finally(() => { busy = false; });
  };
  const check = () => {
    if (foreground()) {
      clearInterval(poll); poll = null;
      if (!on) { on = true; input.on('data', onData); input.resume?.(); input.unref?.(); }
      return;
    }
    if (on) { on = false; input.off('data', onData); input.pause?.(); }
    if (!poll) { poll = setInterval(check, every); poll.unref?.(); }
  };
  const stop = () => { offState?.(); signals.off('SIGCONT', check); clearInterval(poll); poll = null; if (on) { on = false; input.off('data', onData); input.pause?.(); } };
  // A run that gave up (log-only and not waiting for a new hub) or ended never reconnects: stop reading and polling for good.
  const offState = live.onState?.(st => { if (st === 'closed' || (st === 'log-only' && !live.hub.waiting)) stop(); });
  check(); signals.on('SIGCONT', check);
  return stop;
}

/**
 * For a CLI run: when the last e2ebot UI that showed the run closes while the run still streams, say how to reopen it.
 * The check waits `ms`; a viewer coming back or any change of the hub state (a lost hub, a stop, the run closing)
 * cancels it, since those drop the viewers just before they change the state.
 */
export function closedHint(live, say = m => console.log('[e2ebot] ' + m), ms = 1000, how = 'run "npx e2ebot"') {
  let t = null;
  const cancel = () => { clearTimeout(t); t = null; };
  const offState = live.onState(cancel);
  const offViewers = live.onViewers(watched => {
    cancel(); if (watched) return;
    t = setTimeout(() => { t = null; if (!live.closed && live.hub.state === 'connected' && live.viewers() === 0) say(`the e2ebot window was closed; ${how} to open it again`); }, ms);
    t.unref?.();
  });
  return () => { cancel(); offState(); offViewers(); };
}

/**
 * For a CLI run: once, when the run first connects, print what happens to the window. With `link` (no window wanted) it
 * only prints a hint. Else it waits for a viewer (a UI is already open: do nothing, or with `raise` bring the window to
 * the front) and, with none, shows the window. Never throws and never delays the caller. Returns a function that stops listening; its `done` promise settles once
 * the window line is printed.
 */
export function autoOpen(live, { link, show, say = m => console.log('[e2ebot] ' + m), viewerMs = 1500, raise = false }) {
  let done = false, settle;
  const printed = new Promise(r => { settle = r; });
  const streams = () => !live.closed && live.hub.state === 'connected';
  const go = () => {
    if (done) return; done = true;
    (async () => {
      try {
        if (link) return say('--no-open: watch it with "npx e2ebot"');
        const seen = await live.waitViewer(viewerMs);
        if (seen && !raise) return say('the e2ebot window is already open: the run shows there');
        if (!streams()) return; // closing, or the run no longer streams: nothing to show
        await showAndSay(show, say, seen ? 'showed the e2ebot window' : undefined);
      } catch {}
    })().finally(settle);
  };
  const stop = s => s === 'log-only' || s === 'closed';
  if (live.closed || stop(live.hub.state)) { settle(); return Object.assign(() => {}, { done: printed }); } // streams nothing: no wait
  if (live.hub.state === 'connected') { go(); return Object.assign(() => {}, { done: printed }); }
  const off = live.onState(s => { if (s === 'connected') { off(); go(); } else if (stop(s)) { off(); settle(); } });
  return Object.assign(() => off(), { done: printed });
}
