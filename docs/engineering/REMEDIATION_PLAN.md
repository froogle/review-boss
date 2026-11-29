# Remediation plan

The plan for the engineering overhaul that starts from [BASELINE.md](BASELINE.md). The overriding
constraint is that the app keeps working exactly as before: the HTTP API, SSE events, CLI flags,
environment variables, `.pr-review/` format and SQLite schema do not change.

## Sequence

Each step ends with `tsc`, the full test suite and `vite build` passing.

1. **Tooling, no source changes.** Install Prettier, ESLint (flat config), knip,
   dependency-cruiser, jscpd and v8 coverage; add their configs and package scripts; record this
   baseline.
2. **Mechanical formatting.** `prettier --write .` in a commit of its own, so later diffs show
   only real changes.
3. **Safe autofixes.** `eslint --fix` for import order, type-only imports and other fixes that
   do not change behaviour.
4. **Compiler strictness.** Turn on the strict flags in `tsconfig.json` and fix the 439 errors in
   the code: guard index access where a value can be missing, model optional properties
   precisely, and replace casts at JSON boundaries with validation.
5. **Lint remediation.** Fix the remaining findings in source, then tests (typed `inject`
   responses instead of `any`, no non-null assertions).
6. **Architecture.** Break the 13 cycles and the 2 boundary violations, move code both runtimes
   need into `shared/`, split `server/app.ts` into route modules, and encode the boundaries in
   `.dependency-cruiser.cjs`.
7. **Dead code.** Investigate and resolve every knip finding.
8. **Security and robustness.** Timeouts for external commands, validation of environment
   configuration at startup, review of path handling and JSON parsing.
9. **Quality gate and CI.** `npm run quality`, coverage thresholds at or above the baseline, a
   GitHub Actions workflow, `.nvmrc`.
10. **Documentation.** ARCHITECTURE.md, ENGINEERING_STANDARDS.md, AGENTS.md / CLAUDE.md,
    README, REMEDIATION_REPORT.md.

## Architectural decisions

- **Keep `server/` and `web/` as the top-level split.** They are two runtimes (a Node process
  and a browser bundle) with one typed seam between them (`web/api.ts`, type-only). Inside
  `server/` the existing feature folders (`agents/`, `review/`) stay. A wholesale move to
  `src/modules/<feature>/{domain,application,infrastructure}` would touch every file and every
  README reference for no gain in a 13k-line app, and would bury real fixes in a rename diff.
- **Add `shared/`** for pure code both runtimes use (the theme list), fixing the server's
  dependency on `web/`.
- **Split routes out of `server/app.ts`** into Fastify route modules by feature. `buildApp`
  stays the composition root.
- **Break cycles by moving shared types down**, not by adding abstraction layers.

## Tooling decisions

- **TypeScript 6 API with the TypeScript 7 compiler.** typescript-eslint, knip and
  dependency-cruiser need the TypeScript JavaScript API, which TypeScript 7.0 does not ship
  (Microsoft plans a new API for 7.1). Following the side-by-side setup the TypeScript team
  provides: `typescript` is an npm alias of `@typescript/typescript6` (the 6.0 API, plus a
  `tsc6` binary), and `typescript7` is an alias of `typescript@7`, whose `tsc` stays the
  compiler for `npm run typecheck`. Both compilers give the same result on this code.
- **ajv, not Zod.** The project already validates agent output and repo config with JSON Schema
  through ajv; a second validation library would duplicate it.
- **ESLint plugins:** the required set, plus `eslint-plugin-react-hooks` (the Rules of Hooks),
  `@vitest/eslint-plugin` (test mistakes), `@eslint-community/eslint-plugin-eslint-comments`
  (suppression policy) and `eslint-plugin-simple-import-sort` (import order). No
  `eslint-plugin-import-x`: dependency-cruiser already covers resolution and cycles.
- **Mandatory vs advisory.** Correctness rules fail `npm run lint`. Size and complexity metrics,
  `n/no-sync` and the React Compiler readiness rules are in `eslint.advisory.config.js`
  (`npm run lint:advisory`), which never fails the build. (Later, #47 made `n/no-sync` mandatory
  for `server/**`, startup files exempt.)
- **No git hooks.** CI runs the gate. A pre-commit hook would add a dependency and a slow
  type-aware lint to every commit; `npm run quality` is the local equivalent.

## Risks

| Risk                                                                       | Mitigation                                                                                                                   |
| -------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| Strictness fixes change runtime behaviour (a guard that now returns early) | Each guard keeps the old behaviour for valid data; the 679 HTTP-level and UI tests run after every step.                     |
| React components rewritten for lint rules behave differently               | React Compiler rules are advisory; component changes stay local; UI tests cover the flows.                                   |
| Moving files breaks lazy imports, workers or the `bin/` launcher           | Production build and launcher paths verified after moves; Vite `?worker` and `React.lazy` paths checked.                     |
| The TypeScript 6 / 7 alias setup confuses editors                          | `.vscode/settings.json` points the editor at the 6.0 API for language features; the documented `npm run typecheck` uses 7.0. |
| A command timeout kills a legitimately slow `git fetch`                    | Generous default (10 minutes), only as protection against hangs.                                                             |
