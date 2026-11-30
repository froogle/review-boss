// ESLint flat config: the mandatory lint gate (`npm run lint`, zero warnings).
// Maintainability metrics live in eslint.advisory.config.js, which extends this file.
// Rule choices and every rule turned off here are explained in docs/engineering/ENGINEERING_STANDARDS.md.
import { fileURLToPath } from 'node:url';

import js from '@eslint/js';
import eslintComments from '@eslint-community/eslint-plugin-eslint-comments/configs';
import vitest from '@vitest/eslint-plugin';
import { defineConfig, globalIgnores } from 'eslint/config';
import prettier from 'eslint-config-prettier';
import n from 'eslint-plugin-n';
import reactHooks from 'eslint-plugin-react-hooks';
import security from 'eslint-plugin-security';
import simpleImportSort from 'eslint-plugin-simple-import-sort';
import sonarjs from 'eslint-plugin-sonarjs';
import unicorn from 'eslint-plugin-unicorn';
import globals from 'globals';
import tseslint from 'typescript-eslint';

const TS = ['**/*.ts', '**/*.tsx'];
const TESTS = [
  '**/*.test.ts',
  '**/*.test.tsx',
  'server/testing/**',
  'web/testing/**',
  'web/testSetup.ts',
];
// Code that runs as a process of its own (startup, CLI, build scripts), where synchronous
// filesystem calls and reading the environment are legitimate.
const PROCESS_ENTRIES = [
  'server/main.ts',
  'scripts/**',
  'vite.config.ts',
  'vitest.config.ts',
  '*.config.js',
];
// Server modules that run only at process startup, before the server listens: the only server
// code where synchronous filesystem calls are allowed (n/no-sync below).
const SERVER_STARTUP = ['server/main.ts', 'server/db.ts'];

