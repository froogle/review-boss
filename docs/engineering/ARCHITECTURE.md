# Architecture

review-boss is a single-user, local web application: one Node.js process (Fastify, SQLite)
that drives `git`, `gh` and `claude`, and a React single-page UI it serves. The domain
vocabulary is in [GLOSSARY.md](../../GLOSSARY.md); decisions with lasting consequences are in
[docs/adr/](../adr/).

## Shape

```mermaid
flowchart LR
  subgraph browser[Browser bundle: web/]
    UI[React components] --> API[web/api.ts<br/>typed client]
  end
  subgraph node[Node process: server/]
    main[main.ts<br/>process startup] --> start[start.ts] --> app[app.ts<br/>composition root]
    app --> routes[routes/*<br/>HTTP + SSE]
    routes --> features[sessions · drafts · posting · rebase<br/>localSessions · reviewThreads · diff · explain]
    routes --> review[review/*<br/>reviewers · Cartographer · plan · rules · config]
    features --> review
    review --> agents[agents/*<br/>runner backends]
    features --> infra[db.ts · exec.ts · github.ts · json.ts]
    review --> infra
    agents --> infra
  end
  shared[shared/<br/>themes · errors · review]
  API -- "HTTP /api, SSE" --> routes
  API -. "import type" .-> features
  UI --> shared
  features --> shared
  agents --> ext[(claude · hc)]
  infra --> ext2[(git · gh · SQLite)]
```

**Style.** A modular monolith organised by feature, with the two runtimes as the top-level split.
Inside the server, dependencies point one way: routes → features → review → agents →
infrastructure. There is no separate domain layer: the domain logic (re-anchoring drafts,
reviewer policy, plan resolution, the posting preview) is plain functions next to the feature
that owns it, which keeps an app of this size navigable without indirection.

**Why not `src/modules/<feature>/{domain,application,infrastructure}`.** The application is
about 13k lines of source with a single deployment and a single user. The feature boundaries that
matter are already visible as files and folders (`server/review/`, `server/agents/`,
`server/routes/`), and the seams that make it testable (`Exec`, `SpawnAgent`, `AgentRunner`,
`GitHub`, `EditorGeometry`) exist. More layers would add files and import paths without isolating
anything that changes independently.

## Top-level folders

| Folder           | Runtime                                   | Responsibility                                                                                                                   |
| ---------------- | ----------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| `server/`        | Node.js (run from source with `tsx`)      | HTTP API, sessions, agents, persistence                                                                                          |
| `web/`           | browser (bundled by Vite into `web/dist`) | the UI                                                                                                                           |
| `shared/`        | both                                      | pure code both runtimes use: the theme list, error helpers, the own-PR approve message. Imports nothing from `server/` or `web/` |
| `scripts/`       | Node.js                                   | development scripts (dev server, install, contrast check, Monaco smoke test)                                                     |
| `bin/`           | shell                                     | the `review-boss` launcher                                                                                                       |
| `test/fixtures/` | –                                         | recorded claude transcripts and diagram fixtures replayed by tests                                                               |
| `docs/`          | –                                         | ADRs, engineering docs, agent-skill docs, screenshots                                                                            |

## Server modules

