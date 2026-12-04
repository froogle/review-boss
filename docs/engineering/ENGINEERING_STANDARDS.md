# Engineering standards

The rules for changing review-boss. They are enforced by `npm run quality` wherever a tool can
check them; the rest are for review. [ARCHITECTURE.md](ARCHITECTURE.md) explains where code
belongs, [STYLING.md](STYLING.md) covers UI styling, and the Conventions section of
[CONTRIBUTING.md](../../CONTRIBUTING.md) covers migrations and the `Exec` seam.

## Definition of done

A change is done when:

1. `npm run quality` passes (formatting, types, lint, dead code, architecture, duplication,
   tests with coverage thresholds, production build).
2. New behaviour has tests that would fail without it; a fixed bug has a test that reproduced it.
3. The README, CONTRIBUTING.md, ARCHITECTURE.md, MODULES.md, STYLING.md or GLOSSARY.md say what
   changed if they described it.
4. No suppression was added without a reason (see below).

## TypeScript

The compiler runs with `strict` plus `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes`,
`noPropertyAccessFromIndexSignature`, `noImplicitOverride`, `noImplicitReturns`,
`noFallthroughCasesInSwitch`, `noUnusedLocals`, `noUnusedParameters`, `verbatimModuleSyntax`,
`isolatedModules` and `noUncheckedSideEffectImports`. These settings are never relaxed to make
code compile.

- **No `any`.** Use the precise type, a generic that carries real information, or `unknown`
  followed by narrowing.
- **No non-null assertions (`x!`).** Handle the missing case. When a value is missing only if
  the program has a bug, say so: `if (!x) throw new Error('…')`, or restructure so the type
  already excludes it (iterate entries instead of indexing, destructure with a check, `.at()` with
  a guard).
- **No type assertions (`as T`) that narrow.** Validate instead. `as const` and assertions that
  widen are fine. Test fixtures build values with typed factories, not `{ … } as Draft`.
- **Indexing can miss.** `arr[i]` and `record[key]` are `T | undefined`; handle `undefined`
  where it can happen, and restructure (e.g. `for (const [i, x] of arr.entries())`) where it
  cannot.
- **Optional means absent.** With `exactOptionalPropertyTypes`, `{ a?: string }` does not accept
  `{ a: undefined }`. Omit the key (`...(a === undefined ? {} : { a })`) or declare
  `a?: string | undefined` when callers genuinely pass `undefined`. Use `null` for "known to be
  empty" values that are stored or sent (SQLite rows, the JSON API), `undefined` for "not given".
- **Index signatures use brackets:** `env['HOME']`, not `env.HOME`, so a lookup that can miss
  looks like one. Prefer a typed interface over an index signature when the keys are known.
- **Model states explicitly.** Discriminated unions (`{ ok: true; config } | { ok: false; error }`)
  over flags plus optional fields; `switch` over a union handles every member
  (`switch-exhaustiveness-check`).
- **Exported functions declare their return type** (`explicit-module-boundary-types`). React
  components return `ReactNode` (or `JSX.Element` when they always render).
- **Type-only imports** use `import type` / inline `type` specifiers.
- **Booleans in conditions** (`strict-boolean-expressions`): numbers and nullable strings are
  compared explicitly (`list.length > 0`, `name !== undefined && name !== ''`, `name ?? ''`).

### JSON and other untrusted data

Validate data where it enters the process; trust it after that.

| Source                                                              | How to read it                                                                           |
| ------------------------------------------------------------------- | ---------------------------------------------------------------------------------------- |
| HTTP request bodies, params, query                                  | Fastify JSON schema on the route                                                         |
| Agent output (`findings.json`, stream-json `structured_output`)     | ajv against `AgentSpec.outputSchema`, then the typed guard in `AgentSpec.readOutput`     |
| `.pr-review/config.json`                                            | ajv (`server/review/config.ts`)                                                          |
| `gh`, `hc`, `claude` output, claude's session log, `~/.claude.json` | `parseJson` / `parseJsonObject` (`server/json.ts`) then narrow the fields used           |
| localStorage, SSE / API responses in the browser                    | the browser's API client (`web/api.ts`) for API data; parse-then-narrow for localStorage |
| JSON the app wrote itself (SQLite columns, its run files)           | `readStoredJson<T>` (`server/json.ts`): the one sanctioned unchecked cast                |

