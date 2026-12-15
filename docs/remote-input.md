# Remote input: driving a streamed tab from the e2ebot UI (design)

## Problem

e2ebot streams headless Chromium tabs, read-only by default. Many real sites stop a bot with a human check (checkbox
CAPTCHA, slider, "press and hold"), a consent wall, an MFA prompt or a form only a person can fill. The person watching
needs to take one tab, click, scroll and type into it with events the page sees as trusted (`isTrusted === true`), then
hand it back to the script.

Non-goals: hiding headless Chromium from bot detection (fingerprint, `navigator.webdriver`, headless UA), several people
controlling one tab at once, touch, HTML5 drag-and-drop, file pickers, clipboard *from* the page.

## Overview

```
 e2ebot UI (person)              hub (127.0.0.1)                 run (node)                         headless Chromium
 ┌───────────────┐  /ui   ┌─────────────────────┐   /run   ┌──────────────────────────┐  CDP     ┌───────────┐
 │ take, input   ├───────▶│ relays, checks shape │─────────▶│ run-control: leases,     │ Input.*  │           │
 │ frames, events│◀───────│ and size only        │◀─────────│ barrier; attach.mjs:     ├─────────▶│  page     │
 └───────────────┘        └─────────────────────┘  frames   │ block check, geometry    │◀─────────┤           │
                                                              └──────────────────────────┘ screencast└───────────┘
```

The hub only relays. **The run is the authority** for leases, input, blocking and snapshots: it re-checks every
message, so a bug or a fake hub cannot make it type into a blocked tab.

## Opt-in and authentication

Input lets anyone who can send it drive the browser with the script's cookies. It is **off by default**.

1. **Opt-in**: `--interactive` (CLI; `npx e2ebot demo` turns it on by default, `--no-interactive` or
   `E2EBOT_INTERACTIVE=0|false|no|off` turns it off), `E2EBOT_INTERACTIVE=1`, `interactive: true` (`liveView`,
   `createLive`, Playwright Test `use.e2ebot`). Without it every `take` is answered `why: "interactive"`.
2. **Authentication** is the hub's: a run and a UI both prove that they hold the key of the private `ui.json`, and a UI
   also needs a one-time ticket and an allowed `Origin`. There is no control link and no claim in a URL.

## Protocol (UI to run, through the hub)

Anything that is not exactly one of these shapes is dropped (`parseInput` in `run-control.mjs`: unknown `type`, wrong
field types, NaN, out-of-range numbers). The hub wraps each one with the viewer id and the lease.

