# e2ebot

Watch headless Playwright/Chromium tabs live in your browser.

Your tests keep running headless. e2ebot streams each tab (screencast frames, plus a short event log of clicks,
inputs, navigations, console messages and requests) to a WebSocket on `127.0.0.1`. The dashboard at
**https://e2ebot.ai** shows every window (browser context) as a card with a strip of its tabs. Nothing leaves your machine: the dashboard is a static page, and your
browser connects straight to the local runner.

```bash
npx e2ebot demo
```

The first time, Chrome asks whether **e2ebot.ai** may reach apps on this device (Local Network Access). Allow it.

The dashboard moved from https://e2e.bot to https://e2ebot.ai in 0.5.0. Older versions do not work with it: update.
Since 0.6.0 the bare https://e2ebot.ai/ never shows a run (it only says whether runs exist): the links of 0.5.0, which
have no `?port=`, need an update too.
Since 0.7.0 a run takes any free port unless `--port` is given (no fixed default port): use the `/local` page, or the
port the run prints.

## Install

```bash
npm i -D e2ebot
```

Requires Node >= 20. Chromium comes from Playwright (`playwright-core`). The CLI downloads it on first use if it is
missing. On Linux you may also need `npx playwright-core install-deps chromium`.

Video frames need Chromium (CDP screencast). Firefox and WebKit contexts stream events only.

## CLI

```text
npx e2ebot demo [options]                 Built-in demo: local test pages driven for ~60 s.
npx e2ebot open [options] <url...>        Open the URLs and stream them until Ctrl-C.
npx e2ebot run [options] <script.mjs> [script args...]
npx e2ebot watch [--port <n>] [--no-open] Watch every running e2ebot run on one page.
```

A `run` script default-exports an async function. It runs as ordinary Node code with your user's privileges: only run
scripts you trust.

```js
// smoke.mjs
export default async ({ context, page, live, args }) => {
  await page.goto('https://example.com');
  await page.getByRole('link').first().click();
};
```

Options (the older `E2E_BOT_*` names (and bare `E2E_BOT`) still work, with a deprecation warning on stderr; `E2EBOT_*` wins when both are set):

| Option | Env | Meaning |
|---|---|---|
| `--block <rules>` | `E2EBOT_BLOCK` | Comma-separated URL prefixes whose pages are never streamed (e.g. your login page); the card header only names the origin and the rule. `/path` matches that path on any host. |
| `--no-open` | `E2EBOT_OPEN=0` | Do not open the dashboard. Also off when `CI` is set. |
| `--port <n>` | `E2EBOT_PORT` | Live server port. Not given or 0: any free port (the run prints it). A port in use is an error. The dashboard URL always carries `?port=<n>`. |
| `--values` | `E2EBOT_VALUES=1` | Show typed field values in the event log (secret-looking fields stay masked). |
| `--full-urls` | `E2EBOT_FULL_URLS=1` | Keep query strings and token-like fragments in URLs. |
| `--interactive` | `E2EBOT_INTERACTIVE=1` | Let the person take control of a tab from the dashboard (see below). On by default for `demo`; `--no-interactive` or `E2EBOT_INTERACTIVE=0` (also `false`, `no`, `off`) turns it off. `open` and `run` stay opt-in. |
| `--profile <dir>` | `E2EBOT_PROFILE` | Headless persistent Chromium profile in this folder (created if missing): cookies and logins stay on disk between runs, and its first blank tab is the first page. It keeps logins on disk: use a dedicated folder, never your everyday Chrome profile. A profile another browser holds is refused (exit 1). CLI and `launchPersistentChromium(dir)` only, not the Playwright Test fixtures. |
| | `E2EBOT_ORIGINS` | Dashboard origins allowed to connect (default `https://e2ebot.ai`). |
| | `E2EBOT_LOG` | Append the run's text messages to this JSONL file (see below). |
| | `E2EBOT_LABEL` | Name of this run on the local runs page (default: folder name plus git branch, e.g. `shop · feature-x`). |
| | `E2EBOT_STATE_DIR` | Where runs register themselves (default `~/.e2ebot`, in `runs/`). |
| | `E2EBOT_INDEX_PORT` | Port of the runs index that each run starts in the background when none listens (default 3223; `0` = never; `0` when `CI` is set). |
| | `E2EBOT_CHROME_EXE` | Chromium binary to use instead of Playwright's. |

Command-line options win over `E2EBOT_*` variables; block rules from both are combined.

`E2EBOT_LOG` writes one JSON object per line: `{"type":"tab","tab":{…}}`, `{"type":"event","tabId","ev"}`,
`{"type":"blocked","tabId","url"}` and `{"type":"closed","tabId"}`, exactly as sent to viewers (no frames, no snapshots).
The file is made private (mode 0600); if it cannot be (a file owned by another user, a symlink, not a regular
file), nothing is written and a warning is printed. On Windows the mode bits do not set an ACL: the file gets its
folder's permissions, so point it at a private folder. Lines are dropped, with a warning, if the disk falls far behind.