`catch (e)` variables are `unknown`: use `errorMessage(e)` (`shared/errors.ts`) for the
message, `errorCode(e)` for a Node error's `code` (`'ENOENT'`), `e instanceof SomeError` to tell
cases apart; never `(e as Error)`.

## Node.js

- Built-in modules are imported with the `node:` prefix.
- External commands go through an `Exec` / `SpawnAgent` / `SpawnDetached` passed in as a
  dependency (`server/exec.ts`), never `child_process` directly, so tests can substitute them.
  Arguments are passed as an array (no shell).
- `process.env` is read only in `server/main.ts` (and scripts); everything else receives
  configuration as parameters. The clock (`now`) and the home directory are parameters too.
- Every promise is awaited, returned, or explicitly handled (`no-floating-promises`). Background
  work is started with `void task().catch(handle)` or `.then(ok, fail)`, never left dangling.
- Asynchronous fs (`node:fs/promises`) in the server. Synchronous fs is allowed only at process
  startup (`server/main.ts`, `server/db.ts`, exempt by path in `eslint.config.js`), in scripts and
  in tests; `n/no-sync` enforces this in `npm run lint`. Where async reads or writes of one file
  must not overlap (a session log read by offset, `~/.claude.json`), run them through
  `serialQueue` (`server/agents/serialQueue.ts`).

## Naming and files

- Files: `PascalCase.tsx` for React components, `camelCase.ts` for everything else.
  Tests sit beside the code as `<name>.test.ts(x)`; shared test doubles in `server/testing/` and
  `web/testing/`.
- Types and interfaces `PascalCase`; values and functions `camelCase`; module-level constants
  that are fixed configuration `UPPER_SNAKE_CASE`.
- Use the vocabulary in `GLOSSARY.md` (session, draft, finding, run, reviewer, Cartographer, …).
- No `utils`, `helpers` or `common` modules. A function lives with the feature that owns it; code
  shared by the server and the browser lives in `shared/`.

## Errors

- Throw `Error` objects (or a small subclass when a caller needs to tell the case apart, like
  `RebaseConflict` or `BadPrRef`); keep the original as `cause` when wrapping.
- Expected failures that callers handle (bad input, a conflict, a missing PR) are subclasses
  mapped to 4xx in the route; anything else propagates to Fastify, which logs it and answers 500.
- Agent failures end the run with an `error` status and message; they never throw into the
  request that started the run.
- Never swallow an error silently. An intentionally ignored failure (best-effort cleanup) has a
  comment saying why.
- Messages sent to the browser are about the user's action; they do not include stack traces.

## Tests

- Vitest. Server tests (`server/**/*.test.ts`, node) go through HTTP with `buildApp(...).inject`
  against a temp `home` and real git fixtures (`server/testing/fixtures.ts`), with fakes for
  `claude`, `gh` and `hc`. UI tests (`web/**/*.test.tsx`, jsdom) stub `fetch`. Script tests
  (`scripts/**/*.test.ts`, node) run a shell script as a subprocess in a temp clone, with stub
  commands on `PATH` and their own `HOME`, so they never act on the real checkout. The Vite
  config tests (`scripts/vite*.test.ts`) instead run Vite in-process with the app's own config.
- Read inject responses with the server's own type: `res.json<Session>()`, or
  `res.json<unknown>()` when the value only goes to `expect`.
- Test behaviour through public interfaces, not private helpers. A test that needs to reach
  inside a module suggests a missing seam.
- No real network, credentials or user configuration. Temp directories are removed in
  `afterEach`.
- Coverage thresholds in `vitest.config.ts` are a floor and only go up.

## Dependencies

A new dependency must do something the platform and the existing dependencies cannot, be
maintained, and be added to the right section (`dependencies` only for what the server or the
bundle runs). Check `npm run deadcode` and `npm run audit:security` after adding one. Prefer the
Node.js standard library (`fetch`, `AbortSignal.timeout`, `fs/promises`, `util.parseArgs`) over a
package.

