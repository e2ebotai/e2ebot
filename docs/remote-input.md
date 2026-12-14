# Remote input: driving a streamed tab from the dashboard (design, prototype)

## Problem

e2ebot streams headless Chromium tabs to https://e2ebot.ai, read-only. Many real sites stop a bot with a human check
(checkbox CAPTCHA, slider, "press and hold"), a consent wall, an MFA prompt or a form only a person can fill. The
person watching could not act: the WebSocket was send-only (`maxPayload: 1024`, messages ignored).

Goal: the person takes control of one card on the dashboard and clicks, scrolls and types into that headless tab, with
events the page sees as trusted (`isTrusted === true`), then hands it back to the script.

Non-goals (prototype): hiding headless Chromium from bot detection (fingerprint, `navigator.webdriver`, headless UA),
several people controlling at once, touch, HTML5 drag-and-drop, file pickers, clipboard *from* the page.

## Overview

```
 dashboard (e2ebot.ai, person's Chrome)          runner (node, 127.0.0.1:<port>)                 headless Chromium
 ┌───────────────────────────────┐   WS /live   ┌──────────────────────────────────┐  Playwright      ┌─────────────┐
 │ card canvas ── pointer/wheel ─┼─ JSON text ─▶│ live-server: token, owner lease, │  page.mouse /    │             │
 │ hidden <textarea> ─ keys/text ┼─────────────▶│   shape check, per-tab queue     │─ page.keyboard ─▶│  page       │
 │                               │◀─ frames ────│ attach.mjs: block check, frame   │◀─ screencast ────│             │
 └───────────────────────────────┘  (+seq)      │   geometry → CSS px              │                  └─────────────┘
                                                └──────────────────────────────────┘
```

One socket, both directions. Frames and events flow as before; input goes the other way as JSON text.

## Opt-in and authentication

Input lets anyone who can send it drive the browser with the script's cookies. It is **off by default** and gated
twice.

1. **Opt-in**: `--interactive` (CLI; `npx e2ebot demo` turns it on by default, `--no-interactive` or `E2EBOT_INTERACTIVE=0|false|no|off` turns it off), `E2EBOT_INTERACTIVE=1`, `interactive: true` (`liveView`, `createLive`,
   Playwright Test `use.e2ebot`). Without it the server ignores every message (as before) and `maxPayload` stays 1 KiB.
2. **Single-use claim, then a session token.** With `interactive`, `createLive` makes a random claim (128 bits,
   base64url). `live.controlUrl` is the dashboard URL plus `#control=<runId>.<claim>`; the runner prints it and opens
   it (instead of the plain dashboard). A fragment never goes out in HTTP requests or `Referer`.
   - The dashboard reads it, removes it from the address bar (`history.replaceState`) and keeps it in
     `sessionStorage` per port. Only a top-level page (`window.top === window`, against clickjacking) that received
     a `snapshot` of the **same run id** sends `{"type":"hello","control":"<claim>"}`; values of another run are deleted.
   - The server compares SHA-256 digests in constant time (`timingSafeEqual`; tokens of any length are fine). The
     claim works **once**: it is traded for a session token, sent back in
     `{"type":"control","on":true,"session":"…"}`. The dashboard keeps it (sessionStorage) and uses it on reconnects
     and reloads. `controlUrl` then ends in `.used`.
   - Wrong token: `{"type":"control","on":false}`, the socket stays a read-only viewer; a second hello on the same
     socket closes it (1008), so guessing costs a new connection each time. Before a valid hello, messages are
     limited to 1 KiB.
   - The runner prints to stderr when the claim is used, and when the used claim is presented again (the person's
     dashboard arriving after someone else took it); that dashboard shows "control link already used: view only".
   - Origin/Host checks still apply before any of this. Viewers without a token watch read-only as before.

Why both: the Origin check stops other websites, but any local process can forge `Origin`. The token limits control to
whoever got the link from the runner's stdout or the tab it opened.

## Protocol (dashboard → runner)

One JSON object per text message, `maxPayload` 16 KiB once interactive. Anything that is not exactly one of these
shapes is dropped (`parseInput`: unknown `type`, wrong field types, NaN, out-of-range numbers).

| message | fields |
|---|---|
| `hello` | `control`: claim or session token |
| `take` | `tabId`, optional `w`,`h` (integers, both or neither, clamped to 320..2560 × 240..1600): the device-pixel size of the dashboard's picture area |
| `release` | `tabId` |
| `view` | `tabId`, `w`, `h` (as in `take`): the controlled card was resized (owner only) |
| `reload` | `tabId` (owner only; `page.reload({ waitUntil: 'commit' })`) |
| `mouse` | `tabId`, `action`: `move`\|`down`\|`up`, `x`,`y` in [0,1] (fraction of the frame), `seq`, `button`: `left`\|`middle`\|`right`\|`none`, `clicks`: 1..3 |
| `wheel` | `tabId`, `x`,`y`, `seq`, `dx`,`dy` (clamped to ±2000 CSS px) |
| `key` | `tabId`, `action`: `down`\|`up`, `key` (KeyboardEvent.key, ≤ 32 chars) |
| `text` | `tabId`, `text` ≤ 4096 chars (dead keys/IME result, AltGr characters, paste) |

