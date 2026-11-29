# Remediation report

The outcome of the engineering overhaul planned in [REMEDIATION_PLAN.md](REMEDIATION_PLAN.md),
measured against [BASELINE.md](BASELINE.md). Branch `engineering-overhaul`, ten commits on top
of `architecture-deepening` (`1f503da`).

## Executive summary

review-boss started in good functional shape: 679 passing tests at 91% line coverage, clean
seams for every external command, and a careful security model. It had no automated enforcement
of any of it: no formatter, linter, CI, or dead-code, architecture or duplication checks; the
strict compiler options beyond `strict` were off (439 errors when turned on); 13 dependency
cycles; a 940-line `buildApp` holding every route; and casts or `any` wherever untrusted JSON
entered the process.

It now has one command, `npm run quality`, that checks formatting, TypeScript 7 with the strictest
practical options, a strict ESLint configuration with zero warnings, dead code, architecture
boundaries, duplication, 728 tests with enforced coverage thresholds, and the production build,
and a GitHub Actions workflow that runs it on every pull request together with a dependency
audit. All of it passes. The HTTP API, SSE events, database schema, CLI and UI are unchanged;
the only behavioural differences are for malformed input (below) and hung external commands,
which now time out.

## Before and after

| Metric                                | Before                                      | After                         | Change                                  |
| ------------------------------------- | ------------------------------------------- | ----------------------------- | --------------------------------------- |
| TypeScript errors (existing config)   | 0                                           | 0                             | –                                       |
| TypeScript errors (target strictness) | 439                                         | 0                             | −439                                    |
| ESLint violations (target config)     | 3,454 (5,502 before rule review)            | 0                             | −3,454                                  |
| Circular dependencies                 | 13                                          | 0                             | −13                                     |
| Architectural violations              | 2 (server → web; agents → composition root) | 0                             | −2                                      |
| Unused files                          | 0                                           | 0                             | –                                       |
| Unused exports                        | 30                                          | 0                             | −30                                     |
| Unused exported types                 | 12                                          | 0                             | −12 (see Exceptions)                    |
| Unused dependencies                   | 0                                           | 0                             | –                                       |
| Code duplication (source)             | 0.58% (0.35% before formatting)             | 0.53%                         | −0.05 pt                                |
| Source files (non-test)               | 97                                          | 110                           | +13 (route modules, `shared/`, helpers) |
| Source lines (non-test)               | 13,449 unformatted; 16,169 formatted        | 17,433                        | +1,264 vs formatted                     |
| Test files / tests                    | 71 / 679                                    | 75 / 728                      | +4 / +49                                |
| Statement coverage                    | 89.66%                                      | 89.66%                        | 0                                       |
| Branch coverage                       | 83.52%                                      | 83.83%                        | +0.31 pt                                |
| Function coverage                     | 89.62%                                      | 90.34%                        | +0.72 pt                                |
| Line coverage                         | 91.24%                                      | 91.30%                        | +0.06 pt                                |
| `npm audit` findings                  | 0                                           | 0                             | –                                       |
| Lint/compiler suppressions            | 2 (undocumented)                            | 29, each scoped and explained | see Exceptions                          |

Source lines grew mostly from explicit narrowing of untrusted data, explicit return types and the
split of `buildApp` into route modules.

### Advisory maintainability metrics

Functions and files over the targets (`npm run lint:advisory`, non-test code). "Before" is the
formatted original (commit `1beecfe`), so the line-based numbers are comparable.

| Metric (target)            | Before | After | After #47 (server + web) |
| -------------------------- | ------ | ----- | ------------------------ |
| Cyclomatic complexity (10) | 41     | 43    | 16 (0 + 16)              |
| Cognitive complexity (15)  | 17     | 19    | 4 (0 + 4)                |
| Function length (50 lines) | 60     | 71    | 53 (11 + 42)             |
| File length (300 lines)    | 13     | 13    | 2 (0 + 2)                |
| Nesting depth (3)          | 4      | 8     | 1 (0 + 1)                |
| Parameters (4)             | 15     | 15    | 9 (6 + 3)                |

