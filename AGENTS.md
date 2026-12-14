# e2ebot: notes for AI agents

e2ebot streams headless Playwright/Chromium tabs to a dashboard at https://e2ebot.ai so a person can watch them live.
`README.md` is the full reference (options, Playwright Test fixtures, library API, security). This file covers what
an agent needs: part 1 for any project that uses the CLI, part 2 for working on this repository.

## 1. Using the CLI from an agent

```bash
npx e2ebot demo [options]                            # built-in demo, ~60 s, then exits
npx e2ebot open [options] <url...>                   # opens absolute URLs (https://…), streams until stopped
npx e2ebot run  [options] <script.mjs> [args...]     # runs your script, exits when it returns
npx e2ebot watch [--port <n>] [--no-open]            # one page (https://e2ebot.ai/local) with every running run
```

- **Options go before the script.** In `run`, everything after `<script.mjs>` is passed to the script as `args`
  untouched: `run s.mjs --no-open` does NOT turn opening off.
- A `run` script default-exports `async ({ context, page, live, args }) => { ... }` and runs as ordinary Node code
  with the user's privileges.
- Needs Node >= 20. Chromium comes from Playwright and is downloaded on first use if missing (not when
  `E2EBOT_CHROME_EXE` points at a binary). On Linux, `npx playwright-core install-deps chromium` may be needed.

**Before starting it**
- Pass `--no-open` (or set `E2EBOT_OPEN=0`) unless the person asked for the dashboard to open: otherwise the CLI
  opens a browser tab on their machine. `CI` also turns it off, unless `E2EBOT_OPEN=1`.
- Ports: without `--port`, a run takes any free port, so several runs never clash.
  The port is in the line `[e2ebot] live view on ws://127.0.0.1:<port>/live (run-…)`.
- Set `E2EBOT_LABEL` (e.g. the task name) in each session so the person can tell the runs apart. The default label is
  the folder name plus the git branch. Every run registers in `~/.e2ebot/runs/` (`E2EBOT_STATE_DIR` moves it).
- The person watches all runs at `npx e2ebot watch` (opens `https://e2ebot.ai/local`, or the first origin of
  `E2EBOT_ORIGINS`) in Chrome **on the same machine** (the page connects to its own `127.0.0.1`). They must allow its
  access to local apps the first time. One run alone: `https://e2ebot.ai/?port=<port>`. A short `run` may end before
  anyone connects. Every run starts the runs index on 3223 in the background when none listens (not under `CI`;
  `E2EBOT_INDEX_PORT` moves it, `0` turns it off); it stops by itself after 10 minutes idle. `watch` starts it too: pass
  `--no-open` unless asked. The single-run page shows a banner linking to `/local` while the index lists any run; the
  bare `https://e2ebot.ai/` never streams a run (it only says whether runs exist).
- Block pages that show secrets (login, MFA, payment): `--block https://login.example.com/,/login`. A rule is a URL
  prefix (an origin alone covers that whole origin), or `/path`: a case-insensitive path prefix on any host
  (`/login` also matches `/login-help`; use `/login/` for the subtree only). While a tab's request for a blocked URL is pending, or the tab is
  on a blocked URL, nothing new of it is streamed except, for the card header, the origin plus the rule that matched
  (`https://app.test/login…` for rule `/login`; origin only for a RegExp or function rule); a viewer joining then
  still gets its title and recent events from before, not its last frame; its frames resume only after a non-blocked page has painted. Route changes inside a single-page app (`pushState`) are caught only on a best-effort
  basis, so block the whole login host when you can.
- What reaches the stream: screencast frames (what the page shows, typed text included, whatever `--values` says), and
  the events and tab data that also go to the log file: URLs (credentials removed; query strings and fragments
  containing `=` or `%3D` and everything after the colon of `data:`, `javascript:`, `mailto:`… URLs removed unless `--full-urls`; a bare `#token`
  stays), and console and error text **as is**
  (first 200 characters). Typed values of non-secret fields are dropped unless `--values` is on; `demo` turns
  `--values` on for its own pages.
  Check the environment too: an inherited `E2EBOT_VALUES=1`, `E2EBOT_FULL_URLS=1` or `E2EBOT_BLOCK` applies, and so do the legacy `E2E_BOT_*` names.
  Do not turn on `--values` or `--full-urls` unless asked.
- `--interactive` (or `E2EBOT_INTERACTIVE=1`) lets the person drive a tab from the dashboard (human checks, forms).
  Use it only when the person asked to take over. `demo` turns it on by default (and ends with a 5 minute human check):
  pass `--no-interactive` (or set `E2EBOT_INTERACTIVE=0`) for an unattended demo. `open` and `run` stay opt-in. The line `[e2ebot] interactive: control link (single use) <url>`
  holds a token: give that URL to the person only, never log it elsewhere. Wait for the effect of their action in
  the script (`page.waitForURL`, `locator.waitFor`); the JSONL log shows `node:input` events (`take`, `release`,
  `click`, `text`, `key`, `reload`; kind only).
