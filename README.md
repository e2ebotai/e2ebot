# e2ebot

Watch headless Playwright/Chromium tabs live in your browser.

Your tests keep running headless. e2ebot streams each tab (screencast frames, plus a short event log of clicks,
inputs, navigations, console messages and requests) to one small **hub** on `127.0.0.1`. The first run starts the hub, and
every later run on the same computer connects to it. The e2ebot UI shows every run and its tabs. Nothing leaves your
machine: the hub listens on `127.0.0.1` only.

```bash
npx e2ebot demo
```

A run prints `run-… streaming to the e2ebot UI on 127.0.0.1:<port>` when it connects to the hub. It never opens a
window. The hub ends by itself after 10 minutes with no runs and no viewers.

Since 0.8.0 runs connect to the hub: `--port`, `E2EBOT_PORT`, `E2EBOT_ORIGINS` and `E2EBOT_INDEX_PORT` are gone
(`--port` and `E2EBOT_PORT` now exit with code 2 on `demo`, `open` and `run`). `E2EBOT_INDEX_PORT` and `E2EBOT_ORIGINS` still
apply to the 0.7 runs index only: `watch`, a direct `__runs-serve` and `E2EBOT_LEGACY_LIVE=1`. Hub-mode `open`, `run`,
`demo`, `liveView()` and the Playwright fixture ignore `E2EBOT_INDEX_PORT`, even when it holds a bad value.

## Install

```bash
npm i -D e2ebot
```

Requires Node >= 20. Chromium comes from Playwright (`playwright-core`). The CLI downloads it on first use if it is
missing. On Linux you may also need `npx playwright-core install-deps chromium`.

Video frames need Chromium (CDP screencast). Firefox and WebKit contexts stream events only.

## CLI

```text
npx e2ebot [--no-open] [--port <n>]       Open the e2ebot UI window, or bring the open one to the front.
npx e2ebot demo [options]                 Built-in demo: local test pages driven for ~60 s.
npx e2ebot open [options] <url...>        Open the URLs and stream them until Ctrl-C.
npx e2ebot run [options] <script.mjs> [script args...]
npx e2ebot watch [--port <n>] [--no-open] Runs index page of 0.7 (https://e2ebot.ai/local).
```