### Watching many runs at once (`npx e2ebot watch`)

Several sessions, or several Playwright workers, can each run their own live server (on a free port). Every run
writes a small record to `~/.e2ebot/runs/` (`E2EBOT_STATE_DIR` moves it) and removes it when it ends. One small index
server per computer lists them on `ws://127.0.0.1:3223/runs`: every run (`demo`, `open`, `run`, `liveView()`, the
Playwright Test fixtures) starts it in the background when none listens there (not under `CI`; `E2EBOT_INDEX_PORT`
picks another port, `0` turns it off). When another program holds the port, the run prints a warning and goes on,
unlisted. `npx e2ebot watch` starts the same index if needed (`--port <n>` picks another port) and opens
**https://e2ebot.ai/local** (the first `E2EBOT_ORIGINS` origin, plus `?port=<n>` for a non-default index port). That page
lists the runs and connects to each one directly: frames never pass through the index. Run it again to focus the open
tab. `--no-open` (or `E2EBOT_OPEN=0`, or `CI`) only starts the index and prints the link. The index stops by itself
after 10 minutes with no runs and no viewers. It applies the same `Origin` and `Host` checks as a live server, and a
viewer only sees runs that list its origin. The port must be fixed (1-65535). `watch` exits 1 when the index on that port uses another state dir or does not allow the first origin. A viewer that stops answering pings, or falls far behind, is dropped.

The single-run page (`https://e2ebot.ai/?port=<n>`) also asks the index on port 3223 (`&index=<n>` for another port)
which runs exist. While it lists any run (the one shown included), a banner says that tests are running on this
computer and links to `/local`. The bare `https://e2ebot.ai/` (no `?port=`) never streams a run: it asks the same index
and always shows how to start one (`npx e2ebot demo`), under that banner while runs exist. Neither page is counted as a viewer: they do
not keep an idle index alive.

Up to 0.5.0 the command was `npx e2ebot runs` and the page `/runs`; both are gone (`/runs` answers 404).

A run captures frames only while a dashboard watches it: with no viewer the screencast pauses (events, tab changes and
the `E2EBOT_LOG` file keep flowing), so a run that nobody watches costs almost no CPU.

### Taking control of a tab (`--interactive`)

Some pages need a person: a "prove you are human" check, a consent wall, a form only you can fill. With
`--interactive` the runner prints a **control link** (`…/?port=<n>#control=<run>.<token>`) and opens it instead of the
plain dashboard. `npx e2ebot demo` does this by default (`--no-interactive` turns it off). On that dashboard each window is a row of live tiles, one per tab (the active tab has a blue outline; click a tile to make it active), and each row has a **Take control** button: the active tile grows to fill the page, and your clicks,
scrolls and typing on it go to that headless tab as trusted input (`isTrusted`, through Playwright's mouse and
keyboard, cross-origin iframes included). Take control is available for an open active tab (not while it is blocked). Control follows new tabs and popups of the controlled window only (they become the active tab); while controlled, a ↻ button reloads the active tab. **Give back to the bot** ends it. Your script waits for the result as usual,
e.g. `await page.waitForURL('**/welcome', { timeout: 0 })`. `npx e2ebot demo` ends with such a check. Without `--interactive` the button is shown but disabled, with a hint.

- The link is single use: the first dashboard that opens it gets a session (kept in that browser tab's
  `sessionStorage`, so a reload keeps control); the token is removed from the address bar. Other viewers stay
  read-only. Whoever holds the link drives the browser with the script's cookies: do not share it.
- Blocked tabs can never be taken, and control ends when a tab becomes blocked or closes.
- The event log gets `node:input` events with the kind only (`take`, `release`, `click`, `text`, `key`), never keys,
  text or coordinates.
- Headless Chromium can still be recognised by some bot checks, however human the input.

## Playwright Test

Install `@playwright/test` next to `e2ebot` (it is an optional peer dependency used only by `e2ebot/test`).

```js
// my.spec.mjs
import { test, expect } from 'e2ebot/test';

test('home', async ({ page }) => {
  await page.goto('https://example.com');
  await expect(page).toHaveTitle(/Example/);
});
```

