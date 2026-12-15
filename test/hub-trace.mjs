// Test-owned hub launcher (not in the package `files`): node test/hub-trace.mjs <state dir> <trace file>
// Starts a hub on a free port in that state dir. Runs adopt it like any hub. For each inbound /run and /ctl message it
// appends one line `<role> <kind>` (an allowlisted kind or `?`, never ids or content) to the trace file (mode 0600).
import fs from 'node:fs';
import { startHub } from '../src/hub.mjs';

const [dir, file] = process.argv.slice(2);
if (!dir || !file) { console.error('usage: node test/hub-trace.mjs <state dir> <trace file>'); process.exit(2); }
const fd = fs.openSync(file, 'a', 0o600);
const hub = await startHub({ dir, port: 0, _test: { inbound: (role, kind) => { try { fs.writeSync(fd, `${role} ${kind}\n`); } catch {} } } });
console.error(`[e2ebot] trace hub on http://127.0.0.1:${hub.port}/ (pid ${process.pid})`);
const stop = () => hub.close().finally(() => process.exit(0));
for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(sig, stop);
await hub.closed; process.exit(0);