`npx e2ebot` with no command starts the hub when none runs, then opens the UI window (a Chromium app window with no tabs
and no address bar, from Playwright's Chromium, installed once when missing; Chrome, then Edge, when that fails) or brings
the open one to the front, and returns at once. Only this command raises the window; a run never does. With `--no-open`
(`E2EBOT_OPEN=0`, or `CI`) it prints a single-use link (60 s) instead. If the window cannot open, it prints that link too.
`--port` applies only to a hub it starts.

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
| `--no-open` | `E2EBOT_OPEN=0` | Accepted and ignored: a run never opens a window. |
| `--no-ui` | `E2EBOT_UI=0` | Do not stream to the e2ebot UI: the run keeps only its JSONL log. `E2EBOT_UI=1` streams even under `CI`. Under `CI` the default is off, unless `E2EBOT_OPEN=1` (a run that is enabled by other means). |
| `--values` | `E2EBOT_VALUES=1` | Show typed field values in the event log (secret-looking fields stay masked). |
| `--full-urls` | `E2EBOT_FULL_URLS=1` | Keep query strings and token-like fragments in URLs. |
| `--interactive` | `E2EBOT_INTERACTIVE=1` | Let the person take control of a tab from the e2ebot UI (see below). On by default for `demo`; `--no-interactive` or `E2EBOT_INTERACTIVE=0` (also `false`, `no`, `off`) turns it off. `open` and `run` stay opt-in. |
| `--profile <dir>` | `E2EBOT_PROFILE` | Headless persistent Chromium profile in this folder (created if missing): cookies and logins stay on disk between runs, and its first blank tab is the first page. It keeps logins on disk: use a dedicated folder, never your everyday Chrome profile. A profile another browser holds is refused (exit 1). CLI and `launchPersistentChromium(dir)` only, not the Playwright Test fixtures. |
| | `E2EBOT_LOG` | Append the run's text messages to this JSONL file (see below). |
| | `E2EBOT_LABEL` | Name of this run in the e2ebot UI (default: folder name plus git branch, e.g. `shop · feature-x`). |
| | `E2EBOT_STATE_DIR` | Folder of the hub (its `ui.json`, lock and stop list; default `~/.e2ebot`). |
| | `E2EBOT_HUB_PORT` | Port of a hub this run starts (default 3223; `0` = any free port). Used by tests. |
| | `E2EBOT_CHROME_EXE` | Chromium binary to use instead of Playwright's. |

Command-line options win over `E2EBOT_*` variables; block rules from both are combined.

`E2EBOT_LOG` writes one JSON object per line: `{"type":"tab","tab":{…}}`, `{"type":"event","tabId","ev"}`,
`{"type":"blocked","tabId","url"}` and `{"type":"closed","tabId"}`, exactly as sent to the hub (no frames, no snapshots).
The file is made private (mode 0600); if it cannot be (a file owned by another user, a symlink, not a regular
file), nothing is written and a warning is printed. On Windows the mode bits do not set an ACL: the file gets its
folder's permissions, so point it at a private folder. Lines are dropped, with a warning, if the disk falls far behind.

### Watching many runs at once

Several sessions, or several Playwright workers, each run on their own and all connect to the same hub of the state
folder (`E2EBOT_STATE_DIR`, default `~/.e2ebot`). The first run that finds no hub starts one in the background; two
runs that start together end up with one hub. The hub outlives the run and exits by itself after 10 minutes with no
runs and no viewers. If it is killed, the runs reconnect and start a new one. A hub that you stop on purpose stays
stopped: the runs that were connected to it keep only their JSONL log.

A run captures frames only while a viewer watches it: with no viewer the screencast pauses (events, tab changes and
the `E2EBOT_LOG` file keep flowing), so a run that nobody watches costs almost no CPU.

`npx e2ebot watch` still starts the runs index of 0.7 and opens https://e2ebot.ai/local. It lists only runs of 0.7.

### Taking control of a tab (`--interactive`)

Some pages need a person: a "prove you are human" check, a consent wall, a form only you can fill. With
`--interactive` the run accepts a **take** from any authenticated e2ebot UI. `npx e2ebot demo` does this by default
(`--no-interactive` turns it off). The UI takes a tab (a lease), and its clicks, scrolls and typing go to that headless
tab as trusted input (`isTrusted`, through a dedicated CDP session, cross-origin iframes included). There is no
control link. Your script waits for the result as usual, e.g. `await page.waitForURL('**/welcome', { timeout: 0 })`.
`npx e2ebot demo` ends with such a check. With no e2ebot UI (`--no-ui`, or `CI` without the opt-ins `E2EBOT_UI=1` or `E2EBOT_OPEN=1`) the demo skips that wait.

- One viewer holds a tab at a time. A second take gets `busy` until the first lease ends. Every lease ends with a
  cleanup of held keys and buttons, so a released tab never keeps a button down.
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
- Off when `CI` is set, unless `E2EBOT=1` or `E2EBOT_UI=1`. `E2EBOT_OPEN=1` does not turn the fixture on: it only lets a run that is on stream under `CI`. `E2EBOT=1` alone under `CI` keeps only the JSONL log; add `E2EBOT_OPEN=1` or use `E2EBOT_UI=1` to stream. `enabled: false` in the fixture options wins over `E2EBOT=1`. `E2EBOT=0` turns it off everywhere. `ui: false` (or `register: false`) keeps only the JSONL log.
- Every parallel worker is one run of the hub, labelled `<label> · w<N>`. There is no port option: `port` disables the fixture for the worker with a warning.
- With `E2EBOT_LOG` / `logFile`, worker 0 keeps the file name; worker N writes `<name>.w<N><ext>` (`run.jsonl` becomes `run.w2.jsonl`).
- `use: { e2ebot: { label: 'checkout' } }` (or `E2EBOT_LABEL`) names the runs.

## Library

```js
import { launchChromium, liveView } from 'e2ebot';

const browser = await launchChromium();
const context = await browser.newContext();
const view = await liveView(context, { block: ['/login'] });
const page = await context.newPage();
await page.goto('https://example.com');
// ...
await view.close();
await browser.close();
```

`liveView(context, opts)` starts the hub client and attaches the context. `view.attach(otherContext)` streams another
context to the same run. `ui: false` (or `register: false`, which wins) keeps only the JSONL log. `port` throws a `TypeError`.
Lower-level pieces (`createLive`, `attachLive`) are exported too; see `src/index.d.ts`. `showDashboard` and the options
`origins`, `dashboardUrl`, `indexPort`, `waitMs` are deprecated and do nothing.

## Security and privacy

- **The hub listens on `127.0.0.1` only.** Runs and the UI prove that they hold the key of the hub's private
  `ui.json` (mode 0600) before anything is sent, and a UI also needs a one-time ticket and an allowed `Origin`. A
  local process that can read your files can still read that key. Do not run it on a shared machine with data you would
  not show other local users.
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
- **Run label**: the label defaults to the working folder's name and git branch, and is sent to the hub and every
  viewer. Set `E2EBOT_LABEL` for a name that reveals neither.
- **Remote input is off** unless `--interactive`: the run then ignores every `take`. With it, only an authenticated UI
  can take a tab, and only a tab that is not blocked (see above).
- **Console and error text is forwarded as is** (first 200 characters). If your app logs secrets, block that page or
  do not stream it.
- The UI page has a strict CSP and only renders socket data as text and images.
- After `detach()`, the binding and init script stay installed on the context (Playwright cannot remove them); the
  events they still send are ignored. Attaching the context again reuses them.

## AI agents

`AGENTS.md` (also in the npm package, at `node_modules/e2ebot/AGENTS.md`) tells coding agents how to drive the CLI:
`--no-open`, running many runs side by side (`E2EBOT_LABEL`, the shared hub), `--no-ui`, blocking secret pages, reading the run from an `E2EBOT_LOG` JSONL file, and exit codes.

## License

MIT, see `LICENSE`.
