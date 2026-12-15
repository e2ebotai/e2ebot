// Test-owned hub launcher with a HEADLESS app window (not in the package `files`): node test/hub-window.mjs <state dir> <file>
// Starts a hub on a free port in that state dir. The window the hub opens on `show` is headless. The launcher appends
// `launch` to <file> for each window launch and keeps <file>.text at the visible text of the window page.
import fs from 'node:fs';
import { startHub } from '../src/hub.mjs';
import { launchPersistentChromium } from '../src/index.mjs';

const [dir, file] = process.argv.slice(2);
if (!dir || !file) { console.error('usage: node test/hub-window.mjs <state dir> <file>'); process.exit(2); }
const launch = async (profile, opts) => {
  const ctx = await launchPersistentChromium(profile, { ...opts, headless: true });
  try { fs.appendFileSync(file, 'launch\n'); } catch {}
  const t = setInterval(async () => { try { fs.writeFileSync(file + '.text', await ctx.pages()[0].evaluate(() => document.body.innerText)); } catch {} }, 300);
  t.unref(); ctx.on('close', () => clearInterval(t));
  return ctx;
};
const hub = await startHub({ dir, port: 0, _window: { headless: true, launch } });
console.error(`[e2ebot] window hub on http://127.0.0.1:${hub.port}/ (pid ${process.pid})`);
const stop = () => hub.close().finally(() => process.exit(0));
for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(sig, stop);
await hub.closed; process.exit(0);
