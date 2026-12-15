// Quality gate: recommended rules, zero warnings (npm run lint), no inline disables.
import js from '@eslint/js';
import globals from 'globals';

export default [
  { ignores: ['node_modules/', 'test/.tmp-*', 'test-results/'] },
  // Inline `eslint-disable` comments are ignored and reported: fix the code instead.
  { linterOptions: { noInlineConfig: true, reportUnusedDisableDirectives: 'error' } },
  js.configs.recommended,
  // Best-effort cleanup (closing a socket or page that may be gone, parsing untrusted input) fails closed by design,
  // so an empty `catch {}` is allowed. Empty blocks of any other kind are still errors.
  {
    rules: {
      'no-empty': ['error', { allowEmptyCatch: true }],
      // `const { type, ...rest } = ev` drops keys on purpose.
      'no-unused-vars': ['error', { ignoreRestSiblings: true }],
    },
  },
  // Node code: CLI, library, tests, demo, config files.
  {
    files: ['bin/**/*.mjs', 'src/**/*.mjs', 'test/**/*.mjs', 'demo/**/*.mjs', 'scripts/**/*.mjs', 'packages/**/*.mjs', '*.mjs'],
    languageOptions: { sourceType: 'module', globals: globals.nodeBuiltin },
  },
  // Tests also hold callbacks for page.evaluate(), which run in the browser: they use DOM globals.
  {
    files: ['test/**/*.mjs'],
    languageOptions: { globals: { ...globals.nodeBuiltin, ...globals.browser } },
  },
  // Dashboard: runs in the browser.
  {
    files: ['src/ui/**/*.js', 'site/*.js'],
    languageOptions: { sourceType: 'script', globals: globals.browser },
  },
  // tap.js is read as text and injected into every page: a single arrow function that runs in the page.
  {
    files: ['src/tap.js'],
    languageOptions: { sourceType: 'script', globals: globals.browser },
  },
];
