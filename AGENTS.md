# e2ebot: notes for AI agents

e2ebot streams headless Playwright/Chromium tabs to the e2ebot UI (through a local hub) so a person can watch them live.
`README.md` is the full reference (options, Playwright Test fixtures, library API, security). This file covers what
an agent needs: part 1 for any project that uses the CLI, part 2 for working on this repository.

## 1. Using the CLI from an agent

```bash
npx e2ebot [--no-open] [--port <n>]                  # open the UI window (or print a single-use link with --no-open)
npx e2ebot demo [options]                            # built-in demo, ~60 s, then exits
npx e2ebot open [options] <url...>                   # opens absolute URLs (https://…), streams until stopped
npx e2ebot run  [options] <script.mjs> [args...]     # runs your script, exits when it returns
npx e2ebot stop                                      # stop the hub and its UI window
```

- **Options go before the script.** In `run`, everything after `<script.mjs>` is passed to the script as `args`
  untouched: in `run s.mjs --no-open`, the script gets `--no-open`.
- A `run` script default-exports `async ({ context, page, live, args }) => { ... }` and runs as ordinary Node code
  with the user's privileges.
- Needs Node >= 20. Chromium comes from Playwright and is downloaded on first use if missing (not when
  `E2EBOT_CHROME_EXE` points at a binary). On Linux, `npx playwright-core install-deps chromium` may be needed.

**Before starting it**
- `demo`, `open` and `run` open the e2ebot window on the person's screen when no UI is open. Pass `--no-open` to them
  (or set `E2EBOT_OPEN=0`) unless the person asked for the window. `--port` works only with the bare `npx e2ebot`. `demo`, `open` and `run` reject it (exit 2). `E2EBOT_PORT` is not read. Any unknown command or option prints the help on stderr and exits 2.
- Every run connects to one local hub (state dir `~/.e2ebot`, `E2EBOT_STATE_DIR` moves it). The first run starts it in
  the background when none runs. The hub **outlives the run** and exits by itself after 10 minutes with no runs and no
  viewers. Closing the e2ebot window stops it at once when no run is connected; with runs it stays, and each CLI run that no other e2ebot UI shows prints `the e2ebot window was closed; run "npx e2ebot" to open it again` (`press Enter to open it again` for `open` and `demo` in a terminal: there Enter opens or raises the window). A hub that a person stops on purpose stays stopped: the runs that were connected keep only their JSONL log until a hub starts again (bare `npx e2ebot`, or another run). They never start a hub themselves; they wait, reconnect to the next one and print `connected to the e2ebot hub` again.
  `E2EBOT_HUB_PORT` (default 3223, `0` = any free port) is read only by the hub a run starts: set it only in tests.
- Bare `npx e2ebot`, and `stop` talk to the hub; `--no-ui` keeps a run off it. Only the library and the Playwright Test fixtures never open the window.
- A run prints `connected to the e2ebot hub on 127.0.0.1:<port> as "<label>" (run-…)` when it connects, then one of `opened the e2ebot window`,
  `showed the e2ebot window` (stdin is a terminal), `the e2ebot window is already open: the run shows there`, `--no-open: watch it with "npx e2ebot"`,
  `could not open the e2ebot window: <why>` or `the hub did not answer the window request; …`. `open` prints `loaded <url>` per URL, `run` prints `running <script>` and
  `script done`, and a signal prints `stopped`. A run also prints
  `e2ebot UI lost; reconnecting (the JSONL log goes on)` when it loses the hub.
- Pass `--no-ui` (or `E2EBOT_UI=0`, or `register: false` in the library) to stream nothing: the run keeps only its JSONL
  log and never starts or contacts a hub. `CI` does the same unless `E2EBOT_OPEN=1` or `E2EBOT_UI=1`. A log-only run
  prints `e2ebot UI <why>; this run keeps only its JSONL log` on stderr when the UI is gone for good. After a deliberate stop the line is `e2ebot UI stopped; this run keeps only its JSONL log until an e2ebot UI starts again`.
- Each test gets one color in the UI: all browsers of a process share it (a `playwright test` run: all its workers). `E2EBOT_GROUP=<name>` makes several runs share one color and sit together; only a hash of it reaches the hub.
- Set `E2EBOT_LABEL` (e.g. the task name) in each session so the person can tell the runs apart. The default label is
  the folder name plus the git branch.
- The person watches all runs in the e2ebot UI. Start it only when asked. Bare `npx e2ebot` raises the UI window on the
  person's screen: pass `--no-open`, as the rule above says (it prints a single-use link and exits 0).