export default defineConfig(
  globalIgnores([
    'node_modules/',
    'web/dist/',
    'coverage/',
    'reports/',
    '.claude/',
    '.eng-team/',
    'test/fixtures/',
  ]),

  {
    linterOptions: { reportUnusedDisableDirectives: 'error', reportUnusedInlineConfigs: 'error' },
  },

  js.configs.recommended,
  unicorn.configs.recommended,
  sonarjs.configs.recommended,
  security.configs.recommended,
  eslintComments.recommended,

  // Every file: shared conventions.
  {
    plugins: { 'simple-import-sort': simpleImportSort },
    languageOptions: { ecmaVersion: 2023, sourceType: 'module' },
    rules: {
      // Suppressions must say why (see "Suppression policy" in ENGINEERING_STANDARDS.md).
      '@eslint-community/eslint-comments/require-description': ['error', { ignore: [] }],
      '@eslint-community/eslint-comments/no-unlimited-disable': 'error',
      '@eslint-community/eslint-comments/disable-enable-pair': ['error', { allowWholeFile: true }],

      'simple-import-sort/imports': 'error',
      'simple-import-sort/exports': 'error',

      eqeqeq: ['error', 'always'],
      'no-duplicate-imports': ['error', { includeExports: true, allowSeparateTypeImports: true }],
      'no-console': 'off',
      'no-param-reassign': 'error',
      'prefer-const': 'error',
      'object-shorthand': 'error',
      // `!!x` narrows in TypeScript where `Boolean(x)` does not, so it stays allowed.
      'no-implicit-coercion': ['error', { allow: ['!!'] }],

      // Unicorn: the project uses null deliberately (SQLite rows, JSON API, React), and
      // short, conventional names (e, i, db, ref, props) read fine.
      'unicorn/no-null': 'off',
      'unicorn/prevent-abbreviations': 'off',
      // React components are PascalCase files, everything else camelCase.
      // Tool-mandated names (vite-env.d.ts) are declaration files, exempt below.
      'unicorn/filename-case': ['error', { cases: { camelCase: true, pascalCase: true } }],
      // Array callbacks taking a named function are fine when the function takes one argument;
      // typescript-eslint's type checker catches the real hazard.
      'unicorn/no-array-callback-reference': 'off',
      // `reduce` is used sparingly and readably; banning it adds loops without gain.
      'unicorn/no-array-reduce': 'off',
      // Fastify, the DOM and Node streams use `on`/`addEventListener` interchangeably by API.
      'unicorn/prefer-add-event-listener': 'off',
      // Renaming-only rules: they ask for longer identifiers (`env` -> `environment`, `failed` ->
      // `isFailed`, `e` -> `error`) and change no behaviour. Names are a review matter.
      'unicorn/name-replacements': 'off',
      'unicorn/consistent-boolean-name': 'off',
      'unicorn/catch-error-name': 'off',
      // `(await res.json()).items` is idiomatic and no less clear than a temporary.
      'unicorn/no-await-expression-member': 'off',
      // Named imports from node:path / node:fs are explicit and are what the codebase uses.
      'unicorn/import-style': 'off',
      // Not a safe rewrite: `.then(ok, fail)` does not route errors thrown by `ok` to `fail`,
      // `.then(ok).catch(fail)` does. The two-argument form is used deliberately.
      'unicorn/prefer-then-catch': 'off',
      // Covered (with type information) by @typescript-eslint/no-unnecessary-condition.
      'unicorn/no-useless-undefined': 'off',
      // Nested ternaries are kept to one level by `no-nested-ternary` style judgement in review;
      // Prettier formats them readably.
      'unicorn/no-nested-ternary': 'off',
      // Covered by sonarjs/no-nested-conditional and review.
      'unicorn/prefer-ternary': 'off',
      // Top-level await is not available in every entry (vitest config, React modules).
      'unicorn/prefer-top-level-await': 'off',
      // Its fixes invert compound conditions (`if (!(a && b) || c) return;`), which reads worse
      // than the positive `if` it replaces.
      'unicorn/prefer-early-return': 'off',
      // Would turn one-line JSDoc (`/** … */`) into a multi-line block; JSDoc stays as written.
      'unicorn/single-line-block-comment-style': 'off',
      // Array.fromAsync is not in the ES2023 library this project targets.
      'unicorn/prefer-array-from-async': 'off',
      // Iterator#toArray is not in the ES2023 library either (it fixes to code that doesn't
      // type-check); `[...it]` and `Array.from(it, fn)` stay.
      'unicorn/prefer-iterator-to-array': 'off',
      // `process.exit` is how the CLI entry point reports failure; handled per file below.
      'unicorn/no-process-exit': 'off',

      // Background work (agent runs, cleanup) is started deliberately without awaiting it;
      // @typescript-eslint/no-floating-promises already requires every such chain to handle
      // rejection, and rewriting it with `await` would change when the caller resumes.
      'unicorn/prefer-await': 'off',

      // Security: object-injection flags every `obj[key]`, including typed Record lookups and
      // array indexing, with no way to tell a safe key from an attacker-controlled one. Typed
      // keys plus validated input at the boundaries are the actual control here.
      'security/detect-object-injection': 'off',
      // Flags every fs call whose path is not a literal, i.e. all of them in an app that works
      // in computed directories. Path traversal is controlled where untrusted paths enter (see
      // the security section of docs/engineering/ARCHITECTURE.md), not per call.
      'security/detect-non-literal-fs-filename': 'off',

      // SonarJS: duplicates of rules typescript-eslint implements with type information.
      'sonarjs/no-unused-vars': 'off',
      'sonarjs/unused-import': 'off',
      'sonarjs/deprecation': 'off',
      'sonarjs/different-types-comparison': 'off',
      'sonarjs/function-return-type': 'off',
      'sonarjs/no-redundant-type-constituents': 'off',
      'sonarjs/prefer-read-only-props': 'off',
      'sonarjs/argument-type': 'off',
      // The TODO tracker is GitHub Issues; a TODO comment is a deliberate, visible marker.
      'sonarjs/todo-tag': 'off',
      // Cognitive complexity is an advisory metric (eslint.advisory.config.js).
      'sonarjs/cognitive-complexity': 'off',
    },
  },

  // TypeScript: type-aware rules over the whole program, resolved by the project service.
  {
    files: TS,
    extends: [tseslint.configs.strictTypeChecked, tseslint.configs.stylisticTypeChecked],
    languageOptions: {
      parserOptions: {
        projectService: true,
        tsconfigRootDir: fileURLToPath(new URL('.', import.meta.url)),
      },
    },
    rules: {
      '@typescript-eslint/no-explicit-any': 'error',
      '@typescript-eslint/no-non-null-assertion': 'error',
      '@typescript-eslint/no-unsafe-type-assertion': 'error',
      '@typescript-eslint/strict-boolean-expressions': [
        'error',
        { allowNullableBoolean: true, allowNullableString: false, allowNumber: false },
      ],
      '@typescript-eslint/switch-exhaustiveness-check': [
        'error',
        { considerDefaultExhaustiveForUnions: true, requireDefaultForNonUnion: true },
      ],
      '@typescript-eslint/consistent-type-imports': ['error', { fixStyle: 'inline-type-imports' }],
      '@typescript-eslint/consistent-type-exports': [
        'error',
        { fixMixedExportsWithInlineTypeSpecifier: true },
      ],
      '@typescript-eslint/no-import-type-side-effects': 'error',
      '@typescript-eslint/explicit-module-boundary-types': 'error',
      '@typescript-eslint/only-throw-error': 'error',
      '@typescript-eslint/prefer-nullish-coalescing': 'error',
      '@typescript-eslint/prefer-optional-chain': 'error',
      '@typescript-eslint/require-await': 'error',
      '@typescript-eslint/await-thenable': 'error',
      '@typescript-eslint/no-for-in-array': 'error',
      '@typescript-eslint/no-floating-promises': 'error',
      '@typescript-eslint/no-misused-promises': 'error',
      '@typescript-eslint/return-await': ['error', 'in-try-catch'],
      '@typescript-eslint/no-shadow': 'error',
      '@typescript-eslint/prefer-readonly': 'error',
      '@typescript-eslint/no-unused-vars': [
        'error',
        { argsIgnorePattern: '^_', varsIgnorePattern: '^_', caughtErrors: 'all' },
      ],
      '@typescript-eslint/ban-ts-comment': [
        'error',
        {
          'ts-expect-error': 'allow-with-description',
          'ts-ignore': true,
          'ts-nocheck': true,
          'ts-check': false,
          minimumDescriptionLength: 10,
        },
      ],
      '@typescript-eslint/naming-convention': [
        'error',
        { selector: 'typeLike', format: ['PascalCase'] },
        { selector: 'typeParameter', format: ['PascalCase'] },
      ],
      // Numbers and booleans in template literals are fine and common in UI text.
      '@typescript-eslint/restrict-template-expressions': [
        'error',
        { allowNumber: true, allowBoolean: true },
      ],
      // `type` aliases and interfaces are both used; Google's guide prefers interfaces for
      // objects, but forcing a rewrite brings no safety. Left to judgement.
      '@typescript-eslint/consistent-type-definitions': 'off',
      'no-shadow': 'off',
      // `onClick={() => setOpen(false)}` is the React idiom; void-returning shorthand is fine.
      '@typescript-eslint/no-confusing-void-expression': ['error', { ignoreArrowShorthand: true }],
    },
  },

  // Node.js code: the server, scripts and config files.
  {
    files: [
      'server/**/*.ts',
      'scripts/**',
      '*.config.{js,ts}',
      'vite.config.ts',
      'vitest.config.ts',
    ],
    ...n.configs['flat/recommended-module'],
    languageOptions: { globals: globals.node },
    // The supported Node.js lines: package.json says >=22.20.0 (scripts/install.sh parses that
    // simple form); Node 23 is end-of-life and lacks stable path.matchesGlob, so lint for 22.20+
    // and 24.8+.
    settings: { node: { version: '^22.20.0 || >=24.8.0' } },
    rules: {
      ...n.configs['flat/recommended-module'].rules,
      'n/prefer-node-protocol': 'error',
      'n/no-process-env': 'error',
      // Enforced for the server below; scripts and config files run as processes of their own.
      'n/no-sync': 'off',
      'n/handle-callback-err': 'error',
      'n/no-path-concat': 'error',
      'n/prefer-promises/fs': 'error',
      'n/prefer-global/process': ['error', 'always'],
      'n/prefer-global/buffer': ['error', 'always'],
      // TypeScript resolves imports (bundler resolution, type-only imports); n's resolver does not
      // understand `.ts` sources imported without an extension. dependency-cruiser enforces resolution.
      'n/no-missing-import': 'off',
      // A private, unpublished app: dev-vs-runtime dependency rules are enforced by
      // dependency-cruiser and knip, which know which files ship.
      'n/no-unpublished-import': 'off',
      'n/no-extraneous-import': 'off',
    },
  },

  // Server code serves requests and runs agents on one event loop: no synchronous filesystem
  // calls, except at startup. Tests and test helpers set up fixtures synchronously.
  {
    files: ['server/**/*.ts'],
    ignores: [...TESTS, ...SERVER_STARTUP],
    rules: { 'n/no-sync': 'error' },
  },

  // Startup and command-line entry points may block and read the environment.
  {
    files: PROCESS_ENTRIES,
    rules: {
      'n/no-process-env': 'off',
      'n/no-process-exit': 'off',
    },
  },

  // Browser code.
  {
    files: ['web/**/*.{ts,tsx}'],
    plugins: { 'react-hooks': reactHooks },
    languageOptions: { globals: globals.browser },
    rules: {
      // The two Rules of Hooks are mandatory. The React Compiler readiness rules in
      // `recommended-latest` are advisory (eslint.advisory.config.js): the app does not use the
      // compiler, and the patterns they flag (latest-value refs read in render) are deliberate.
      'react-hooks/rules-of-hooks': 'error',
      'react-hooks/exhaustive-deps': 'error',
      // Browser code never runs under Node; the n plugin does not apply.
      'unicorn/prefer-global-this': 'off',
    },
  },

  // Tests and test helpers.
  {
    files: TESTS,
    plugins: { vitest },
    rules: {
      ...vitest.configs.recommended.rules,
      // Vitest's expect(value, message) prints the message on failure.
      'vitest/valid-expect': ['error', { maxArgs: 2 }],
      'vitest/expect-expect': [
        'error',
        { assertFunctionNames: ['expect', 'expect*', '**.expect*', 'assert*'] },
      ],
      // Test doubles implement async interfaces without awaiting anything.
      '@typescript-eslint/require-await': 'off',
      'sonarjs/no-hardcoded-ip': 'off',
      // The local server serves plain HTTP; tests assert on the URLs it prints.
      'sonarjs/no-clear-text-protocols': 'off',
      'sonarjs/publicly-writable-directories': 'off',
      'sonarjs/no-os-command-from-path': 'off',
      // Fixtures use repeated string literals by design (paths, SHAs).
      'sonarjs/no-duplicate-string': 'off',
      // Long describe blocks are normal in tests; the advisory function-length metric skips them.
      'sonarjs/no-nested-functions': 'off',
      // Tests declare `let tmp` and assign it in beforeEach; helpers live next to the tests that
      // use them; no-op callbacks (`() => {}`) are stubs.
      'unicorn/no-top-level-assignment-in-function': 'off',
      'unicorn/consistent-function-scoping': 'off',
      'unicorn/no-unnecessary-parameters': 'off',
      'unicorn/max-nested-calls': 'off',
      '@typescript-eslint/no-empty-function': 'off',
      // Test files export nothing; test helpers are typed by their callers.
      '@typescript-eslint/explicit-module-boundary-types': 'off',
    },
  },

  // Plain JavaScript (scripts, config): no type information.
  {
    files: ['**/*.{js,mjs,cjs}'],
    extends: [tseslint.configs.disableTypeChecked],
    languageOptions: { globals: globals.node },
  },

  // Declaration files carry names the tools that read them expect (vite-env.d.ts).
  {
    files: ['**/*.d.ts'],
    rules: { 'unicorn/filename-case': 'off' },
  },

  // Prettier owns formatting: this must stay last.
  prettier,
);
