// Legacy E2E_BOT* variables still work (renamed to E2EBOT*). Silently ignoring a legacy E2E_BOT_BLOCK
// would stream pages the person meant to block, so it is honored, with a one-time warning. The new name wins.
const warned = new Set();

/** Returns a copy of `env` where each E2EBOT* name falls back to its legacy E2E_BOT* value. */
export function withLegacyEnv(env = process.env) {
  const out = { ...env };
  for (const k of Object.keys(env)) {
    if (!/^E2E_BOT(_[A-Z_]+)?$/.test(k) || env[k] === undefined) continue;
    const next = 'E2EBOT' + k.slice(7);
    if (env[next] !== undefined) continue;
    out[next] = env[k];
    if (!warned.has(k)) { warned.add(k); console.error(`[e2ebot] ${k} is deprecated; use ${next}`); }
  }
  return out;
}