- Block pages that show secrets (login, MFA, payment): `--block https://login.example.com/,/login`. A rule is a URL
  prefix (an origin alone covers that whole origin), or `/path`: a case-insensitive path prefix on any host
  (`/login` also matches `/login-help`; use `/login/` for the subtree only). While a tab's request for a blocked URL is pending, or the tab is
  on a blocked URL, nothing new of it is streamed except, for the card header, the origin plus the rule that matched
  (`https://app.test/login…` for rule `/login`; origin only for a RegExp or function rule); a viewer joining then
  gets no title, no earlier events and no last frame of that tab (the hub history drops the rows from before the block); its frames resume only after a non-blocked page has painted. Route changes inside a single-page app (`pushState`) are caught only on a best-effort
  basis, so block the whole login host when you can.
- What reaches the stream: screencast frames (what the page shows, typed text included, whatever `--values` says), and
  the events and tab data that also go to the log file: URLs (credentials removed; query strings and fragments
  containing `=` or `%3D` and everything after the colon of `data:`, `javascript:`, `mailto:`… URLs removed unless `--full-urls`; a bare `#token`
  stays), and console and error text **as is**
  (first 200 characters). Typed values of non-secret fields are dropped unless `--values` is on; `demo` turns
  `--values` on for its own pages.
  Check the environment too: an inherited `E2EBOT_VALUES=1`, `E2EBOT_FULL_URLS=1` or `E2EBOT_BLOCK` applies. Only `E2EBOT_*` names are read.
  Do not turn on `--values` or `--full-urls` unless asked.
- `--interactive` (or `E2EBOT_INTERACTIVE=1`) lets the person drive a tab from the e2ebot UI (human checks, forms).
  Use it only when the person asked to take over. `demo` turns it on by default (and ends with a 5 minute human check):
  pass `--no-interactive` (or set `E2EBOT_INTERACTIVE=0`) for an unattended demo. `open` and `run` stay opt-in. There is no control link: any authenticated UI can take a tab
  (one holder at a time, a second take gets `busy`). With `--no-ui`, or `CI` without `E2EBOT_UI=1` / `E2EBOT_OPEN=1`, the demo skips its human check.
  Wait for the effect of their action in the script (`page.waitForURL`, `locator.waitFor`); the JSONL log shows `node:input` events (`take`, `release`,
  `click`, `text`, `key`, `reload`; kind only).
- `--profile <dir>` (or `E2EBOT_PROFILE`) keeps cookies and logins in that folder between runs (first page reused).
  Use a dedicated folder, never the person's everyday Chrome profile; do not pass one unless asked.
- `open --cdp-port <n>` opens Chrome's remote debugging on `127.0.0.1:<n>`: other processes drive the same browser with Playwright `chromium.connectOverCDP('http://127.0.0.1:<n>')`, and every tab it opens streams too, also in contexts a client creates. Connect after the run prints `[e2ebot] CDP endpoint …`: the port opens earlier, before the run streams. Use it when several agent steps must drive one browser. Any local process can drive it: never with real credentials on a shared machine.

**While it runs**
- `open` never exits by itself: start it in the background and stop it with SIGINT or SIGTERM when done.
  Its line `streaming <n> tabs; press …` does not mean every URL loaded: each URL prints `loaded <url>` or
  `could not load <url>: <why>` before it.
- To see what happened without looking at the video (frames are not logged), set `E2EBOT_LOG` to a **new file per run** (it appends, and tab ids
  restart at `tab1` each run). One JSON object per line:
  - `{"type":"tab","tab":{"tabId","url","title","status":"open","win","opener"?}}` (`win`: one id per browser context, tabs
    of a context are one window; `opener`: tab id of the page that opened it; a new tab, a change of its URL or title, or the tab shown
    again after a block; may repeat)
  - `{"type":"event","tabId","ev":{"type",…}}`. Page events: `click`, `console.log`/`console.error`/…, `error`,
    `unhandledrejection`, `fetch-start`/`fetch-end`, `xhr-start`/`xhr-end`, `doc-start`, `load`, `popstate`,
    `hashchange`, … Runner events: `node:navigated`, `node:requestfailed`, `node:http<status>` (e.g. `node:http404`),
    `node:popup`, `node:close`, `node:input` (`--interactive` only).
  - `{"type":"blocked","tabId","url","win","opener"?}` (`url`: the header text above; when only an iframe is blocked, the URL
    already shown, or the origin only for a tab blocked when attached; repeats when a blocked tab moves to another
    blocked URL) and `{"type":"closed","tabId"}`
  Filter it with `grep`/`jq` (for example
  `jq -c 'select(.type == "event" and (.ev.type == "error" or (.ev.type | tostring | startswith("node:http"))))'`)
  instead of reading it whole. Warnings about the log file (not writable, falling behind) go to stderr.

**Exit codes**: `0` done; `1` the script or the runner failed (stack on stderr); `2` bad usage (message on stderr); `129`/`130`/`143` stopped by SIGHUP/SIGINT/SIGTERM.

**Do not**
- run a `run` script you did not write or review;
- stream sensitive pages on a shared machine. The hub listens on `127.0.0.1` only and every connection proves that it
  holds the key in the private `ui.json`, but a local process that can read your files can read it too;
