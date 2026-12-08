# e2e.bot

Watch headless Playwright/Chromium tabs live in your browser.

Your tests keep running headless. e2e.bot streams each tab (screencast frames, plus a short event log of clicks,
inputs, navigations, console messages and requests) to a WebSocket on `127.0.0.1`. The dashboard at
**https://e2e.bot** shows every tab as a card. Nothing leaves your machine: the dashboard is a static page, and your
browser connects straight to the local runner.

```bash
npx e2e.bot demo
```

The first time, Chrome asks whether **e2e.bot** may reach apps on this device (Local Network Access). Allow it.

## Install

```bash
npm i -D e2e.bot
```

Requires Node >= 20. Chromium comes from Playwright (`playwright-core`). The CLI downloads it on first use if it is
missing. On Linux you may also need `npx playwright-core install-deps chromium`.

## CLI

```text
npx e2e.bot demo [options]                 Built-in demo: local test pages driven for ~60 s.
npx e2e.bot open [options] <url...>        Open the URLs and stream them until Ctrl-C.
npx e2e.bot run [options] <script.mjs> [script args...]
```

A `run` script default-exports an async function:

```js
// smoke.mjs
export default async ({ context, page, live, args }) => {
  await page.goto('https://example.com');
  await page.getByRole('link').first().click();
};
```

Options:

| Option | Env | Meaning |
|---|---|---|
| `--block <rules>` | `E2E_BOT_BLOCK` | Comma-separated URL prefixes never streamed (e.g. your login page). `/path` matches that path on any host. |
| `--no-open` | `E2E_BOT_OPEN=0` | Do not open the dashboard. Also off when `CI` is set. |
| `--port <n>` | `E2E_BOT_PORT` | Live server port (default 8787; 0 = any free port). The dashboard URL then carries `?port=<n>`. |
| `--values` | `E2E_BOT_VALUES=1` | Show typed field values in the event log (secret-looking fields stay masked). |
| `--full-urls` | `E2E_BOT_FULL_URLS=1` | Keep query strings and token-like fragments in URLs. |
| | `E2E_BOT_ORIGINS` | Dashboard origins allowed to connect (default `https://e2e.bot`). |
| | `E2E_BOT_LOG` | Append every message sent to viewers to this JSONL file. |
| | `E2E_BOT_CHROME_EXE` | Chromium binary to use instead of Playwright's. |

## Playwright Test

```js
// my.spec.mjs
import { test, expect } from 'e2e.bot/test';

test('home', async ({ page }) => {
  await page.goto('https://example.com');
  await expect(page).toHaveTitle(/Example/);
});
```

Or merge it into your own fixtures: `import { fixtures } from 'e2e.bot/test'; const test = base.extend(fixtures);`.

Options go in `playwright.config`:

```js
use: { e2eBot: { block: ['https://login.example.com/'], values: false } }
```

- Off when `CI` is set, unless `E2E_BOT=1`. `E2E_BOT=0` turns it off everywhere.
- One dashboard watches one worker: only the first parallel worker streams. Run with `--workers=1` to watch every test.

## Library

```js
import { launchChromium, liveView } from 'e2e.bot';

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
  commits. Client-side route changes (`pushState`) into a blocked path are caught on a best-effort basis only:
  block the login host when you can.
- **Event log**: password fields and fields that look like secrets (`autocomplete` hints, names such as `token`,
  `otp`, `card`) are masked inside the page and never leave it. Other field values are dropped in Node unless
  `--values` is on. Query strings become `?…` and `#…=…` fragments become `#…` unless `--full-urls` is on.
- The dashboard has a strict CSP (`connect-src ws://127.0.0.1:*`, no inline scripts or styles), and only renders
  socket data as text and images.
- Init scripts added to a context stay after `detach()`; they become no-ops.

## Self-hosting the dashboard

`site/` is the whole dashboard (static files). Serve it from your own origin and allow that origin:
`E2E_BOT_ORIGINS=https://dash.example.com`. `scripts/deploy-site.sh` deploys it to Cloudflare Pages.

## License

MIT