The TypeScript toolchain is unusual: `typescript` is an alias of `@typescript/typescript6` (the
6.0 compiler API that typescript-eslint, knip and dependency-cruiser need), and
`typescript7` an alias of TypeScript 7, whose `tsc` runs `npm run typecheck`. Upgrade
them together; drop the alias once typescript-eslint supports the TypeScript 7 API. The alias is deliberately not
named `@typescript/native`: typescript-estree declares an optional peer of that name, which
npm 10 (bundled with Node 22) then tries to satisfy with a TypeScript 7.1 dev build.

`monaco-editor` 0.58.0 depends on dompurify 3.4.17 (advisories GHSA-hrxw-jjj6-2g2j, high, and
GHSA-qm7q-q8h9-jg8q, moderate) in two ways, and both are replaced:

- `overrides` in package.json forces the npm `dompurify` to `^3.5.0`. This is what
  `npm run audit:security` checks.
- monaco also vendors its own copy (`esm/vs/base/browser/dompurify/dompurify.js`), which is the
  one the UI would run. The `use-npm-dompurify` plugin in vite.config.ts makes monaco's import
  of that copy load the npm `dompurify` instead, in the build (`plugins`) and in `npm run dev`
  (the dependency optimizer's `rolldownOptions.plugins`). `scripts/viteConfig.test.ts` (build)
  and `scripts/viteDevDompurify.test.ts` (dev pre-bundle) fail if either stops applying.
  Because the plugin loads it, `dompurify` is also a direct dependency, at the same `^3.5.0`.

Drop all three (the override, the plugin and the direct dependency) once `monaco-editor` vendors
DOMPurify 3.5.0 or later. `npm run smoke:monaco` checks the editors after either change.

## Security

The security model is in the README. In code:

- Agents get an explicit tool allowlist, `dontAsk` permissions and Claude Code's sandbox
  (`server/agents/reviewerPolicy.ts`); never add a bypass mode.
- Rules, prompts and config are read from the PR's **base** commit.
- Paths from requests are checked with `isSafeRepoPath` before they reach git or the filesystem.
- PR text, code and agent output are untrusted: prompts fence them, the UI renders them with
  `<Markdown>` (no raw HTML, no images).
- Secrets never go in the repository, logs or agent prompts.

## Linting and formatting

- Prettier formats everything (`npm run format`); ESLint does not check formatting.
- `npm run lint` is the mandatory gate and allows no warnings. Its rules are in `eslint.config.js`;
  every rule turned off there carries the reason next to it.
- `npm run lint:advisory` adds maintainability metrics (cognitive complexity 15, cyclomatic
  complexity 10, 50-line functions, 300-line files, nesting depth 3, 4 parameters) and the React
  Compiler readiness rules. Findings are prompts to look, not
  failures; don't add helpers or parameter objects only to satisfy a number. The current counts,
  and the findings left on purpose, are in REMEDIATION_REPORT.md; a change should not raise them.
  A split that pays its way leaves parts named after what they do (a component, a hook, a step).

## Suppressions

A suppression is a last resort, and must be:

- **Narrow**: `eslint-disable-next-line <rule>` for one line, or a `disable`/`enable` pair around
  one declaration; never a whole file, never without a rule name.
- **Explained**: `-- reason` after the directive (enforced by `eslint-comments/require-description`).
- **Live**: unused directives fail the lint (`reportUnusedDisableDirectives`).

`@ts-ignore` and `@ts-nocheck` are banned; `@ts-expect-error` needs a description. Current
suppressions are listed in REMEDIATION_REPORT.md.

## Architecture rules

Enforced by dependency-cruiser (`npm run architecture`, `.dependency-cruiser.cjs`): no cycles,
no unresolvable imports, no orphans, production code never imports tests or dev dependencies,
`shared/` imports neither runtime, the server never imports `web/`, `web/` reaches the server
only through type-only imports in `web/api.ts`, `server/agents/` stays below the review
features, and only `server/app.ts` imports route modules. See ARCHITECTURE.md for adding a module.
