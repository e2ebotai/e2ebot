import type { Fixtures, PlaywrightTestArgs, PlaywrightTestOptions, PlaywrightWorkerArgs, PlaywrightWorkerOptions, TestType } from '@playwright/test';
import type { LiveServer, LiveViewOptions } from './index.js';

export { expect } from '@playwright/test';

export interface E2EBotOptions extends Omit<LiveViewOptions, 'log' | 'runId' | 'signal'> {
  /** false turns the live view off (E2E_BOT=1 forces it on, E2E_BOT=0 off). */
  enabled?: boolean;
}

export type E2EBotWorkerFixtures = {
  e2eBot: E2EBotOptions;
  e2eBotLive: { live: LiveServer; options: E2EBotOptions } | null;
};

/** Merge into your own test: `const test = base.extend<{}, E2EBotWorkerFixtures>(fixtures)`. */
export const fixtures: Fixtures<{}, E2EBotWorkerFixtures, PlaywrightTestArgs & PlaywrightTestOptions, PlaywrightWorkerArgs & PlaywrightWorkerOptions>;
export const test: TestType<PlaywrightTestArgs & PlaywrightTestOptions, PlaywrightWorkerArgs & PlaywrightWorkerOptions & E2EBotWorkerFixtures>;