- `--profile <dir>` (or `E2EBOT_PROFILE`) keeps cookies and logins in that folder between runs (first page reused).
  Use a dedicated folder, never the person's everyday Chrome profile; do not pass one unless asked.

**While it runs**
- `open` never exits by itself: start it in the background and stop it with SIGINT or SIGTERM when done.
  Its line `[e2ebot] streaming; Ctrl-C to stop` does not mean every URL loaded: a failed URL is printed before it.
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

**Exit codes**: `0` done; `1` the script or the runner failed (stack on stderr); `2` bad usage (message on stderr;
no command at all prints the help on stdout); `129`/`130`/`143` stopped by SIGHUP/SIGINT/SIGTERM.

**Do not**
- run a `run` script you did not write or review;
- widen `E2EBOT_ORIGINS` without being asked. The server listens on `127.0.0.1` only and checks `Origin`/`Host`,
  but any local process can still connect: do not stream sensitive pages on a shared machine;
- stream pages with real credentials or personal data unless the person asked to watch them.

## 2. Working on this repository

| Path | What |
|---|---|
| `bin/e2ebot.mjs` | CLI (argument parsing, `demo`/`open`/`run`/`runs`, shutdown) |
| `src/` | library: `index.mjs` (`liveView`, `launchChromium`, `launchPersistentChromium`, `mergeOptions`), `attach.mjs` (CDP screencast, blocking, URL/title cleaning), `live-server.mjs` (WebSocket server, JSONL log), `legacy-env.mjs` (old `E2E_BOT_*` names), `tap.js` (in-page event tap), `runs.mjs` (run registry in `~/.e2ebot/runs/`, index server for `/local` and the banner of `/`), `dashboard.mjs`, `test.mjs` (Playwright Test fixtures), `index.d.ts`, `test.d.ts` |
| `packages/test/` | `@e2ebot/test`: re-exports `e2ebot/test`; same version as `e2ebot`, which it pins (bump both together, publish `e2ebot` first) |
| `src/ui/` | static dashboard (served by the package, deployed to https://e2ebot.ai): `index.html` (`/`, one run), `local.html` (`/local`, every run of this computer) (English by default, Portuguese when the browser's first preferred language is `pt*`) |
| `site/` | Cloudflare Pages only: `_headers` (CSP), `404.html` |
| `demo/demo.mjs` | local test pages and the scenario of `npx e2ebot demo` |
| `test/run.mjs` | test suite |

Commands:

```bash
npm test                 # whole suite, headless; run it after every change
npm run check            # eslint, tsc (.d.ts), jscpd, knip, shellcheck, shfmt; the pre-commit hook runs it
npm run demo -- --no-open
npm run site [-- <port>]  # serves src/ui/ on http://127.0.0.1:8080 like Pages (/local); runs need E2EBOT_ORIGINS=http://127.0.0.1:8080
npm run e2e             # headless end-to-end run of the CLI and the dashboard (test/e2e.mjs)
npm pack --dry-run       # what would be published (files: bin, src, demo, site, README.md, AGENTS.md, LICENSE)
```

The dev tools (`npm run check`) need Node ^20.19 || ^22.13 || >=24 (ESLint and knip floor). The package itself still runs on Node >= 20.

Run `git config core.hooksPath .githooks` once per clone to enable the pre-commit hook. shellcheck and shfmt run
natively when installed, else from pinned Docker images.

Rules:
- Tests run headless (`launchChromium()`) and never open the person's browser: `open: false` in the library,
  `--no-open` or `E2EBOT_OPEN=0` for the CLI.
- This package is independent of any user project: no project-specific hosts, users or credentials in code, tests,
  docs or commit messages.
- Keep `README.md`, `bin/e2ebot.mjs` (`--help`), `src/index.d.ts`, `src/test.mjs`, `src/test.d.ts` and this file in
  step when options change.
- Security-sensitive code (`attach.mjs` blocking and URL cleaning, `live-server.mjs` origin checks, `tap.js` masking)
  must fail closed: when something cannot be read or checked, hide the tab, drop the event or mask the value.
  Add a test for each case.
- `npm test` is not enough to call a change done. Before saying it works, and before any merge or publish, run
  `npm run e2e` (`node test/e2e.mjs [<repo dir>]`): the real CLI from the working tree (`demo`, `open`, `run`) with the
  dashboard from `src/ui/` served locally and opened in a headless browser on the live server's port. It checks that
  windows, tabs, frames and events show up, blocked tabs show only the origin and the rule, the exit leaves nothing
  running, and the dashboard and pages log no console errors. A skipped (n/a) section fails; pass `--allow-na` (or `E2E_ALLOW_NA=1`) for checkouts older than 0.7.0. Run the same on `master` (`node test/e2e.mjs <master
  checkout>`) and compare, so a regression shows up as a difference. Headless only: never open the person's browser
  (`--no-open`/`E2EBOT_OPEN=0`); any Chrome for Testing it starts needs `--headless=new --use-mock-keychain` (on macOS
  Chrome waits for the Keychain before any network request, so headless it would load no page).
- Site deploys (`scripts/deploy-site.sh`, needs `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID`) and npm publishes
  are done only when the person asks; a publish needs the person's npm two-factor approval.
