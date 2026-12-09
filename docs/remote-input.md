# Remote input: driving a streamed tab from the dashboard (design, prototype)

## Problem

e2e.bot streams headless Chromium tabs to https://e2e.bot, read-only. Many real sites stop a bot with a human check
(checkbox CAPTCHA, slider, "press and hold"), a consent wall, an MFA prompt or a form only a person can fill. Today the
person watching cannot act: they see the tab but the WebSocket is send-only (`maxPayload: 1024`, messages ignored).

Goal: the person takes control of one card on the dashboard and clicks, scrolls and types into that headless tab, with
events the page sees as trusted (`isTrusted === true`), then hands it back to the script.

Non-goals (prototype): hiding headless Chromium from bot detection (fingerprint, `navigator.webdriver`, headless UA),
multi-user arbitration, touch/drag-and-drop files, clipboard *from* the page, IME composition beyond committed text.

## Overview

```
 dashboard (https://e2e.bot, user's Chrome)          runner (node, 127.0.0.1:<port>)                 headless Chromium
 ┌───────────────────────────────┐   WS /live    ┌──────────────────────────────────┐   CDP (per page)  ┌─────────────┐
 │ card canvas  ── pointer/wheel ─┼── text JSON ─▶│ live-server: auth (token), shape │                    │             │
 │ hidden <textarea> ─ keys/text ─┼──────────────▶│   validation, coalescing, route  │── Input.dispatch* ▶│  page       │
 │                                │◀─ frames/evts─│   to tabId                        │◀─ screencast ─────│             │
 └───────────────────────────────┘               │ attach.mjs: tabId → rec, block    │                    └─────────────┘
                                                  │   check, coords → CSS px, CDP send│
                                                  └──────────────────────────────────┘
```

Same socket in both directions. Frames and events keep flowing as today; input goes the other way as JSON text.

## Opt-in and authentication

Input is a new capability: anyone who can send it can drive the browser with the script's cookies. It is **off by
default** and gated twice.

1. **Opt-in**: `--interactive` (CLI), `E2E_BOT_INTERACTIVE=1`, `interactive: true` (library, `liveView`/`createLive`).
   Without it the server ignores every message as today (and keeps `maxPayload` small).
2. **Per-run secret**: with `interactive`, `createLive` makes a 128-bit random token (`crypto.randomBytes(16)`,
   base64url). The dashboard URL printed/opened by the runner carries it in the **fragment**:
   `https://e2e.bot/?port=8787#control=<token>`. A fragment is never sent in HTTP requests nor in `Referer`
   (`Referrer-Policy: no-referrer` too). The dashboard reads it, removes it from the address bar
   (`history.replaceState`) and keeps it in `sessionStorage` per port (so a reload keeps control), then sends
   `{"type":"hello","control":"<token>"}` as the first message.
   The server compares with `crypto.timingSafeEqual`; on success it marks that socket `control = true` and replies
   `{"type":"control","on":true}`. A wrong token closes the socket (1008) so it cannot be brute forced on one socket;
   the existing Origin/Host checks still apply before any of this.
   A viewer without the token still watches, read-only (dashboards opened by hand keep working).

Why both: the Origin check stops other websites, but any local process can forge `Origin`. The token limits control to
whoever got the URL from the runner's stdout or the browser tab the runner opened.

## Protocol (dashboard → runner)

One JSON object per text message, `maxPayload` 16 KiB when interactive. Anything that is not exactly one of these
shapes is dropped (fail closed: unknown `type`, wrong field types, NaN, out-of-range numbers, unknown `tabId`).

| message | fields |
|---|---|
| `hello` | `control`: string token |
| `mouse` | `tabId`, `action`: `move`\|`down`\|`up`, `x`,`y`: numbers in [0,1] (fraction of the frame), `button`: `left`\|`middle`\|`right`\|`none`, `clicks`: 1..3, `mods`: int bitmask (Alt 1, Ctrl 2, Meta 4, Shift 8, as CDP) |
| `wheel` | `tabId`, `x`,`y` in [0,1], `dx`,`dy`: numbers clamped to ±2000 CSS px, `mods` |
| `key` | `tabId`, `action`: `down`\|`up`, `key` (KeyboardEvent.key, ≤ 32 chars), `code` (≤ 32), `mods` |
| `text` | `tabId`, `text`: string ≤ 4096 chars (committed text: typing, dead keys/IME result, paste) |
| `release` | `tabId` (person hands the tab back; logged) |

Coordinates are fractions of the **frame**, not pixels: the dashboard knows only the scaled JPEG; the runner knows the
CSS viewport. No pixel geometry of the person's screen leaves the dashboard.

## Runner side

`live-server.mjs`
- `createLive({ interactive })`: token, `live.controlUrl` (dashboard URL + `#control=`), `hello` handling, schema
  validation, `live.onInput(tabId, fn)` / `offInput(tabId)` registry. Input for a tab that is closed, gone or
  **blocked** is dropped there already (defence in depth; attach re-checks).