| message | fields |
|---|---|
| `take` | `tabId`, `rq` (request id), `ep` (the tab's block epoch the UI saw), optional `w`,`h` (integers, both or neither, clamped to 320..2560 × 240..1600): the device-pixel size of the dashboard's picture area |
| `release` | `tabId`, `rq`, `lease` |
| `view` | `tabId`, `w`, `h` (as in `take`): the controlled card was resized (owner only) |
| `reload` | `tabId` (owner only; `page.reload({ waitUntil: 'commit' })`) |
| `mouse` | `tabId`, `action`: `move`\|`down`\|`up`, `x`,`y` in [0,1] (fraction of the frame), `seq`, `button`: `left`\|`middle`\|`right`\|`none`, `clicks`: 1..3 |
| `wheel` | `tabId`, `x`,`y`, `seq`, `dx`,`dy` (clamped to ±2000 CSS px) |
| `key` | `tabId`, `action`: `down`\|`up`, `key` (KeyboardEvent.key, ≤ 32 chars) |
| `text` | `tabId`, `text` ≤ 4096 chars (dead keys/IME result, AltGr characters, paste) |


Run to UI, as replies: `took {viewer, rq, tabId, ok, lease | why}`, `released {viewer, rq, tabId, lease, ok, why?}`,
`lost {viewer, tabId, lease, why}`. `why` is the first that holds of `interactive`, `tab` (unknown, closed, or not
published), `blocked`, `unavailable`, `ep`, `lease`, `busy`. Frames of a tab the viewer holds use binary kind 2 and
carry `seq`.

**Coordinates are fractions of a given frame.** Every pointer message names the `seq` of the frame the person was
looking at. The run keeps the geometry of recent frames per tab (`{epoch, w, h}` in CSS px, from the screencast's
`metadata.deviceWidth/deviceHeight`) and maps `x*w`, `y*h` with that frame's geometry. Input for an unknown `seq`, an
`ep` that is not the tab's current one, or a frame of an earlier document epoch is dropped: a click aimed at an old page
never lands on the new one. The one exception is a mouse up of a button that is held by this lease: it uses the latest
geometry, so a button never stays down. A frame with pinch zoom, page scale not 1 or an offset viewport has no geometry,
so it cannot be clicked.

## Control of a tab (lease)

- A valid `take` makes the viewer the tab's holder and answers `took ok:true` with a lease number. Leases are per
  connection of the run to the hub: after a reconnect the numbers restart and old ones are dead.
- Another viewer's `take` while the tab is held revokes the holder (`lost` with `why: "taken"`) and is answered `busy`.
  The UI asks again, and the grant comes when the cleanup of the old lease has ended.
- A lease ends on `release`, when the viewer leaves, when the tab is blocked or closes, when the queue overflows,
  when the input handler goes away, and when the hub connection is lost.
- **Every end runs a cleanup round** (the barrier): an up for every button and key held, then a fence (one no-op command
  on the same input session), then a wait for everything in flight, all within 2 s. A down still in flight when its up
  is acked stays held, and the next round sends another up. After 3 rounds, or on a timeout or reject, the run opens a
  new input session and tries once more. If that fails too, the tab is view only for the rest of the run
  (`why: "unavailable"`, one stderr line, a `node:input` event of kind `unavailable`). No new lease starts before the
  barrier ends.
- A blocked tab can never be taken. While a viewer holds a tab, its screencast runs as JPEG q90 at up to the size of the
  UI's picture area; it returns to the default (q80, 1600x1200) when the lease ends.
- On a grant the JSONL log gets `{"type":"control","ts","viewer","lease"}` and a `node:input` event of kind `take`.

## Run side

`run-control.mjs`
- Leases, the barrier, the reply reasons, `parseInput` and `issuedInEpoch`. Per-tab queue: in order, except that a
  pending mouse `move` is replaced by a newer one; 256 items at most (overflow revokes the lease, with a cleanup round);
  `stats.inputsDropped` counts dropped input.
- Events (UI and JSONL log): `node:input` with `kind` only (`take`, `release`, `reload`, `click`, `text`, `key` for named
  keys, `unavailable`), never keys, text or coordinates.

`attach.mjs`
- Opens a dedicated CDP session per tab on its first take and sends viewer input only through it:
  `Input.dispatchMouseEvent`, `Input.dispatchKeyEvent`, `Input.insertText`. Events are trusted, focus, selection and
  default actions work as for a person, and hit testing reaches cross-origin iframes (CAPTCHA widgets). A key outside the
  US layout (`ç`, `é` typed directly) falls back to `insertText`. A key or button up without its down is ignored.
- No `Runtime.evaluate` for viewer input (the fence is a fixed `0`), no arbitrary CDP from the UI; the only navigation is
  `reload` (holder only).
- Fails closed: drops input when detached, closed, blocked, while the current document has not been shown yet (keys and
  text included), or without a known geometry. These checks run again before every step that reaches the page. A button
  or key counts as held from the moment its command is issued.

## Script coordination

The script decides when a person is needed and waits for the effect:

```js
await page.goto('https://site.test/signup');
await page.waitForURL('**/welcome', { timeout: 0 }); // person solves the check from the e2ebot UI
```

`npx e2ebot demo` (interactive by default) ends with a toy check (`/test/human`): the checkbox only accepts a trusted click after
real mouse movement; the bot fails it, then waits 5 minutes for a person. With no e2ebot UI (`--no-ui`, `CI`) it skips
the wait, and a switch to log-only during the wait ends it.

## Security summary (fail closed)

- Off unless opted in. The hub authenticates every run and UI; the run re-checks everything.
- Every message shape-checked; sizes bounded (payload, text, queue, dispatch time).
- No input to blocked tabs, to tabs whose blocked state cannot be read, to frames of an earlier document, with a stale
  `ep` or lease, or without known geometry.
- No typed content, keys, coordinates or tokens in logs or events.

## Known limits

1. Whoever holds a lease has the browser session: same trust level as the person running the script.
2. Bot checks may still fail because the browser is headless (fingerprint), whatever the input quality.
3. Latency: frames come as the page changes, at most 10 per second (30 while a tab is held with a size), JPEG q80 up to
   1600x1200 (q90 at the tile's size while held). Fine for clicks and typing and for a slider CAPTCHA.
4. JavaScript dialogs (`alert`, `confirm`) are not shown; the script handles them as before.
5. AltGr on Windows arrives as Ctrl+Alt; HTML5 drag-and-drop and file pickers do not work.

## Device scale factor 2

The CLI starts its own Chromium with `--force-device-scale-factor=2`, so it renders at 2x. Frames are up to 2x the CSS viewport. Tiles stay under the SCREENCAST cap (1600x1200). The controlled tab gets up to the viewer's device size, clamped at 2560x1600. The CSS viewport does not change. Frame geometry (`deviceWidth` and `deviceHeight`) stays in CSS pixels. The dashboard sends pointer positions as fractions of the frame, so click mapping is the same at any scale. Browsers that you launch yourself keep their own settings.
