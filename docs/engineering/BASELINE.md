# Engineering baseline

Measured on 2026-11-28 at commit `1f503da` (branch `architecture-deepening`, PR #44), before any
change made by the engineering overhaul. Every number below comes from a command that was run;
"not measured" means no measurement existed.

## What the application is

review-boss is a single-user local web app for reviewing GitHub pull requests (or uncommitted
local work) with a team of Claude reviewer agents. A Fastify server (run with `tsx`, no build
step) manages review sessions in git worktrees, runs agents through the `claude` CLI (headless
`claude -p`, or interactive in herdr-core terminals), persists everything in SQLite, and serves a
React + Vite single-page UI. Nothing is posted to GitHub until the user previews and confirms.

| Aspect                | Finding                                                                                                                                                                                                                                                                 |
| --------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Runtime               | Node.js `>=22.12.0` (`engines`); developed on Node 26.12.1. No `.nvmrc`.                                                                                                                                                                                                |
| Package manager       | npm 11, `package-lock.json` v3, `allowScripts` for `better-sqlite3` and `esbuild`. Single package, no workspaces.                                                                                                                                                       |
| TypeScript            | 7.0.2 (native compiler), `strict: true`, `noEmit`, `moduleResolution: Bundler`, `target: ES2023`. No other strictness flags. `scripts/` not type-checked.                                                                                                               |
| Modules               | ESM throughout (`"type": "module"`).                                                                                                                                                                                                                                    |
| Server                | Fastify 5, better-sqlite3, ajv (JSON schema validation of agent output and repo config), `@fastify/static`.                                                                                                                                                             |
| Web                   | React 19, Vite 8, Monaco, React Flow (`@xyflow/react`), ELK layout, react-markdown.                                                                                                                                                                                     |
| Entry points          | `server/main.ts` (process), `web/main.tsx` (bundle), `web/smoke/monaco.html` (smoke page), `bin/review-boss` (launcher), `scripts/*.mjs` / `scripts/check-contrast.ts`.                                                                                                 |
| Public interfaces     | The HTTP JSON API under `/api/` plus SSE streams, consumed only by the bundled UI; the CLI flags and environment variables in the README; the per-repo `.pr-review/` configuration format; the SQLite schema in `~/.review-boss` (migrations by `PRAGMA user_version`). |
| External integrations | `git`, `gh` (GitHub CLI), `claude` (Claude Code CLI), optional `hc` (herdr-core), `xdg-open` / `xdg-terminal-exec`. All go through the `Exec` seam in `server/exec.ts`.                                                                                                 |
| Persistence           | SQLite at `$REVIEW_BOSS_HOME/review-boss.db`; worktrees and agent run files under `$REVIEW_BOSS_HOME`.                                                                                                                                                                  |
| Configuration         | `process.env` read only in `server/main.ts`; flags parsed by `server/cliOptions.ts`; user settings in the `settings` table; per-repo `.pr-review/config.json` validated with ajv.                                                                                       |
| Build / deploy        | `vite build` → `web/dist`; the server runs from source with `tsx`. Installed locally by `scripts/install.sh` (symlinks `bin/review-boss`). No deployment infrastructure.                                                                                                |
| CI/CD                 | None. No `.github/` directory.                                                                                                                                                                                                                                          |
| Documentation         | Thorough README (features, usage, configuration, security model, layout, styling, conventions), `GLOSSARY.md`, two ADRs, `docs/agents/*` (issue tracker, triage labels, domain docs), `CLAUDE.md`. No `AGENTS.md`. `docs/SPEC.md` is git-ignored.                       |
| Generated artefacts   | `web/dist/` (git-ignored).                                                                                                                                                                                                                                              |
| Dynamic loading       | `React.lazy` import of `web/DiagramCanvas.tsx`; Vite `?worker` imports for Monaco and ELK workers; bundled default rule packs read from `server/review/default-rules/**` at runtime.                                                                                    |
| Uncommitted changes   | Only `.claude/` (local agent state, untracked, not project source). Left untouched.                                                                                                                                                                                     |

## Baseline results

| Check            | Command          | Result                                                         |
| ---------------- | ---------------- | -------------------------------------------------------------- |
| Type check       | `npx tsc`        | pass, 0 errors (0.45 s)                                        |
| Tests            | `npx vitest run` | pass: 71 files, 679 tests (7.6 s)                              |
| Production build | `npx vite build` | pass (1.4 s), one Rolldown directive warning from a dependency |
| Dependency audit | `npm audit`      | 0 vulnerabilities                                              |
| Formatter        | none configured  | Prettier (target config) would reformat 167 files              |
| Linter           | none configured  | see below                                                      |

### Coverage (v8, all non-test source under `server/` and `web/`)

| Statements         | Branches           | Functions          | Lines              |
| ------------------ | ------------------ | ------------------ | ------------------ |
| 89.66% (4704/5246) | 83.52% (2926/3503) | 89.62% (1399/1561) | 91.24% (3773/4135) |

### TypeScript under the target strictness

With `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes`, `noPropertyAccessFromIndexSignature`,
`noImplicitOverride`, `noImplicitReturns`, `noFallthroughCasesInSwitch`, `noUnusedLocals`,
`noUnusedParameters`, `allowUnreachableCode: false`, `allowUnusedLabels: false`,
`verbatimModuleSyntax` and `isolatedModules` added: **439 errors**.

| Code                     | Count | Meaning                                                                   |
| ------------------------ | ----- | ------------------------------------------------------------------------- |
| TS2532 / TS18048         | 203   | possibly `undefined` (unchecked index access)                             |
| TS4111                   | 76    | index-signature property accessed with dot syntax                         |
| TS2345 / TS2322          | 92    | argument / assignment type mismatch                                       |
| TS2379 / TS2375 / TS2412 | 53    | `undefined` passed to an optional property (`exactOptionalPropertyTypes`) |
| other                    | 15    |                                                                           |

### ESLint under the target configuration

With `eslint.config.js` (recommended, typescript-eslint `strictTypeChecked` + `stylisticTypeChecked`,
Unicorn, SonarJS, `n`, security, React Hooks, Vitest, eslint-comments, import sorting) before rule
tuning: **5,502 findings** in 176 files. After turning off the renaming-only and
semantically unsafe rules (see ENGINEERING_STANDARDS.md): **3,454 findings** (1,603 in
source, 1,851 in tests), 434 auto-fixable.

Largest groups in source: `strict-boolean-expressions` 248, `no-unsafe-member-access` 124,
`no-unsafe-type-assertion` 98, `explicit-module-boundary-types` 94, `no-non-null-assertion` 92,
import order 71. In tests: `no-unsafe-*` 1,112 (untyped `res.json()` from `app.inject`),
`no-non-null-assertion` 179.

Unsafe constructs by grep: 25 `any`, ~190 `as` casts, ~220 non-null assertions, 2 suppression
comments.

### Architecture (dependency-cruiser)

- **13 circular dependencies.** Server: `sessions.ts` ↔ `review/agentRuns.ts` (directly and
  through `review/plan.ts`, `review/context.ts`, `review/architectureMap.ts`), `sessions.ts` ↔
  `rebase.ts`, `sessions.ts` ↔ `localSessions.ts` (also through `posting.ts`). Web:
  `CodePane` → `DiffEditor` → `DraftMargin` → `Drafts` → `reviewFocus` → `CodePane`, and
  `AgentSidebar` ↔ `AgentDetail`.
- **Boundary violations:** `server/settings.ts` imports runtime values from `web/themes.ts`
  (server depending on browser code); `server/agents/openTerminal.ts` imports a type from the
  composition root `server/app.ts` (infrastructure depending on the top layer).
- Healthy: `web/` reaches the server only through type-only re-exports in `web/api.ts`.

### Dead code (knip)

0 unused files, 0 unused dependencies, **30 unused exports**, **12 unused exported types**
(mostly exported for, or left over from, tests).

### Duplication (jscpd, 50 tokens / 5 lines)

- Source: 6 clones, 49 lines, **0.35%** of lines.
- Tests: 72 clones, 5.56% of lines (setup boilerplate).

### Maintainability metrics (non-test code)

| Metric (target)            | Functions or files over target                                                                                  |
| -------------------------- | --------------------------------------------------------------------------------------------------------------- |
| Cyclomatic complexity (10) | 41                                                                                                              |
| Cognitive complexity (15)  | 17                                                                                                              |
| Function length (50 lines) | 47                                                                                                              |
| File length (300 lines)    | 7 (`server/app.ts` 697, `web/DiagramCanvas.tsx` 754, `server/review/agentRuns.ts` 463, `web/Drafts.tsx` 481, …) |
| Nesting depth (3)          | 4                                                                                                               |
| Parameters (4)             | 15                                                                                                              |

## Observations

Strengths: clear seams for every external command (`Exec`, `SpawnAgent`, `AgentRunner`), dependency
injection of `home` / `roots` / `now`, environment read in one place, HTTP-level server tests
against temp dirs and real git, fakes for `claude`, `gh` and `hc`, high coverage, careful security
model (read-only sandboxed agents, rules read from the base commit, Markdown rendered without
HTML).

Weaknesses:

- No formatter, linter, CI, dead-code, architecture or duplication checks: conventions are
  documented in the README but nothing enforces them.
- Strict-mode gaps: unchecked index access, non-null assertions and casts at JSON boundaries
  (`JSON.parse`, `res.json()`, agent output).
- Dependency cycles between sessions and agent runs, and in the web code-view components.
- `server/app.ts` (697 lines) holds most HTTP routes in one function.
- External commands run without a timeout (`server/exec.ts`), so a hung `git` or `gh` blocks its
  request indefinitely.
- No `.nvmrc`; Node version only as an `engines` range.
- Tooling compatibility: TypeScript 7 ships no JavaScript compiler API, which typescript-eslint,
  knip and dependency-cruiser need.
