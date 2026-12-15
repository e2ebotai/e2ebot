// Playwright Test fixture. `import { test, expect } from 'e2ebot/test'` streams every test's pages to the dashboard,
// or merge `fixtures` into your own test: `base.extend(fixtures)` / `mergeTests(...)`.
// Options: `use: { e2ebot: { block, ui, values, fullUrls, logFile, interactive, label } }` in playwright.config, plus the
// E2EBOT_* environment variables (config options win; block rules from both are combined).
// Off when CI is set, unless E2EBOT=1 or E2EBOT_UI=1 (E2EBOT_OPEN=1 does not enable it; it only lets an enabled run stream under CI); E2EBOT=0 turns it off everywhere.
// Every parallel worker is one run of the e2ebot hub (the first worker starts the hub when none runs), all shown in the UI.
// `ui: false` (or `register: false`, or E2EBOT_UI=0) keeps only the JSONL log: nothing streams.
// Extra options: `label` (default: folder + git branch, then ' · w<N>'); E2EBOT_LABEL.
import path from 'node:path';
import { test as base, expect } from '@playwright/test';
import { withLegacyEnv, mergeFixtureOptions } from './legacy-env.mjs';
import { createLive, attachLive, showDashboard, mergeOptions, startRunsIndex, liveOpts } from './index.mjs';
import { defaultLabel } from './runs.mjs';

const log = m => console.log('[e2ebot] ' + m);
// Worker N > 0 writes <base>.w<N><ext> (run.jsonl -> run.w2.jsonl).
const workerLog = (file, n) => { if (!file || !n) return file; const x = path.extname(file); return file.slice(0, file.length - x.length) + '.w' + n + x; };

export const fixtures = {
  e2ebot: [{}, { option: true, scope: 'worker' }],
  e2eBot: [undefined, { option: true, scope: 'worker' }], // deprecated: use e2ebot
  e2ebotLive: [async ({ e2ebot, e2eBot }, use, workerInfo) => {
    const opt = mergeFixtureOptions(e2ebot, e2eBot);
    const env = withLegacyEnv();
    const on = opt?.enabled !== false && (env.E2EBOT === '1' || (env.E2EBOT !== '0' && (!env.CI || process.env.E2EBOT_UI === '1'))); // enabled: false wins over E2EBOT=1
    if (!on) return use(null);
    let o, live;
    try {
      o = mergeOptions(opt);
      const n = workerInfo.parallelIndex;
      const label = (o.label ?? defaultLabel()) + ' · w' + n;
      live = createLive(liveOpts(o, { logFile: workerLog(o.logFile, n), label, ...(process.env.E2EBOT_LEGACY_LIVE === '1' && { port: n === 0 ? o.port : 0 }) }));
      await live.listen();
    } catch (e) { log(e.message + ': live view disabled for this worker'); await live?.close(); return use(null); }
    try {
      if (live.transport !== 'hub') { // the old per-run server: its own page, index and window
        log(`live view on ws://127.0.0.1:${live.port}/live (${live.runId})`);
        if (live.interactive) log(`interactive: control link (single use) ${live.controlUrl}`);
        if (workerInfo.parallelIndex === 0) await startRunsIndex(live, o, log);
        if (o.open !== false && workerInfo.parallelIndex === 0) await showDashboard(live, { log, waitMs: o.waitMs });
      }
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
