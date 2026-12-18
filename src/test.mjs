// Playwright Test fixture. `import { test, expect } from 'e2ebot/test'` streams every test's pages to the dashboard,
// or merge `fixtures` into your own test: `base.extend(fixtures)` / `mergeTests(...)`.
// Options: `use: { e2ebot: { block, ui, values, fullUrls, logFile, interactive, label, group } }` in playwright.config, plus the
// E2EBOT_* environment variables (config options win; block rules from both are combined).
// Off when CI is set, unless E2EBOT=1 or E2EBOT_UI=1 (E2EBOT_OPEN=1 does not enable it; it only lets an enabled run stream under CI); E2EBOT=0 turns it off everywhere.
// Every parallel worker is one run of the e2ebot hub (the first worker starts the hub when none runs), all shown in the UI.
// `ui: false` (or `register: false`, or E2EBOT_UI=0) keeps only the JSONL log: nothing streams.
// Extra options: `label` (default: folder + git branch, then ' · w<N>'), `group` (one color per group; default: one per `playwright test` run); E2EBOT_LABEL, E2EBOT_GROUP.
import path from 'node:path';
import { test as base, expect } from '@playwright/test';
import { createLive, attachLive, mergeOptions, liveOpts } from './index.mjs';
import { defaultLabel } from './state-files.mjs';

const log = m => console.log('[e2ebot] ' + m);
// Worker N > 0 writes <base>.w<N><ext> (run.jsonl -> run.w2.jsonl).
const workerLog = (file, n) => { if (!file || !n) return file; const x = path.extname(file); return file.slice(0, file.length - x.length) + '.w' + n + x; };

export const fixtures = {
  e2ebot: [{}, { option: true, scope: 'worker' }],
  e2ebotLive: [async ({ e2ebot: opt }, use, workerInfo) => {
    const env = process.env;
    const on = opt?.enabled !== false && (env.E2EBOT === '1' || (env.E2EBOT !== '0' && (!env.CI || process.env.E2EBOT_UI === '1'))); // enabled: false wins over E2EBOT=1
    if (!on) return use(null);
    let o, live;
    try {
      o = mergeOptions(opt);
      const n = workerInfo.parallelIndex;
      const label = (o.label ?? defaultLabel()) + ' · w' + n;
      // One color per `playwright test` run: every worker has the runner as parent (a restarted worker keeps it). An explicit group wins.
      live = createLive(liveOpts(o, { logFile: workerLog(o.logFile, n), label, groupKey: 'pw:' + process.ppid }));
      await live.listen();
    } catch (e) { log(e.message + ': live view disabled for this worker'); await live?.close(); return use(null); }
    try {
      await use({ live, options: o });
    } finally { await live.close(); }
  }, { scope: 'worker' }],
  context: async ({ context, e2ebotLive }, use) => {
    if (!e2ebotLive) return use(context);
    const { live, options: o } = e2ebotLive;
    const att = await attachLive(context, { live, block: o.block, values: o.values, fullUrls: o.fullUrls, fallbackShots: o.fallbackShots, emulateFocus: o.emulateFocus, log });
    try { await use(context); } finally { await att.detach(); }
  },
};

export const test = base.extend(fixtures);
export { expect };
