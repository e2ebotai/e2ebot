// The canonical shape of a remote input on the hub wire. The hub turns what a dashboard sends (parseUiInput) into the
// object `i` of `input {viewer, lease, i}`; the run checks `i` again, exactly (checkRelayInput). The rules are the ones of
// run-control.mjs `parseInput` (live-server.mjs re-exports it until the legacy path goes away).
import { isDeepStrictEqual } from 'node:util';
import { parseInput } from './run-control.mjs';

const KINDS = new Set(['view', 'mouse', 'wheel', 'key', 'text', 'reload']);
const WITH_EP = new Set(['mouse', 'wheel']); // pointer input names the privacy epoch of the frame it was aimed at
export const TAB_ID = /^[A-Za-z0-9_-]{1,64}$/; // the B2b tab id rule, also for the ids inside an input
export const isEp = n => Number.isInteger(n) && n >= 0 && n <= 0xfffffffe;

/** `m` (a dashboard's input object, `type` view/mouse/wheel/key/text/reload) and `ep` -> canonical `i`, or null. */
export function parseUiInput(m, ep) {
  if (!m || typeof m !== 'object' || Array.isArray(m) || !KINDS.has(m.type) || typeof m.tabId !== 'string' || !TAB_ID.test(m.tabId)) return null;
  const i = parseInput(m);
  if (!i) return null;
  if (!WITH_EP.has(i.kind)) return i;
  return isEp(ep) ? { ...i, ep } : null;
}

/** The size part of a take (`{ w, h }` clamped, `{}` when both are absent), or null when only one is there or a value is bad. */
export function parseTakeSize(m) {
  const t = parseInput({ type: 'take', tabId: 'x', w: m.w, h: m.h });
  return t ? { ...(t.w !== undefined && { w: t.w, h: t.h }) } : null;
}

/** True when `i` is exactly what parseUiInput would produce for some input: same keys, clamped values, `ep` only on pointer input. */
export function checkRelayInput(i) {
  if (!i || typeof i !== 'object' || Array.isArray(i) || !KINDS.has(i.kind) || typeof i.tabId !== 'string' || !TAB_ID.test(i.tabId)) return false;
  const { ep, kind, ...rest } = i;
  if (WITH_EP.has(kind) !== (ep !== undefined) || (ep !== undefined && !isEp(ep))) return false;
  const p = parseInput({ ...rest, type: kind });
  return p !== null && isDeepStrictEqual(p, { kind, ...rest });
}