"After" moved the wrong way, slightly: the guards that strict typing requires add branches and
lines to functions that were already near the limits. They are advisory by design (see
ENGINEERING_STANDARDS.md); splitting functions purely to satisfy the numbers was ruled out.

The last column is after #47; every row is at or below its baseline. On the server, the oversized
files were split where they had seams with names: `review/agentRuns.ts` into `storedRuns.ts`
(reading runs back), `runDriver.ts` (one run as it is driven), `reviewerRun.ts`,
`cartographerRun.ts` and `runNames.ts`; `review/cartographer.ts` into `diagram.ts` (the map contract
and its checks), `sessionDiagram.ts` and `expand.ts`; `agents/hcRunner.ts` into `hcRun.ts` (one
run), `hcClaude.ts` (the claude it starts) and `hcTerminal.ts`; `sessions.ts` gave PR mode to
`prSessions.ts` and worktree moves to `worktrees.ts`. The server findings left are on purpose: the
route registration functions in `server/routes/*.ts` (8), the composition root `buildApp` (51
lines), the `ghGitHub` adapter and the `fakeGitHub` test double (one object literal of methods
each), and six functions whose parameters are each a separate input (`planReanchor`, `openRepo`,
`localResolver`, `withBaseCheckout`, `saveExplanation`, `saveSessionDiagram`).

In the change map, `DiagramCanvas.tsx` (965 lines, one 438-line function) kept the React Flow
adapter; the node components and their handles moved to `diagramNodes.tsx` (with `KindIcon.tsx`),
the link tooltip to `EdgeTip.tsx`, the toolbar to `DetailControls.tsx`, the glide between levels
of detail to `useTween.ts`, the popovers to `diagramPopovers.ts` and re-framing to
`diagramFit.ts`. `SystemDiagram.tsx` gave the expansion to `diagramExpansion.tsx`, the user's
layout to `userLayout.ts` and the step progress to `DiagramSteps.tsx`, and its main function
became the progress messages, the bar above the canvas and the drawn map. `diagramGroups.ts`
(cognitive complexity 43 and 28, four of the five deep nestings) is one function per step,
with a group's card layout in `diagramBlock.ts`; `diagramLayout.ts` gave lane resolution to
`diagramLanes.ts` and runs ELK in named steps. Left on purpose: `DiagramCanvas` itself (about
300 lines: its memos and the React Flow element; the node list stays inline because handing its
callbacks, which read refs, to a function adds a React Compiler finding) and `diagramLayout.ts`
(332 lines; the tests import `arrange`, `dropTarget` and `layoutDiagram` from it, and the frame
code shares its types, so a further split would need a cycle or re-exports). The largest files
left are `DiagramCanvas.tsx` and `diagramLayout.ts`.

The rest of the web half split the session shell's components where they had parts with names.
`SessionView.tsx` (453 lines, a 315-line function) gave the side panels' state, widths and keys
to `sessionPanels.tsx`, the header to `SessionHeader.tsx`, the rail to `SessionRail.tsx` and the
drafts panel with its keys to `DraftsPanel.tsx`. `Drafts.tsx` (474) gave the parts every review
card is built from to `ReviewCard.tsx` and a draft's actions to `DraftControls.tsx`. `CodePane.tsx`
(421) gave one open file's view to `CodeFileView.tsx` and its code bar to small components.
`PostReview.tsx` (345, a 245-line function) keeps the phases of posting; the editable preview is
`ReviewPreviewForm.tsx`, with its text boxes in `MarkdownField.tsx`. `RerunAll.tsx` (311, 239
lines) gave the confirm to `RerunDialog.tsx` and its steps to `useRerunPhase`. `Settings.tsx`
gave text size and themes to `Appearance.tsx`, `PrPicker.tsx` its filters to `PrFilters.tsx`, and
`RebaseStatus` (cognitive complexity 23) its failed and finished states to components of their
own. A part that owns state only while it is shown (the preview form, the re-run confirm) now
holds that state itself instead of the parent resetting it on open.