| Module                           | Responsibility                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              | Public interface                                                                  |
| -------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------- |
| `main.ts`                        | Process startup: reads `process.env` and flags, picks the agent runner, starts the server, opens the browser, handles SIGINT/SIGTERM. The only reader of `process.env`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     | –                                                                                 |
| `cliOptions.ts`                  | Flag/env/default precedence; reachable URLs.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                | `parseOptions`, `reachableUrls`, `USAGE`                                          |
| `start.ts`                       | Binds the server and serves `web/dist`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     | `startServer`                                                                     |
| `app.ts`                         | Composition root: database, GitHub adapter, concurrency-capped runner, agent runs, session store, lifecycle hooks; registers the route modules.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             | `buildApp(AppOptions)`                                                            |
| `routes/`                        | One module per feature (`repos`, `sessions`, `local`, `agents`, `diagram`, `code`, `drafts`, `posting`), each `register*Routes(app, RouteContext)`. Request schemas, status codes and error mapping live here, nothing else. `routes/context.ts` holds the `RouteContext`, the shared param schema and preHandlers, and `startRebase` (409 on a `RebaseConflict`).                                                                                                                                                                                                                                                                                                                                                                                                                                                          | `register*Routes`                                                                 |
| `session.ts`                     | The session record (`Session`, `SessionStep`, `RebaseState`, `HeadResolver`) and `reviewSubject`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           | types                                                                             |
| `sessions.ts`                    | The session store: every write to a session row (create, rebase, dismiss, close, recovery).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 | `SessionStore`, `getSession`, `listOpenSessions`                                  |
| `prSessions.ts`                  | PR mode: PR references, the PR head resolver.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               | `parsePrRef`, `prResolver`                                                        |
| `worktrees.ts`                   | Moving a session worktree to a commit, removing one.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | `checkout`, `removeWorktree`                                                      |
| `localSessions.ts`               | Local mode: working-tree snapshots, base refs, Markdown export.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             | `localResolver`, `localBases`, `exportMarkdown`                                   |
| `rebase.ts`                      | Re-anchoring drafts onto a new head and the re-run offer.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   | `planReanchor`, `moveDrafts`, `rebaseResult`                                      |
| `drafts.ts`                      | Draft persistence and diff anchoring.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       | `addDraft`, `listDrafts`, …                                                       |
| `posting.ts`, `consolidation.ts` | The review preview, Claude consolidation, posting one review.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               | `buildPreviewFromDrafts`, `postReview`, …                                         |
| `reviewThreads.ts`               | Existing GitHub review threads, synced and stored.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          | `syncReviewThreads`, `getReviewThreads`                                           |
| `diff.ts`                        | Changed files, hunks, file contents at the head, safe repo paths.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           | `listChangedFiles`, `getFileDiff`, `readHeadFile`, `isSafeRepoPath`               |
| `explain.ts`                     | Explain this code: prompt, spec, cache.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |                                                                                   |
| `github.ts`                      | Everything asked of GitHub, behind the `GitHub` interface (`ghGitHub` over the `gh` CLI; `FakeGitHub` in tests).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            | `GitHub`, `ghGitHub`, `withSlugCache`, `findRepo`                                 |
| `repos.ts`, `settings.ts`        | Repo discovery under the scan roots; user settings.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |                                                                                   |
| `db.ts`                          | SQLite connection and migrations (`PRAGMA user_version`).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   | `openDb`, `Db`                                                                    |
| `exec.ts`                        | The `Exec` / `SpawnDetached` seams for external commands.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   | `exec`, `spawnDetached`                                                           |
| `json.ts`                        | Reading untrusted and stored JSON, type guards for it.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      | `parseJson`, `parseJsonObject`, `isJsonObject`, `readStoredJson`                  |
| `files.ts`                       | `pathExists`, the async stand-in for `existsSync`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          | `pathExists`                                                                      |
| `review/`                        | Reviewers on top of the runner: specs and output schema (`reviewers.ts`), review context and prompt (`context.ts`), rules discovery (`rules.ts`, `default-rules/`), repo config (`config.ts`), extra reviewers, the review plan (`plan.ts`) and the prompt overrides it reads (`promptOverrides.ts`), agent runs: starting, stopping and SSE fan-out (`agentRuns.ts`), driving one run (`runDriver.ts`, `reviewerRun.ts`, `cartographerRun.ts`) and a reviewer run's duplicate check (`matching.ts`), reading runs back (`storedRuns.ts`) and their terminal names (`runNames.ts`), the Cartographer, the map it returns, the stored session diagram, expanding a node and the cached base map (`cartographer.ts`, `diagram.ts`, `sessionDiagram.ts`, `expand.ts`, `architectureMap.ts`), large-PR handling (`largePr.ts`). |                                                                                   |
| `agents/`                        | Running agents, knowing nothing about reviews: the `AgentRunner` seam (`runner.ts`), the shared run lifecycle (`runLifecycle.ts`), output checks (`agentOutput.ts`), reviewer isolation policy (`reviewerPolicy.ts`), the reader of claude's assistant and user messages (`claudeMessages.ts`), the `claude -p` backend (`cliRunner.ts`, ADR 0001), the hc backend (`hcRunner.ts`, `hcRun.ts`, `hcClaude.ts`, `hcTerminal.ts`, `sessionLog.ts`, `claudeTrust.ts`, ADR 0002; `serialQueue.ts` keeps their file reads and writes in order), backend choice, the concurrency cap (`limit.ts`), one-shot runs (`runOnce.ts`).                                                                                                                                                                                                   | `AgentRunner`, `createCliRunner`, `createHcRunner`, `limitConcurrency`, `runOnce` |
| `testing/`                       | Test doubles and fixtures: real git repos with `refs/pull/<n>/head`, fake `claude`, `gh` and `hc`. Never imported by production code.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |                                                                                   |

## Web modules

`web/` is flat: one file per component or concern, named after it. The main groups are the
session shell (`SessionView` with `SessionHeader`, `SessionRail`, `DraftsPanel` and the side
panels' state `sessionPanels`; `AgentSidebar` with `PromptDialog`, `AgentDetail`, `Drafts` with `ReviewCard` and
`DraftControls`, `PostReview` with `ReviewPreviewForm`, `RerunAll` with `RerunDialog`), the code
pane (`CodePane`, `CodeFileView`, `DiffEditor`, `DraftMargin`, `threadZones`, `explainWidget`), the change map
(`SystemDiagram`, `DiagramCanvas` (lazy chunk) with its React Flow nodes `diagramNodes`,
`diagramLayout`, `diagramLanes`, `diagramGroups`, `diagramBlock`, `diagramLod`, `mapView`), and
cross-cutting state (`reviewFocus` (the current draft and code), `draftQueue` (the drafts and
their order), `sessionEvents` (the SSE stream)). [MODULES.md](MODULES.md) and
[STYLING.md](STYLING.md) describe each in detail.