- stream pages with real credentials or personal data unless the person asked to watch them.

## 2. Working on this repository

| Path | What |
|---|---|
| `bin/e2ebot.mjs` | CLI (argument parsing, bare command, `demo`/`open`/`run`/`stop`, internal `__hub-serve`, shutdown) |
| `src/` | library: `index.mjs` (`liveView`, `launchChromium`, `launchPersistentChromium`, `mergeOptions`), `attach.mjs` (CDP screencast, blocking, URL/title cleaning), `app-window.mjs` (the hub's UI window: Playwright Chromium app window, navigation lock, `show`), `cli-window.mjs` (the open rule and the window request shared by the bare command and the runs), `hub-client.mjs` (the run side of the hub: connect, start a hub, relay wire, back-pressure, tab privacy filter), `run-control.mjs` (leases, the cleanup barrier, input checks), `run-state.mjs` (tabs, events, JSONL log), `hub.mjs`, `hub-auth.mjs`, `hub-ws.mjs`, `hub-relay.mjs`, `hub-lock.mjs` (the hub: lock, key file, Host/Origin/ticket checks, relay), `legacy-env.mjs` (old `E2E_BOT_*` names), `tap.js` (in-page event tap), `test.mjs` (Playwright Test fixtures), `index.d.ts`, `test.d.ts` |
| `packages/test/` | `@e2ebot/test`: re-exports `e2ebot/test`; same version as `e2ebot`, which it pins (bump both together, publish `e2ebot` first) |
| `src/ui/` | the UI (static files served by the hub, shown in the app window); `app-icon.png` is the macOS Dock icon, read from disk by `app-window.mjs`, never served |
| `site/` | the landing page at https://e2ebot.ai (static): `index.html`, `landing.css`, `landing.js`, `404.html`, `favicon.svg`, `_headers` (CSP) |
| `demo/demo.mjs` | local test pages and the scenario of `npx e2ebot demo` |
| `test/run.mjs` | test suite |

Commands:

```bash
npm test                 # whole suite, headless; run it after every change
npm run check            # eslint, tsc (.d.ts), jscpd, knip, shellcheck, shfmt; the pre-commit hook runs it
npm run demo
npm run e2e             # headless end-to-end run of the CLI, the dashboard and the hub (test/e2e.mjs; section j is the hub)
npm pack --dry-run       # what would be published (files: bin, src, demo, README.md, AGENTS.md, LICENSE)
```

The dev tools (`npm run check`) need Node ^20.19 || ^22.13 || >=24 (ESLint and knip floor). The package itself still runs on Node >= 20.

Run `git config core.hooksPath .githooks` once per clone to enable the pre-commit hook. shellcheck and shfmt run
natively when installed, else from pinned Docker images.

Rules:
- The CLI has no trace switch. `test/e2e.mjs` gets the hub's inbound trace from the test-owned launcher `test/hub-trace.mjs` (`startHub` with `_test.inbound`: role and message kind only, a 0600 file).
- Tests run headless (`launchChromium()`) and never open the person's browser: `open: false` in the library,
  `--no-open` or `E2EBOT_OPEN=0` for the CLI.
- This package is independent of any user project: no project-specific hosts, users or credentials in code, tests,
  docs or commit messages.
- Keep `README.md`, `bin/e2ebot.mjs` (`--help`), `src/index.d.ts`, `src/test.mjs`, `src/test.d.ts` and this file in
  step when options change.
- Security-sensitive code (`attach.mjs` blocking and URL cleaning, `hub*.mjs` (Host, Origin, ticket, HMAC checks), `hub-client.mjs` published set and frame filter, `run-control.mjs` input checks, `tap.js` masking)
  must fail closed: when something cannot be read or checked, hide the tab, drop the event or mask the value.
  Add a test for each case.
- `npm test` is not enough to call a change done. Before saying it works, and before any merge or publish, run
  `npm run e2e` (`node test/e2e.mjs [<repo dir>]`): the real CLI from the working tree (`demo`, `open`, `run`) against a real hub, with the
  UI from `src/ui/` opened in a headless browser. It checks that
  windows, tabs, frames and events show up, blocked tabs show only the origin and the rule, the exit leaves nothing
  running, and the UI and pages log no console errors. A skipped (n/a) section fails. Run the same on the previous commit
  (`git worktree add <tmp> HEAD~1`, then `node test/e2e.mjs <tmp>`) and compare, so a regression shows up as a difference. Headless only: never open the person's browser
  (`--no-open`/`E2EBOT_OPEN=0`); any Chrome for Testing it starts needs `--headless=new --use-mock-keychain` (on macOS
  Chrome waits for the Keychain before any network request, so headless it would load no page).
- Site deploys (`scripts/deploy-site.sh`, needs `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID`) and npm publishes
  are done only when the person asks; a publish needs the person's npm two-factor approval.
