import type { Fixtures, PlaywrightTestArgs, PlaywrightTestOptions, PlaywrightWorkerArgs, PlaywrightWorkerOptions, TestType } from '@playwright/test';
import type { LiveServer, LiveViewOptions } from './index.js';

export { expect } from '@playwright/test';

export interface E2ebotOptions extends Omit<LiveViewOptions, 'log' | 'runId' | 'signal'> {
  /** false turns the live view off and wins over E2EBOT=1 (E2EBOT=1 otherwise forces it on, E2EBOT=0 off). */
  enabled?: boolean;
  // Every parallel worker streams. `label` is the run name without the ' · w<N>' suffix the worker adds; `logFile` gets '.w<N>' before its extension for workers above 0.
}

export type E2ebotWorkerFixtures = {
  e2ebot: E2ebotOptions;
  e2ebotLive: { live: LiveServer; options: E2ebotOptions } | null;
  /** @deprecated Use `e2ebot`. Still read (block rules combined, `enabled: false` honored), with a warning. */
  e2eBot: E2ebotOptions | undefined;
  /** @deprecated Use `e2ebotLive`. */
  e2eBotLive: { live: LiveServer; options: E2ebotOptions } | null;
};

/** Merge into your own test: `const test = base.extend<{}, E2ebotWorkerFixtures>(fixtures)`. */
export const fixtures: Fixtures<{}, E2ebotWorkerFixtures, PlaywrightTestArgs & PlaywrightTestOptions, PlaywrightWorkerArgs & PlaywrightWorkerOptions>;
export const test: TestType<PlaywrightTestArgs & PlaywrightTestOptions, PlaywrightWorkerArgs & PlaywrightWorkerOptions & E2ebotWorkerFixtures>;

/** @deprecated Use `E2ebotOptions`. */
export type E2EBotOptions = E2ebotOptions;
/** @deprecated Use `E2ebotWorkerFixtures`. */
export type E2EBotWorkerFixtures = E2ebotWorkerFixtures;
