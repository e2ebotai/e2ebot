// Type test (tsc only): `transport` narrows the LiveServer union.
import type { LiveServer } from '../src/index.js';

export function narrow(l: LiveServer): void {
  if (l.transport === 'hub') {
    const p: null = l.port; const c: null = l.controlUrl; const h: string | null = l.hub.generation;
    void [p, c, h];
  } else {
    const p: number = l.port; const u: string = l.dashboardUrl; const h: null = l.hub;
    void [p, u, h];
  }
  // @ts-expect-error `port` is `number | null` before narrowing
  const bad: number = l.port; void bad;
}