The same fixtures also ship as [`@e2ebot/test`](https://www.npmjs.com/package/@e2ebot/test) (`npm i -D @e2ebot/test
@playwright/test`, then `import { test, expect } from '@e2ebot/test'`), the way `@playwright/test` sits next to
`playwright`.

Or merge it into your own fixtures: `import { fixtures } from 'e2ebot/test'; const test = base.extend(fixtures);`
(in TypeScript: `base.extend<{}, E2ebotWorkerFixtures>(fixtures)`).

Options go in `playwright.config`:

```js
use: { e2ebot: { block: ['https://login.example.com/'], values: false } }
```

- The legacy option `e2eBot` and fixture `e2eBotLive` still work: `e2eBot` is read with a warning, its block rules are combined with those of `e2ebot`, and `enabled: false` in either turns streaming off. Use the new names.
- Options from `playwright.config` win over `E2EBOT_*` variables; block rules from both are combined.
- Off when `CI` is set, unless `E2EBOT=1`. `E2EBOT=0` turns it off everywhere.
- Every parallel worker streams. Worker 0 uses the configured port (default: a free one); the other workers use free ports. `npx e2ebot watch` shows them all; each is labelled `<label> · w<N>`. Only worker 0 opens the dashboard.
- With `E2EBOT_LOG` / `logFile`, worker 0 keeps the file name; worker N writes `<name>.w<N><ext>` (`run.jsonl` becomes `run.w2.jsonl`).
- `use: { e2ebot: { label: 'checkout' } }` (or `E2EBOT_LABEL`) names the runs.

## Library

```js
import { launchChromium, liveView } from 'e2ebot';

const browser = await launchChromium();
const context = await browser.newContext();
const view = await liveView(context, { block: ['/login'], open: true });
const page = await context.newPage();
await page.goto('https://example.com');
// ...
await view.close();
await browser.close();
```

`liveView(context, opts)` starts the server and attaches the context. `view.attach(otherContext)` streams another
context to the same dashboard. Lower-level pieces (`createLive`, `attachLive`, `showDashboard`) are exported too; see
`src/index.d.ts`.

## Security and privacy

- **The server listens on `127.0.0.1` only.** It accepts a WebSocket only when the `Origin` is an allowed dashboard
  origin and the `Host` is `127.0.0.1:<port>`. Any process on your machine can still connect, though, by sending
  those headers. Do not run it on a shared machine with data you would not show other local users.
- **Frames show whatever the page shows.** Use `--block` for pages that display secrets (login, MFA, payment). A tab
  is held back from the moment it requests a blocked URL (including from an iframe) until a non-blocked document
  commits, and streaming resumes only once the new document (and any visible iframe that left a blocked page) has
  painted. Client-side route changes (`pushState`/`replaceState`) into or out of a blocked path are caught on a
  best-effort basis only: block the login host when you can. With `page.clock` paused, an iframe that left a blocked
  page cannot confirm its paint, so that tab stays hidden until the clock runs again. The card header of a blocked
  tab names only the origin and the rule that matched, as you wrote it, with `…` when the URL goes on
  (`https://app.test/login…` for rule `/login`); a RegExp or function rule shows the origin only. When only an
  iframe is blocked, the header keeps the URL it already showed (the origin only for a tab blocked when attached).
  Nothing from a blocked page's own path, query or fragment is shown, whatever `--full-urls` says.
- **Event log**: password fields and fields that look like secrets (`autocomplete` hints, names, ids, placeholders,
  `aria-label`, `<label>` or `aria-labelledby` text such as `token`, `otp`, `card`, `pin`) are masked inside the page
  and never leave it. Other field values are dropped in Node unless `--values` is on. URL credentials are always
  removed; unless `--full-urls` is on, query strings become `?…`, `#…=…` fragments become `#…` and opaque URLs
  (`data:`, `javascript:`, `mailto:`, `tel:`…) keep only their scheme. URLs inside page titles get the same treatment,
  and blocked ones become `[blocked]`.
- **Run registry**: each run writes `<runId>.json` (pid, port, label, allowed origins, start time) to `~/.e2ebot/runs/`
  (mode 0600, folder 0700; refused when the folder is a symlink or owned by another user; a record is skipped, with one warning, when the run id has characters outside `A-Za-z0-9._-`, is over 64 characters, or is already registered; the reader ignores symlinks, foreign-owned and oversized files). The label defaults to the
  working folder's name and git branch. Both are sent to any viewer on an allowed origin and are readable by your
  user. Set `E2EBOT_LABEL` for a name that reveals neither.
- **Remote input is off** unless `--interactive`: the server then ignores every message from viewers. With it, only
  the dashboard holding the run's control token can send input, to tabs that are not blocked (see above).
- **Console and error text is forwarded as is** (first 200 characters). If your app logs secrets, block that page or
  do not stream it.
- Viewers are not authenticated beyond the `Origin`/`Host` checks above (see the first point); only control needs
  the token.
- The dashboard has a strict CSP (`connect-src ws://127.0.0.1:*`, no inline scripts or styles), and only renders
  socket data as text and images.
- After `detach()`, the binding and init script stay installed on the context (Playwright cannot remove them); the
  events they still send are ignored. Attaching the context again reuses them.

## Self-hosting the dashboard

`src/ui/` is the whole dashboard (static files; `site/` only holds the Cloudflare Pages extras). Serve it from your own origin and allow that origin:
`E2EBOT_ORIGINS=https://dash.example.com`. `scripts/deploy-site.sh` deploys it to Cloudflare Pages.

## AI agents

`AGENTS.md` (also in the npm package, at `node_modules/e2ebot/AGENTS.md`) tells coding agents how to drive the CLI:
`--no-open`, running many runs side by side (`E2EBOT_LABEL`, `npx e2ebot watch`), blocking secret pages, reading the run from an `E2EBOT_LOG` JSONL file, and exit codes.

## License

MIT, see `LICENSE`.
