// Type test (tsc only): `transport` is always 'hub'.
import type { LiveServer } from '../src/index.js';

export function narrow(l: LiveServer): void {
  const t: 'hub' = l.transport; const p: null = l.port; const c: null = l.controlUrl; const h: string | null = l.hub.generation;
  void [t, p, c, h];
  // @ts-expect-error `port` is always null
  const bad: number = l.port; void bad;
}
