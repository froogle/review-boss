// Advisory maintainability metrics (`npm run lint:advisory`). Not part of the mandatory gate:
// a function over these limits is a prompt to look, not a defect. Findings that remain on
// purpose are listed in docs/engineering/REMEDIATION_REPORT.md.
import { defineConfig } from 'eslint/config';
import reactHooks from 'eslint-plugin-react-hooks';

import mandatory from './eslint.config.js';

const TESTS = ['**/*.test.ts', '**/*.test.tsx'];

export default defineConfig(
  ...mandatory,
  {
    files: ['**/*.{ts,tsx,js,mjs}'],
    ignores: TESTS,
    rules: {
      'sonarjs/cognitive-complexity': ['warn', 15],
      complexity: ['warn', 10],
      'max-lines-per-function': ['warn', { max: 50, skipBlankLines: true, skipComments: true }],
      'max-lines': ['warn', { max: 300, skipBlankLines: true, skipComments: true }],
      'max-depth': ['warn', 3],
      'max-params': ['warn', 4],
    },
  },
  {
    files: ['web/**/*.{ts,tsx}'],
    ignores: TESTS,
    rules: Object.fromEntries(
      Object.keys(reactHooks.configs.flat['recommended-latest'].rules)
        .filter(
          (rule) => !['react-hooks/rules-of-hooks', 'react-hooks/exhaustive-deps'].includes(rule),
        )
        .map((rule) => [rule, 'warn']),
    ),
  },
);
