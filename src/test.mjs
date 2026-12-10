// Playwright Test fixture. `import { test, expect } from 'e2ebot/test'` streams every test's pages to the dashboard,
// or merge `fixtures` into your own test: `base.extend(fixtures)` / `mergeTests(...)`.
// Options: `use: { e2ebot: { block, port, open, values, fullUrls, origins, logFile, interactive } }` in playwright.config, plus the
// E2EBOT_* environment variables (config options win; block rules from both are combined).
// Off when CI is set, unless E2EBOT=1; E2EBOT=0 turns it off everywhere.
// One dashboard watches one worker: only the first parallel worker streams (use --workers=1 to see every test).
import { test as base, expect } from '@playwright/test';
import { withLegacyEnv, mergeFixtureOptions } from './legacy-env.mjs';
import { createLive, attachLive, showDashboard, mergeOptions } from './index.mjs';

const log = m => console.log('[e2ebot] ' + m);
let warned = false;

export const fixtures = {
  e2ebot: [{}, { option: true, scope: 'worker' }],
  e2eBot: [undefined, { option: true, scope: 'worker' }], // deprecated: use e2ebot
  e2ebotLive: [async ({ e2ebot, e2eBot }, use, workerInfo) => {
    const opt = mergeFixtureOptions(e2ebot, e2eBot);
    const env = withLegacyEnv();
    const on = env.E2EBOT === '1' || (env.E2EBOT !== '0' && !env.CI && opt?.enabled !== false);
    if (!on) return use(null);
    if (workerInfo.parallelIndex !== 0) {
      if (!warned) { warned = true; log(`worker ${workerInfo.parallelIndex} is not streamed: only the first worker is (use --workers=1 to watch every test)`); }
      return use(null);
    }
    let o, live;
    try {
      o = mergeOptions(opt);
      live = createLive({ port: o.port, origins: o.origins, dashboardUrl: o.dashboardUrl, logFile: o.logFile, interactive: !!o.interactive });
      await live.listen();
    } catch (e) { log(e.message + ': live view disabled for this worker'); await live?.close(); return use(null); }
    try {
      log(`live view on ws://127.0.0.1:${live.port}/live (${live.runId})`);
      if (live.interactive) log(`interactive: control link (single use) ${live.controlUrl}`);
      if (o.open !== false) await showDashboard(live, { log, waitMs: o.waitMs });
      await use({ live, options: o });
    } finally { await live.close(); }
  }, { scope: 'worker' }],
  e2eBotLive: [async ({ e2ebotLive }, use) => use(e2ebotLive), { scope: 'worker' }], // deprecated alias of e2ebotLive
  context: async ({ context, e2ebotLive }, use) => {
    if (!e2ebotLive) return use(context);
    const { live, options: o } = e2ebotLive;
    const att = await attachLive(context, { live, block: o.block, values: o.values, fullUrls: o.fullUrls, fallbackShots: o.fallbackShots, emulateFocus: o.emulateFocus, log });
    try { await use(context); } finally { await att.detach(); }
  },
};

export const test = base.extend(fixtures);
export { expect };