The 42 web function-length findings left fall into five groups. Components whose function is one
JSX layout read top to bottom: `App` (and its `screen`), `SessionLayout`, `AgentSidebar` and
`AgentCard`, `AgentDetail` and `FindingItem`, `SessionCard`, `DraftMargin`, `DraftQueue` and
`DraftCard`, `CodePane`, `CodeFileView`, `DiffEditor`, `ReviewThreadView`, `ExplainPanel`,
`PostReview`, `PrList`, `SettingsButton` and `SystemDiagram`. Hooks that wrap one editor or
browser API: `useExplainWidget`, `useThreadZones`, `useReviewFocusState` (two findings each),
`useResizableWidth`. The change map's own: `DiagramCanvas` (two), `visibleMap`, `compactMap`, and
three parts this stage split out that are still a little over (`ComponentNode` 57 lines,
`EdgeTip` 54, `useTween` 54). And the parts of posting and re-running this stage made, kept
whole because each owns one piece of state from start to end: `useRerunPhase` (92),
`RerunDialog` (71) and `ReviewPreviewForm` (59). Not looked at in this stage, and left for a
later one: `RepoFolders` (92) in `Settings.tsx`, `ExportReview` (91) in `LocalSession.tsx`,
`FindingBadges` (87), `LocalPicker` (82) in `RepoStart.tsx` and `OpenInTerminal` (62). Three
functions take parameters that are each a separate input (`useDraftLines`, `useContentWidget`,
`explain`).

## Architectural changes

- **`server/routes/`**: `buildApp` is now the composition root only (90 lines). Each feature's
  HTTP routes live in their own module, registered with a `RouteContext`. Routes were moved, not
  rewritten.
- **`server/session.ts`**: the session record and its pure helpers, out of the session store.
  This broke all eight server cycles: rebase, local sessions, agent runs, the plan and the context
  had been importing the store to name its type.
- **`shared/`**: pure code for both runtimes (the theme list, error helpers). The server no longer
  imports browser code.
- **Web cycles**: `web/draftQueue.ts` (the draft queue's data and order, out of the components in
  `Drafts.tsx`), the code-view types moved to `reviewFocus.tsx`, and `web/agentStatus.ts` (shared
  by the agent rail and the detail drawer).
- **Boundaries are executable**: `.dependency-cruiser.cjs` enforces the ten rules in
  ARCHITECTURE.md.
- **Not done, deliberately**: a move to `src/modules/<feature>/{domain,application,…}`. See
  ARCHITECTURE.md for why it does not fit an application of this size.

## Tooling introduced

| Tool                                                                                                                                                                                                              | Purpose                                                   | Configuration                                                         | Run                                     |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------- | --------------------------------------------------------------------- | --------------------------------------- |
| Prettier 3                                                                                                                                                                                                        | formatting                                                | `.prettierrc`, `.prettierignore`, `.editorconfig`                     | `npm run format[:check]`                |
| ESLint 10 + typescript-eslint 8 (`strictTypeChecked`, `stylisticTypeChecked`, project service), Unicorn, SonarJS, `n`, security, React Hooks, Vitest, eslint-comments, simple-import-sort, eslint-config-prettier | correctness and conventions                               | `eslint.config.js` (mandatory), `eslint.advisory.config.js` (metrics) | `npm run lint`, `npm run lint:advisory` |
| TypeScript 7 (`typescript7`) + TypeScript 6 API (`typescript` alias)                                                                                                                                              | type checking; the API for tools                          | `tsconfig.json`                                                       | `npm run typecheck`                     |
| knip 6                                                                                                                                                                                                            | unused files, exports, dependencies                       | `knip.json`                                                           | `npm run deadcode`                      |
| dependency-cruiser 18                                                                                                                                                                                             | cycles, boundaries, unresolvable and dev-only imports     | `.dependency-cruiser.cjs`                                             | `npm run architecture[:graph\|:report]` |
| jscpd 5                                                                                                                                                                                                           | duplication, ≤ 3%                                         | `.jscpd.json`                                                         | `npm run duplication`                   |
| @vitest/coverage-v8                                                                                                                                                                                               | coverage with thresholds                                  | `vitest.config.ts`                                                    | `npm run test:coverage`                 |
| GitHub Actions                                                                                                                                                                                                    | the gate on PRs and main (Node 22.20 and 26), `npm audit` | `.github/workflows/quality.yml`                                       | on push / PR                            |