Runner → dashboard: `{"type":"control","on",session?}`, `{"type":"owner","tabId","mine"}`. In interactive mode binary
frames are type 2: `[2][u16 len][tabId][u32 seq][jpeg]` (type 1, without `seq`, otherwise).

**Coordinates are fractions of a given frame.** Every pointer message names the `seq` of the frame the person was
looking at. The runner keeps the geometry of the last 64 frames per tab (`{epoch, w, h}` in CSS px, from the
screencast's `metadata.deviceWidth/deviceHeight`) and maps
`x*w`, `y*h` with that frame's geometry. Input for an unknown `seq`, or a frame of an earlier document epoch (the page
navigated, or was blocked meanwhile), is dropped: a click aimed at an old page never lands on the new one. A frame with
pinch zoom, page scale ≠ 1 or an offset viewport has no geometry, so it cannot be clicked.

## Control of a tab (owner lease)

- `take` makes the socket the tab's owner (another owner loses it and gets `owner mine:false`); input from a
  non-owner is dropped. One tab per dashboard: taking a second card releases the first.
- Control ends on `release`, when the owner socket closes, when the tab is blocked or closes, and when the attachment
  goes away. Each end releases held mouse buttons and keys in the page (no stuck Shift or pressed button).
- A blocked tab (`--block`) can never be taken: the runner answers `{"type":"owner","tabId","mine":false}`.
- While an owner has sent a size, the tab's screencast runs as JPEG q90 at up to `w`×`h` (restarted; the viewport and
  device scale factor are untouched). It returns to the default (q80, 1600×1200) on release, owner gone, block, close,
  detach or queue overflow, and is never restarted while blocked.

## Runner side

`live-server.mjs`
- `createLive({ interactive })`: claim and sessions, `hello`, `take`/`release`, owner per tab, `parseInput`,
  `live.onInput(tabId, fn)` (returns an off function), `live.controlUrl`, `live.interactive`.
- Per-tab queue: in order, except that a pending mouse `move` is replaced by a newer one; 256 items at most (overflow
  empties it and releases held input); each dispatch has a 2 s timeout so a hung page does not block the queue.
  `stats.inputsDropped` counts dropped input.
- Tab messages carry `win` (one id per attached context, `win1`, `win2`…) and `opener` (tab id of the opener, when known); ids only, never URLs.
- Events (dashboard and JSONL log): `node:input` with `kind` only (`take`, `release`, `reload`, `click`, `text`, `key` for
  named keys), never keys, text or coordinates. Tokens are never logged.

`attach.mjs`
- `attach()` registers `live.onInput(tabId, ev => input(rec, ev))`; `detach` removes it.
- Fails closed: drops input when detached, closed, blocked, `framesBlocked(rec)` (which also hides the tab), while
  the current document has not been shown yet (keys and text included), or without a known geometry for that `seq`.
  These checks run again before every step that reaches the page (a press is a move, then a down: a block or a
  release landing in between stops it). Keys count as held from the moment they are sent, so a release always lets
  them go, also on `detach()`.
- Dispatch through Playwright: `page.mouse.move/down/up/wheel`, `page.keyboard.down/up`, `page.keyboard.insertText`.
  These go through Chromium's input pipeline (CDP `Input.*`): events are trusted, focus, selection and default
  actions work as for a person, and hit testing reaches cross-origin iframes (CAPTCHA widgets). A key outside
  Playwright's US layout (`ç`, `é` typed directly) falls back to `insertText`. A key or button `up` without its `down`
  is ignored. No `Runtime.evaluate`, no arbitrary CDP from the dashboard; the only navigation is `reload` (owner only).

## Dashboard side (`site/`)

- One row per window (`win` of the tab and snapshot messages; a tab without it is a window of its own); rows share the
  height equally. A row has a slim bar (window label, the one `h2` with `tabId · status · url` of the active tab, the
  reload button, Take control / Give back), all tabs of the window side by side as tiles of equal width (min 220 px,
  the row scrolls sideways beyond that; under 760 px rows stack and tiles wrap), and the active tab's event log
  (about 70 px). A tile has a title line (a badge with the first letter of the host and the title; blocked tabs show
  `host · blocked`; closed tabs fade and leave after the grace period) and that tab's live canvas: every open tab is
  drawn, not only the active one. The active tile has a 2 px blue outline (class `active`). Every tab keeps its own
  canvas, frame state, `seq` and log. Clicking a tile activates it. A new tab becomes active (Chrome focuses new tabs
  and popups); when the active tab closes, the active one becomes its opener if still open, else the tab to its right,
  else to its left.