- Coalescing: per socket per tab, only the newest pending `mouse move` is kept while one dispatch is in flight; `down`,
  `up`, `key`, `text`, `wheel` are queued in order (bounded queue, 256; overflow drops the socket's queue and logs).
- JSONL log / event list: `node:input` events with **kind only** (`click`, `key`, `text`, `wheel`, `release`), never
  coordinates, keys or text. `node:control` when a socket gains control.

`attach.mjs`
- Registers `live.onInput(rec.tabId, ev => inputFor(rec, ev))` in `attach()`, removes it in `dispose()`.
- Drops input when `detached`, `rec.closed`, `rec.blocked`, `framesBlocked(rec)`, or no CDP session (non-Chromium).
  A click computed on a frame of a page that has since navigated to a blocked URL therefore never lands.
- Geometry: each screencast frame's `metadata.deviceWidth/deviceHeight` (CSS px of the viewport) is stored on `rec`
  as `rec.view = {w, h}`; fallback screenshots store `cssVisualViewport.clientWidth/clientHeight`. `x*w`, `y*h` → CSS
  px. Without a known view (no frame yet) input is dropped.
- Dispatch through the page's existing CDP session (`rec.cdp`): `Input.dispatchMouseEvent` (`mouseMoved`,
  `mousePressed`, `mouseReleased`, `mouseWheel`, with `buttons` state tracked per tab), `Input.dispatchKeyEvent`
  (`rawKeyDown`/`keyUp`, `windowsVirtualKeyCode` from a small key table for non-printables: Enter, Tab, Backspace,
  Delete, Escape, arrows, Home/End, PageUp/Down; `commands` for macOS editing shortcuts like Meta+A), and
  `Input.insertText` for committed text. CDP input goes through the browser's input pipeline: events are trusted,
  focus/selection/default actions behave as for a real user, and it reaches cross-origin iframes (CAPTCHA widgets)
  because hit testing happens in the renderer.
- Before dispatch on a page that is not the front one, `Page.bringToFront` is **not** called (would disturb the
  script); focus emulation (`emulateFocus`, already on) keeps the page receiving input.

## Dashboard side (`site/`)

- After `{"type":"control","on":true}` each open (not blocked/closed) card shows a "Take control" button.
- Taking control: card gets a highlighted border, the grid shows it large (others shrink), a hidden `<textarea>` in
  the card is focused. Pointer events on the canvas: the canvas uses `object-fit: contain; object-position: top
  center`, so the drawn image rectangle is computed from `canvas.width/height` vs. its client box and points outside
  it are ignored. `pointermove` is throttled to one per animation frame. `contextmenu` is prevented. `wheel` sends
  `deltaX/deltaY` normalised to pixels.
- Keyboard: `keydown` with a non-printable `key` or with Ctrl/Meta → `key down` (+`up` on `keyup`), default
  prevented. Printable text comes from the textarea's `input` events (`insertText`, dead keys, IME
  `compositionend`), sent as `text`, textarea cleared. `paste` → `text` with the clipboard text.
- Release: "Release" button, or the card losing control when blocked/closed/socket closed. Esc is sent to the page,
  not used to release.
- A blocked card never shows the control button and never sends input.

## Script coordination

The script decides when a human is needed, e.g.:

```js
await page.goto('https://site.test/signup');
// Person solves the check from the dashboard; the script waits for its effect.
await page.waitForURL('**/welcome', { timeout: 0 });
```

Next step (not in the prototype): `live.ask(page, 'Solve the CAPTCHA')` that shows a banner on the card and resolves
on `release`.

## Security summary (fail closed)

- Off unless opted in; read-only viewers without the token.
- Token only in the URL fragment and stdout; never logged to JSONL; constant-time compare; wrong token → socket closed.
- Every message schema-checked; unknown → dropped. Sizes bounded (payload, text, queue).
- No input to blocked tabs (server and attach both check), to tabs whose blocked state cannot be read, or to tabs
  without known geometry.
- No typed content, keys or coordinates in logs or events.
- Input only through CDP `Input.*` to the page target: no `Runtime.evaluate`, no navigation, no arbitrary CDP from
  the dashboard.

## Known risks / open questions

1. Anyone with the token (it is in the terminal and the dashboard's tab) has the browser session: same trust level as
   the person running the script. Acceptable?
2. Bot checks may still fail because the browser is headless (fingerprint), whatever the input quality. Out of scope
   here; a headed Chromium or the person's own Chrome over CDP is a separate track.
3. Latency: frames are throttled to 10 fps and JPEG q55/900 px. Enough for clicks/typing; slider CAPTCHAs may need a
   higher rate while a card is controlled.
4. Race between a frame the person sees and the page's current layout: a click may land on something that moved. Same
   as any remote desktop; mitigated only by frame latency.
