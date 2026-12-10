// Legacy E2E_BOT* variables still work (renamed to E2EBOT*). Silently ignoring a legacy E2E_BOT_BLOCK
// would stream pages the person meant to block, so it is honored, with a one-time warning.
// A non-empty new value wins; an empty new value does not hide a set legacy value.
const warned = new Set();
const SUFFIXES = ['', '_PORT', '_BLOCK', '_ORIGINS', '_LOG', '_OPEN', '_VALUES', '_FULL_URLS', '_INTERACTIVE', '_PROFILE', '_CHROME_EXE'];
// Set = holds something besides spaces and commas (an empty-looking E2EBOT_BLOCK must not hide a legacy rule).
const set = v => typeof v === 'string' && /[^\s,]/.test(v);

/** Returns CI and the E2EBOT* names read from `env`, each falling back to its legacy E2E_BOT* value. */
export function withLegacyEnv(env = process.env) {
  // Direct property access (not Object.keys) keeps Windows' case-insensitive process.env working.
  const out = { CI: env.CI };
  for (const s of SUFFIXES) {
    const next = env['E2EBOT' + s], old = env['E2E_BOT' + s];
    if (set(next)) out['E2EBOT' + s] = next;
    else if (set(old)) {
      out['E2EBOT' + s] = old;
      if (!warned.has(s)) { warned.add(s); console.error(`[e2ebot] E2E_BOT${s} is deprecated; use E2EBOT${s}`); }
    } else if (next !== undefined) out['E2EBOT' + s] = next;
  }
  return out;
}