- Control is per window: **Take control** sets `win.ctl`, applies the control layout and only then sends
  `take{tabId: active, w, h}` (`w`,`h`: the expanded tile's picture area in device pixels, clamped like the runner does);
  **Give back** clears it and sends `release`. While `win.ctl`, whenever the active tab changes (click, new tab, closed
  tab) the dashboard sends the key ups held on the old tab, `release` for it (the runner lets go of held buttons) and
  then `take` for the new one, so control follows a popup and comes back to the opener. A tab that cannot be taken
  (blocked) stays active without control and is taken again when it opens. `owner mine:false` for the active open tab
  clears `win.ctl` (taken elsewhere or refused); the `mine:false` answering the dashboard's own `release` is counted
  and ignored. Taking another window gives the first back. Input goes only to the owned, active, open tab; a stale
  `mine:true` is answered with `release`.
- Without a control link (no `--interactive`, or a refused claim) every row shows the Take control button disabled,
  with a tooltip and `aria-description`: "Start the run with --interactive to take control" (or the refused text).
- While controlled, the window's active tile is the only thing shown under the page header: it fills the whole area, with
  an amber border, and its log stays under it; the other rows and tiles are hidden, and Give back brings the same
  grid back. A resize of the picture area sends `view{tabId,w,h}` (debounced 300 ms). The reload button (shown only
  while controlled) sends `reload{tabId: active}`.
- Pointer: `pointerdown` captures the pointer; `mousedown` sends `down` with `e.detail` as click count (double/triple
  click); moves are throttled to one per animation frame. The canvas uses `object-fit: contain; object-position: top
  center`, so the image rectangle is computed from `canvas.width/height` and `getBoundingClientRect`; a press outside
  it is ignored (and so is its release); while a button is held, positions are clamped to the image (drags). `wheel`
  (non-passive) sends pixels; `contextmenu` is prevented.
- Keyboard: a hidden `<textarea>` in the card holds focus (refocused on every press on the canvas). `keydown` is
  sent as `key` (Enter, Tab, Backspace, arrows, shortcuts, letters: the page gets keydown/keypress/keyup), default
  prevented; keys are tracked by physical key (`code`), so `keyup` sends the value that went down (Shift+1 down as
  `!` comes up as `!`), and every key held goes up with Meta (macOS sends no keyup for those). Composition (dead keys, IME) and AltGr characters go as `text`; Ctrl/Cmd+V is not
  forwarded as keys, the `paste` event sends the clipboard text. Blur releases held keys.
- Release on block, close, run end or socket close.

## Script coordination

The script decides when a person is needed and waits for the effect:

```js
await page.goto('https://site.test/signup');
await page.waitForURL('**/welcome', { timeout: 0 }); // person solves the check from the dashboard
```

`npx e2ebot demo` (interactive by default) ends with a toy check (`/test/human`): the checkbox only accepts a trusted click after
real mouse movement; the bot fails it, then waits 5 minutes for a person.

## Security summary (fail closed)

- Off unless opted in; read-only viewers without a token.
- Claim only in the URL fragment and stdout, single use; session token only in the dashboard tab's sessionStorage;
  constant-time compare; one hello per socket.
- Every message shape-checked; sizes bounded (payload, text, queue, dispatch time).
- No input to blocked tabs, to tabs whose blocked state cannot be read, to frames of an earlier document, or without
  known geometry.
- No typed content, keys, coordinates or tokens in logs or events.

## Known limits / next steps

1. Whoever holds the link or session has the browser session: same trust level as the person running the script.
   Opening the link passes it in the command line of `open`/`xdg-open` (and the browser on Linux), where another
   local process could read it and race the browser; the stderr messages above make that visible, not impossible. A
   pairing code confirmed in the terminal, or a dashboard served from `127.0.0.1` by the runner, would close it.
2. Bot checks may still fail because the browser is headless (fingerprint), whatever the input quality. A headed or
   the person's own Chrome over CDP is a separate track.
3. Latency: frames come as the page changes, at most 10 per second (30 while a tab is controlled with a size), JPEG q80 up to 1600×1200 (q90 at the tile's size
   while controlled). Fine for clicks and typing and for a slider CAPTCHA.
4. JavaScript dialogs (`alert`, `confirm`) are not shown; the script handles them as before.
5. AltGr on Windows arrives as Ctrl+Alt; HTML5 drag-and-drop and file pickers do not work.
6. A `live.ask(page, 'Solve the check')` banner on the card, resolved on `release`, would let the script ask for help.

## Device scale factor 2

The CLI starts its own Chromium with `--force-device-scale-factor=2`, so it renders at 2x. Frames are up to 2x the CSS viewport. Tiles stay under the SCREENCAST cap (1600x1200). The controlled tab gets up to the viewer's device size, clamped at 2560x1600. The CSS viewport does not change. Frame geometry (`deviceWidth` and `deviceHeight`) stays in CSS pixels. The dashboard sends pointer positions as fractions of the frame, so click mapping is the same at any scale. Browsers that you launch yourself keep their own settings.