`.nvmrc` pins Node 26 for development; `package.json` `engines` is now `>=22.20.0`, the first
22.x release where `path.matchesGlob` (used by the large-PR exclusions) is stable. It used to claim
22.12, which the code did not actually support without warnings.

Every rule turned off in `eslint.config.js` has its reason beside it. The main groups:
renaming-only Unicorn rules; rules whose fixes are not behaviour-preserving
(`prefer-then-catch`, `prefer-early-return`); rules requiring library features beyond ES2023;
`security/detect-object-injection` and `detect-non-literal-fs-filename` (they flag every typed
lookup and every computed path; the real controls are listed in ARCHITECTURE.md); and the React
Compiler readiness rules, which are advisory. `n/no-sync` started advisory and is now mandatory
for `server/**` (#47, see below).

## Behavioural preservation

- The existing 679 tests were the safety net. They ran after every step. No test was deleted, no
  assertion weakened and no expected value changed (one cost assertion was kept exact after a
  lint rule pushed towards `toBeCloseTo`).
- Each refactoring commit was verified with `tsc`, the full suite and `vite build`.
- The Monaco smoke test (`npm run smoke:monaco`, headless Chromium) passed after the UI
  remediation.
- The real server was started against a temporary home, and a local review session on this
  repository was exercised end to end over HTTP: repo open, local bases, snapshot session
  creation, file list, diff, path-traversal rejection, a draft, Markdown export, size, config,
  close-check, close, and the PR-only guard. The user's checkout was verified untouched.
- Each remediation agent reported every place where behaviour could differ. All are confined to
  malformed input:
  - **Malformed `gh` output** now fails with "Unexpected output from gh: …" instead of passing
    undefined fields along.
  - **Malformed claude/hc output** that used to crash a stream handler is now refused or ignored.
    The agent startup checks also refuse a `tools` field that is not a list (fail closed).
  - **Missing rows or entries** that could only be absent through a bug now throw a clear Error
    where the code previously crashed with a TypeError.
  - **localStorage values** of the wrong type are dropped instead of being used.
- One regression introduced during remediation was caught in review and fixed before commit: a
  dropped `init` parameter in `web/api.ts` that would have disabled cancelling a diagram expand.

## Security review

Reviewed against the OWASP Node.js cheat sheet items listed in the mission.

| Area                       | Finding                                                                                                                                                                                               |
| -------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Command injection          | All commands go through `execFile`/`spawn` with argument arrays, no shell.                                                                                                                            |
| Path traversal             | Paths from requests are checked by `isSafeRepoPath`; file contents are read from git objects at the head SHA, not the filesystem; repos must be under the configured roots.                           |
| SQL injection              | All queries use better-sqlite3 prepared statements with parameters.                                                                                                                                   |
| Unvalidated input          | Fastify schemas on every route; agent output validated with ajv; external JSON now parsed to `unknown` and narrowed.                                                                                  |
| Unsafe regular expressions | Two findings in `web/ReviewThreadView.tsx` and one in `web/Markdown.tsx` are bounded by a single comment body or code span (documented suppressions); the theme parser regex was rewritten as linear. |
| Missing timeouts           | **Fixed**: external commands are killed after 10 minutes (`server/exec.ts`). Agent runs already had per-agent timeouts.                                                                               |
| Unhandled rejections       | `no-floating-promises` / `no-misused-promises` now enforced; every background chain handles rejection.                                                                                                |
| Secrets                    | None in the repository; no credentials needed by the tests or CI.                                                                                                                                     |
| Dependencies               | `npm audit`: 0 vulnerabilities, before and after.                                                                                                                                                     |
| Authentication             | None, by design (single-user tool, documented in the README with `--host 127.0.0.1` advice). Unchanged.                                                                                               |

No critical or high-severity findings are open.

## Verification evidence

Final run on the committed tree (Node 26.12.1, npm 11.20.0):

```
$ npm run quality        # exit 0
prettier --check .                 All matched files use Prettier code style
tsc                                0 errors
eslint . --max-warnings 0          0 problems
knip                               no issues
depcruise server web shared scripts  ✔ no dependency violations found (210 modules, 850 dependencies)
jscpd server web shared scripts    12 clones, 97 lines (0.53%)
vitest run --coverage              75 files, 728 tests passed
                                   Statements 89.66% · Branches 83.83% · Functions 90.34% · Lines 91.30%
vite build                         built in 1.34 s

$ npm audit                        found 0 vulnerabilities
$ node scripts/smokeMonaco.mjs     ok navy · ok paper
```

CI on the pull request (`.github/workflows/quality.yml`): **Quality gate (Node 22.20.0) pass,
Quality gate (Node 26) pass, Dependency audit pass.** Its first runs found two problems on Node 22
that local runs on Node 26 could not:

- **`npm ci` failed** under npm 10 (bundled with Node 22) because the TypeScript 7 alias was named
  `@typescript/native`, the name of an optional peer of typescript-estree. It is now `typescript7`.
- **One test already failed on Node 22 before this work** (at `1f503da`): "cancels the agent when
  the client goes away". The cancellation works; Node 22's `fetch` keeps the socket open after an
  abort, so the test's `app.close()` waited. The test now drops the connection with `node:http`,
  as a browser does. The full suite was also run locally on Node 22.20: 728/728.

## Exceptions and residual risks

The follow-up in [#47](https://github.com/froogle/review-boss/issues/47) is done: what is listed
below stays on purpose.

**Suppressions (17, each one line or one declaration, each with a reason):**

The 6 casts of validated agent output are gone (#47; the issue counted 7, but `agentRuns.ts`
had three, not four): `AgentSpec<T>` carries its output type, and its `readOutput` reads output
that matched the schema with a typed guard for `T` written next to the schema (built from the
guards in `server/json.ts`, so the compiler checks one guard per property of `T`) plus the checks
JSON Schema can't express. The runners yield the result already typed, so nothing re-checks or
casts it. Splitting `AgentRuns.drive` for that made one of the post-`await` checks below a real
check, so its suppression went too.

Five more went the same way (#47): `AgentRuns` reads its stop state through its
`AbortController` (`isStopped()`), so the other two post-`await` checks are runtime reads; the gh
adapter narrows every field of a review comment instead of casting the page; and the drafts
queue and session view find a draft's card by its `dataset` (`draftCardIn`) instead of building
a CSS selector. The four bounded regular expressions stay: `FILE_REF` is built from the language
list by design, and a hand-written parser for the others would be harder to read than the
regexes whose exact matching defines what is shown.

- **Stored or server JSON** (2 blocks): `readStoredJson` (`server/json.ts`) and `parseApiJson`
  (`web/api.ts`), the documented typed reads of JSON the app or its own server wrote.
- **Bounded regular expressions** (4): `web/Markdown.tsx` (×2), `web/ReviewThreadView.tsx` (×2).
- **Browser globals Monaco and the smoke page require** (2): `web/DiffEditor.tsx`,
  `web/smoke/monaco.tsx`.
- **Lazily created page-wide singletons** (2): `web/diagramLayout.ts`, `web/diffTheme.ts`.
- **Kept call shapes** (2): `web/api.ts` `(url, body, init)`; `server/testing/fixtures.ts`
  positional fixture arguments.
- **Other** (5): `server/settings.ts` echoes the sent value in an error, as before;
  `web/RerunAll.tsx` and `web/CodeReview.test.tsx` deliberate effect dependencies (both
  pre-existing, now explained); `web/testing/fakeEventSource.ts` a static reset by tests;
  `server/agents/hcRunner.test.ts` a regexp built from the test's temp dir.

**Other residual items:**

- **Agent output types**: each output type has a JSON Schema (what the agent is given and ajv
  checks, with its error messages) and a typed guard next to it, so the two are written twice.
  ajv's `JSONSchemaType<T>` would tie them at compile time (the explain schema uses it), but the
  other schemas have optional fields, which it accepts only with `nullable: true`, and that would
  change the schema the agents are given.
- **Exported types**: knip accepts exported types that only appear in their module's exported
  signatures (`ignoreExportsUsedInFile` for types). They document the module interface.
- **Synchronous fs in request paths, removed (#47)**: the 38 calls the advisory lint reported are
  now `node:fs/promises`, with async followed out through the callers (`getSession`,
  `listOpenSessions`, `SessionStore.create`/`rebase`, `updateSettings`, `listRepos`/`openRepo`,
  `SessionLog`, the trust ledger). Order is kept where the sync code relied on running in one go:
  `~/.claude.json` snapshots and give-backs, and session-log polls, go through `serialQueue` one
  at a time, and hc events are handled in arrival order. `n/no-sync` moved from
  `eslint.advisory.config.js` into the mandatory `eslint.config.js` for `server/**`; tests and
  the startup files `server/main.ts` and `server/db.ts` (`openDb`'s `mkdirSync`, commented) are
  exempt by path. Count now: 0 outside startup. Two failure paths differ: a run whose run dir
  cannot be created now fails with that error instead of `start` throwing, and an unreadable
  session log fails the run instead of throwing out of a timer.
- **React Compiler readiness**: 52 advisory findings, mostly latest-value refs in
  `web/DiagramCanvas.tsx` (59 before #47; the popover callbacks no longer lose their
  memoization once they live in their own hook). Address before adopting the React Compiler.
- **Coverage gaps**: Monaco-dependent modules (`DiffEditor`, `threadZones`, `explainWidget`,
  `draftLines`, `diffTheme`) cannot run in jsdom and are covered by the browser smoke test
  instead. `server/main.ts` (process startup) is covered by the live start check only.
- **Duplicated knowledge, removed (#47)**: the stream-json content blocks and per-message usage
  that `server/agents/cliRunner.ts` and `sessionLog.ts` both narrowed are read by one module,
  `server/agents/claudeMessages.ts`; the init and startup checks stay in their backends. The
  diagram fixtures (with their `NodeKind` check), `withId` and the React Flow globals stub live
  once in `web/testing/diagramFixtures.ts` and `web/testing/reactFlowGlobals.ts`. jscpd still
  reports 12 clones and 97 lines: both copies were below its threshold.
- **TypeScript toolchain alias**: drop the TypeScript 6 alias once typescript-eslint supports
  the TypeScript 7 API.
- **No git hooks**, by decision: CI runs the gate, and `npm run quality` is the local equivalent.

## Future engineering workflow

- Start from `AGENTS.md` (also loaded through `CLAUDE.md`): it points to the architecture and
  standards documents, and states that work is done when `npm run quality` passes.
- Put code where ARCHITECTURE.md says; if dependency-cruiser objects, move the shared piece down
  rather than adding an exception.
- Fix lint and type errors in the code. A suppression needs a rule name, the smallest scope and a
  reason, and should be expected to be challenged in review.
- Add tests with every behaviour change, and raise the coverage thresholds as coverage rises.
- Run `npm run lint:advisory` when touching the large files above, and leave them smaller than
  you found them.