`web/api.ts` is the only module that talks to the server and the only one that imports from
`server/`, type-only, so the browser and server share one definition of every API shape and no
server code reaches the bundle.

## Dependency rules

Machine-checked by dependency-cruiser on every `npm run quality` (`.dependency-cruiser.cjs`):

1. No circular dependencies (type-only imports included).
2. Every import resolves; every imported package is declared in `package.json`.
3. No orphan source files.
4. Production code never imports tests, test doubles, fixtures or dev-only packages at runtime.
5. `shared/` imports neither `server/` nor `web/`.
6. `server/` never imports `web/`.
7. `web/` imports `server/` only from `web/api.ts`, and only types.
8. `server/agents/` imports nothing from `server/review/`, `server/routes/` or the session,
   draft, posting and rebase features.
9. Only `server/app.ts` (and other route modules) import `server/routes/`.
10. Only process startup (`main.ts`, `start.ts`) and tests import the composition root.

### Adding a module

- **A server feature**: put its logic in `server/<feature>.ts` (or `server/review/` if it is
  part of reviewing), taking `Db`, `Exec`, `GitHub` and `now` as parameters. Add its HTTP routes
  to the matching `server/routes/*.ts`, or a new `routes/<feature>.ts` registered in `buildApp`.
  Export the response types so `web/api.ts` can re-export them.
- **Code for both runtimes**: `shared/`, pure, no imports from either side.
- **A UI component**: `web/<Name>.tsx` with its test beside it.
- **A new external command**: through the injected `Exec`; add a fake to `server/testing/`.
- Run `npm run architecture`; if a rule fails, move the shared piece down rather than adding an
  exception.

`npm run architecture:graph` writes a Mermaid module graph to `reports/architecture.mmd`;
`npm run architecture:report` an HTML report of any violations.

## Runtime flows

**Starting.** `main.ts` parses flags and env, chooses the agent runner (`hc` when its server
answers, else `claude -p`), recovers hc runs a previous process left, and starts Fastify.
On `onReady` the session store resumes creations and rebases a restart interrupted.

**Reviewing a PR.** `POST /api/sessions` → `SessionStore.create` runs the head resolver
(fetch `refs/pull/<n>/head`, the base branch, merge-base) and adds a detached worktree, as
steps the UI polls. `POST /api/sessions/:id/review` resolves the review plan (agents, repo config
and rules from the **base** commit) and starts each agent through the capped runner;
`AgentRuns` stores the runs and findings, turns findings into suggested drafts and streams
`run` / `transcript` events over SSE. The Cartographer's base map is cached per repo and base SHA.

**Posting.** `GET post-preview` builds a preview from accepted, non-stale drafts;
`POST consolidated-preview` asks a one-shot agent to merge them; `POST posted-reviews` posts one
review through `gh api` after the user confirms.

**Stopping.** SIGINT/SIGTERM closes Fastify: SSE streams end, agents are cancelled, the hc
runner waits for its terminals, folder trust and session logs to be cleaned up, then SQLite is
closed.

## Configuration

Flags and environment variables are read once in `main.ts` and passed down as values
(`home`, `roots`, `host`, `port`, runner choice). User settings live in the `settings` table and
are re-read per request. Per-repo configuration (`.pr-review/`) is read from the base commit and
validated with ajv; an invalid file is an error shown in the UI, never silently ignored.

## Error handling

Expected failures are small `Error` subclasses (`BadPrRef`, `RebaseConflict`, `ActiveRunError`,
`SettingsError`, `GhPostError`, `AgentRunError`) mapped to 4xx/502 responses in the route that
expects them. Anything else reaches Fastify's error handler (500). Background work (session
creation, rebases, agent runs) records failures on its row (`error`, a failed step, an `error`
run status) so the UI shows them, rather than throwing into a request.

## Security boundaries

- **Untrusted input**: request bodies (Fastify schemas), paths from requests (`isSafeRepoPath`),
  PR content and agent output (fenced in prompts, rendered without HTML), the outputs of `gh`,
  `hc` and `claude` (parsed to `unknown` and checked), `.pr-review/` files (from the base commit,
  validated).
- **Agents** run with a fixed tool allowlist, `dontAsk`, Claude Code's sandbox, no user settings,
  and a read-only worktree (ADR 0001, ADR 0002).
- **No authentication**: by design a single-user tool; `--host 127.0.0.1` keeps it local.

## Known trade-offs

- The server runs TypeScript from source with `tsx`; there is no server build step to verify
  beyond type checking.
- `web/` is flat; at around fifty components it is still navigable, but a further split by
  area (session, code, diagram) is the natural next step if it grows.
- TypeScript 7 compiles; TypeScript 6's API serves the lint and analysis tools until the
  TypeScript 7 API ships (see ENGINEERING_STANDARDS.md, Dependencies).
