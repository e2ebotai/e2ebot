// Opens the dashboard in the user's browser, or (macOS + Google Chrome) focuses the tab that is already connected.
import { spawn } from 'node:child_process';

const httpUrl = url => { const u = new URL(url); if (u.protocol !== 'https:' && u.protocol !== 'http:') throw new Error('not an http(s) URL: ' + url); return u.href; };

export function openUrl(url, log = console.log) {
  let href; try { href = httpUrl(url); } catch (e) { return log('open dashboard failed: ' + e.message); }
  // No shell anywhere: the URL is a single argv entry. On Windows, rundll32 avoids cmd.exe metacharacter parsing.
  const [cmd, args] = process.platform === 'darwin' ? ['open', [href]]
    : process.platform === 'win32' ? ['rundll32', ['url.dll,FileProtocolHandler', href]]
    : ['xdg-open', [href]];
  try { spawn(cmd, args, { stdio: 'ignore', detached: true }).on('error', e => log('open dashboard failed: ' + e.message)).unref(); }
  catch (e) { log('open dashboard failed: ' + e.message); }
}

// macOS: raise the Google Chrome window/tab showing `url` (or `url#…`). Resolves false (never throws) if none is found.
const FOCUS_SCRIPT = `on run argv
  set prefix to item 1 of argv
  set alt to item 2 of argv
  if application "Google Chrome" is not running then return "none"
  tell application "Google Chrome"
    repeat with w in windows
      set i to 0
      repeat with t in tabs of w
        set i to i + 1
        set u to URL of t
        if u is prefix or u starts with (prefix & "#") or u is alt or u starts with (alt & "#") then
          set active tab index of w to i
          set index of w to 1
          activate
          return "found"
        end if
      end repeat
    end repeat
  end tell
  return "none"
end run`;
export function focusChromeTab(url, { port8787 = true } = {}) {
  return new Promise(res => {
    // The default port also matches a dashboard opened with an explicit ?port=8787.
    let alt = url; try { const u = new URL(url); if (port8787 && !u.searchParams.has('port')) { u.searchParams.set('port', '8787'); alt = u.href; } } catch {}
    let p; try { p = spawn('osascript', ['-e', FOCUS_SCRIPT, url, alt], { stdio: ['ignore', 'pipe', 'pipe'] }); } catch { return res(false); }
    let out = ''; p.stdout.on('data', d => out += d); p.stderr.on('data', () => {});
    const t = setTimeout(() => { p.kill(); res(false); }, 3000); t.unref();
    p.on('error', () => { clearTimeout(t); res(false); });
    p.on('close', () => { clearTimeout(t); res(out.trim() === 'found'); });
  });
}

/**
 * An open dashboard tab with the permission granted reconnects within ~2 s: then it is only brought to the front
 * (best effort, macOS + Google Chrome). Otherwise a new tab is opened.
 */
export async function showDashboard(live, { waitMs = 3000, log = console.log, signal } = {}) {
  if (live.closed || signal?.aborted) return;
  // Interactive: always a new tab with the control link (a tab already open does not hold this run's claim).
  if (live.controlUrl) { openUrl(live.controlUrl, log); log('opened dashboard with control'); return; }
  const url = live.dashboardUrl;
  const seen = await live.waitViewer(waitMs ?? 3000);
  if (live.closed || signal?.aborted) return; // the run ended while waiting: do not open a tab for a server that is gone
  if (seen) {
    log('dashboard connected');
    if (process.platform === 'darwin') await focusChromeTab(url);
  } else { openUrl(url, log); log('opened dashboard ' + url); }
}
