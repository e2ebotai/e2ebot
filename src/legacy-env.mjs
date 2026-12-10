// Legacy E2E_BOT* variables still work (renamed to E2EBOT*). Silently ignoring a legacy E2E_BOT_BLOCK
// would stream pages the person meant to block, so it is honored, with a one-time warning.
// A non-empty new value wins; an empty new value does not hide a set legacy value.
const warned = new Set();
const SUFFIXES = ['', '_PORT', '_BLOCK', '_ORIGINS', '_LOG', '_OPEN', '_VALUES', '_FULL_URLS', '_INTERACTIVE', '_PROFILE', '_CHROME_EXE'];
// Set = a non-empty string. For _BLOCK only, a value of just spaces and commas counts as blank (it must not hide a legacy rule).
// Other blank values stay "set" so the parsers still reject them (fail closed).
const set = (v, s) => typeof v === 'string' && (s === '_BLOCK' ? /[^\s,]/.test(v) : v !== '');

/** Returns CI and the E2EBOT* names read from `env`, each falling back to its legacy E2E_BOT* value. `skip`: suffixes to leave out (not read, no warning). */
export function withLegacyEnv(env = process.env, { skip = [] } = {}) {
  // Direct property access (not Object.keys) keeps Windows' case-insensitive process.env working.
  const out = { CI: env.CI };
  for (const s of SUFFIXES) {
    if (skip.includes(s)) continue;
    const next = env['E2EBOT' + s], old = env['E2E_BOT' + s];
    if (set(next, s)) out['E2EBOT' + s] = next;
    else if (set(old, s)) {
      out['E2EBOT' + s] = old;
      if (!warned.has(s)) { warned.add(s); console.error(`[e2ebot] E2E_BOT${s} is deprecated; use E2EBOT${s}`); }
    } else if (next !== undefined) out['E2EBOT' + s] = next;
    else if (old !== undefined) out['E2EBOT' + s] = old;
  }
  return out;
}

let warnedFixture = false;
const rules = x => (x == null ? [] : [].concat(x));
const defined = o => Object.fromEntries(Object.entries(o || {}).filter(([, v]) => v !== undefined));

/** The Playwright fixture options `e2ebot` and the deprecated `e2eBot`: `e2ebot` wins per key, block rules are combined, `enabled: false` in either wins. */
export function mergeFixtureOptions(e2ebot, legacy) {
  if (legacy == null) return e2ebot;
  if (!warnedFixture) { warnedFixture = true; console.error('[e2ebot] the e2eBot option is deprecated; use e2ebot'); }
  const a = defined(legacy), b = defined(e2ebot);
  const out = { ...a, ...b, block: [...rules(a.block), ...rules(b.block)] };
  if (a.enabled === false || b.enabled === false) out.enabled = false;
  return out;
}
