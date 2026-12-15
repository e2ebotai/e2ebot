# @e2ebot/test

Playwright Test fixtures that stream each test's headless browser live in the e2ebot UI (every worker is one run of the local e2ebot hub).
Same API as `e2ebot/test`, from the [`e2ebot`](https://www.npmjs.com/package/e2ebot) package, which it installs.

```bash
npm i -D @e2ebot/test @playwright/test
```

```js
// my.spec.mjs
import { test, expect } from '@e2ebot/test';

test('home', async ({ page }) => {
  await page.goto('https://example.com');
  await expect(page).toHaveTitle(/Example/);
});
```

Merge it into your own fixtures: `import { fixtures } from '@e2ebot/test'; const test = base.extend(fixtures);`.
Options go in `playwright.config` (`use: { e2ebot: { ... } }`). Full reference: the
[e2ebot README](https://github.com/e2ebotai/e2ebot#playwright-test).
