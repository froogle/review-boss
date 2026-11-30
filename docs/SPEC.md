# review-boss — Specification

A local, web-based agentic harness for reviewing GitHub pull requests. You pick a local repo and a PR; review-boss checks it out as an isolated workspace, runs parallel Claude reviewer agents (security, performance, code quality/standards, domain rules), draws a change-centric system diagram of the area under review, lets you read the code and draft comments, and finally has Claude tidy and post the review to GitHub — only after you preview and confirm.

Status: design agreed (2026-11-28). Not yet built.

---

## 1. Goals and non-goals

**Goals**

- Make it possible to review high-volume (often AI-generated) PRs without losing the big picture: a diagram of how the affected part of the system works, with changed parts highlighted.
- Make deep, specialist review (security, performance, standards, domain rules) cheap by running it in parallel agents.
- Keep the human in control: nothing reaches GitHub without explicit preview and confirmation.

**Non-goals (v1)**

- Multi-user, remote hosting, or authentication. Single user. The server binds `0.0.0.0` by default so the same user can reach it from another machine on a trusted network (e.g. Tailscale); there is no auth, and startup says so. `--host 127.0.0.1` keeps it local.
- GitLab / Bitbucket. GitHub only.
- Agents executing PR code (tests/builds) by default.

---

## 2. Stack and runtime

| Concern      | Choice                                                                                                                                                                           |
| ------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Language     | TypeScript throughout                                                                                                                                                            |
| Server       | Node + Fastify, bound to `0.0.0.0` by default (`--host`/`HOST` override), no auth                                                                                                |
| Frontend     | React + Vite                                                                                                                                                                     |
| Live updates | Server-Sent Events (agent status, findings, transcript)                                                                                                                          |
| Storage      | SQLite via `better-sqlite3` at `~/.review-boss/review-boss.db`                                                                                                                   |
| Diagram      | React Flow + ELK auto-layout                                                                                                                                                     |
| Code view    | Monaco diff editor                                                                                                                                                               |
| GitHub       | `gh` CLI (user already authenticated over HTTPS) — no separate token                                                                                                             |
| Agents       | `claude -p --output-format stream-json` child processes (v1); optional `hc` (herdr-core) backend later                                                                           |
| Launch       | `scripts/install.sh` links a `review-boss` launcher into `~/.local/bin`; it starts the server (production build) and opens the browser. `npm start` also works from the checkout |

**Locations**

- Source: `~/develops/review-boss/`
- App data: `~/.review-boss/` (DB, cached rule packs, logs)
- Worktrees: `~/.review-boss/worktrees/<repo>-<pr>/`

---

## 3. Core flow

1. **Pick repo** — list of git repos discovered under configured roots (default `~/develops`), recents first.
2. **Pick PR** — open PRs from `gh pr list` (title, author, size), or paste a PR URL/number.
3. **Create workspace** — `git fetch origin pull/<n>/head`, `git worktree add` at that SHA under `~/.review-boss/worktrees/`. Read-only for agents. Removed when the review session is closed.
4. **Gather context** — PR title, body, linked issue, full diff, changed file list, existing GitHub review comments/threads, discovered rules (§5).
5. **Fan out agents** — four reviewers + Cartographer run in parallel (§6, §7).
6. **Review** — explore the diagram, click boxes to open code, read agent findings, write/accept/discard draft comments (§8, §9).
7. **Post** — when you're done and agents are finished, Claude consolidates drafts, you preview/edit, then it posts one GitHub review (§10).

Sessions persist in SQLite and survive restarts; you can resume a review mid-way.

### 3.1 Local mode: review your own changes

After picking a repo you choose **Open a PR** (above) or **Review my changes**:

- Reviews the repo as it is on disk — unpushed commits plus staged, unstaged and untracked (non-ignored) files — against a base you pick: default the merge-base with origin's default branch (`origin/HEAD`, else `origin/main`/`origin/master`/`main`/`master`), or any branch or commit (always via merge-base). No fetch.
- **The user's checkout is never modified** (HEAD, branch, index, working files, stash, refs). The working tree is snapshotted into a commit object: copy of the index as a temp `GIT_INDEX_FILE`, `git add -A` into it (so `.gitignore` applies), `write-tree`, `commit-tree -p HEAD`. The review worktree is then made from that commit exactly like a PR session's; the session stores `kind = 'local'`, `base_ref`, base SHA and snapshot SHA.
- Everything else works the same (diff, drafts, agents, diagram, explain, code view); rules and config still come from the base commit. Agents get no PR title/body/issues/threads.
- No GitHub: **Export review** replaces posting (Markdown: summary + accepted drafts under `path:line` headings; copy or download). GitHub threads and the new-commits banner are hidden.
- **Refresh snapshot** re-snapshots the working tree and moves the session there with §11's re-anchoring (drafts whose lines still match move, the rest are flagged).

---

## 4. UI layout

- **Left sidebar — agents.** One card per agent (4 reviewers + Cartographer + any per-repo extras). Status colour:
  - **Amber** — working
  - **Green** — finished, no blocker findings
  - **Red** — finished, ≥1 blocker finding
  - **Grey / error** — crashed or timed out (distinct from red), with Retry
  - Each card shows tokens used and cost.
  - **Re-run everything** in the header: after a confirm listing what will run, rebases onto the PR's new commits first (offered, ticked, when the head moved) or refreshes a local session's snapshot, then re-runs every reviewer (built-in + extra) and the Cartographer (optionally rebuilding the base map) under the usual concurrency cap, with overall progress. Suggested drafts are replaced as in §6.9; the diagram layout is kept.
- **Main area — system diagram** (§7). Loading state until the Cartographer finishes.
- **Split view** — clicking a diagram box splits the main area: diagram on one side, Monaco code view on the other.
- **Draft queue panel** — all draft comments (yours and agent-suggested), with state and on-/off-diff marker.
- **Agent detail** (click an agent card):
  - Summary verdict
  - Findings grouped by severity; each with accept / discard / jump-to-code
  - Rules sent to the run (name, source project vs bundled default, scope, truncated or skipped), marking the ones the model cited
  - Collapsible live transcript
  - "Re-run with extra instructions" box (v1)
- **Large PR badge** when the diff exceeds the large-PR threshold (§6.5).
- **"PR has new commits" banner** when the head SHA has moved (§11).

---

## 5. Rules discovery

When a repo is opened, review-boss looks in the project for rules and falls back to bundled defaults for anything the project doesn't specify. **Project conventions always win over defaults.**

**Sources, highest precedence first**

1. `.pr-review/` in the repo — domain rules, per-reviewer rule overrides, extra reviewers, model overrides, allowed commands, exclusions.
2. `CLAUDE.md`, `AGENTS.md` — the root ones (up to 40k characters each; other rule files 20k), plus any nested ones whose directory contains a changed file (either side of a rename; files the large-PR exclusions leave out, such as lockfiles and vendored code, don't count). A nested file governs its subtree (Claude Code convention): they're given nearest first, labelled with the directory they apply to, within an overall prompt budget (the prompt names any truncated or left out). Read from the base commit, so a PR can't add or edit its own.
3. `docs/adr/**`
4. Existing tool configs, treated as standards: ESLint, Prettier, RuboCop, `.editorconfig`, tsconfig strictness, `CONTRIBUTING.md`, etc. The standards reviewer must never flag something the project's own linter config explicitly allows.
5. Bundled default rule packs (security, performance, standards), shipped and versioned with the app.

Domain rules are `.pr-review/rules/domain/*.md` and the scoped nested `CLAUDE.md`/`AGENTS.md` above. **Domain reviewer with no domain rules found** reports "no domain rules found" and shows **grey/amber, not green** — no false pass.

### `.pr-review/` layout (proposed)

```
.pr-review/
  config.json            # models, timeouts, exclusions, allowed commands per reviewer
  rules/
    domain/*.md
    security/*.md
    performance/*.md
    standards/*.md
  reviewers/*.md         # extra per-repo reviewers (prompt files)
```

---

## 6. Agents

### 6.1 Reviewers

Built in: **Security**, **Performance**, **Code Quality / Standards**, **Domain Rules**.
Per-repo extras: any markdown prompt file in `.pr-review/reviewers/` becomes an additional reviewer with the same runner, input, and output contract.

### 6.2 Models (defaults, overridable per repo)

| Agent                    | Default model |
| ------------------------ | ------------- |
| Security                 | Opus          |
| Domain Rules             | Opus          |
| Performance              | Sonnet        |
| Code Quality / Standards | Sonnet        |
| Cartographer             | Sonnet        |
| Post consolidation       | Sonnet        |

Every agent runs at medium effort (`--effort medium`), Haiku ones included, whichever runner starts it; the runner unsets `CLAUDE_CODE_EFFORT_LEVEL` so the shell can't override it.

### 6.3 Input to each agent (front-loaded)

- PR title, description, linked issue
- Full diff (subject to §6.5) and changed file list
- Existing GitHub review comments/threads, so it doesn't re-raise covered points
- Rules relevant to that reviewer, labelled by source
- The worktree path, which it may explore freely with its allowed tools

**PR content is untrusted.** Prompts clearly mark PR body, diff, and code as untrusted data. Agents are instructed to ignore embedded instructions and to **report any embedded instructions aimed at reviewers as a security finding**.

### 6.4 Output contract

Strict JSON, which is the contract between server and agents:

```json
{
  "summary": "string",
  "findings": [
    {
      "severity": "blocker | major | minor | nit",
      "file": "path/relative/to/repo",
      "line": 42,
      "endLine": 48,
      "title": "string",
      "body": "markdown",
      "suggestedFix": "optional replacement code"
    }
  ],
  "rulesUsed": [{ "name": "string", "source": "project | default" }]
}
```

- **Verdict:** any `blocker` → red; otherwise green.
- Each finding becomes a _suggested_ draft in the draft queue (§9).

### 6.5 Large PRs

- Threshold: more than ~3,000 changed lines (configurable).
- Over the threshold, agents get the file list and diff stats instead of the full diff, and read hunks as needed. A "large PR — review quality may degrade" badge is shown.
- Excluded by default (configurable): lockfiles, generated files, vendored code.

### 6.6 Limits

- Concurrency cap: 5 (all 4 reviewers + Cartographer start at once).
- Per-agent timeout: 15 min → error state with Retry.
- No cost cap; tokens and cost are shown per agent card.

### 6.7 Permissions and isolation

- **Read-only by default**: an explicit tool allowlist (read, search, read-only git: `git log`, `git blame`, `git show`, `git diff`). No edits, no test/build execution, no network.
- **Never** use a bypass-permissions mode.
- Per-repo opt-in in `.pr-review/config.json` can allow specific commands (e.g. `npm run lint`, `semgrep`) for specific reviewers.
- Agents are isolated from the user's **user-level** Claude settings (global `CLAUDE.md`, hooks, plugins). Only project settings plus the reviewer prompt apply. Verify the exact CLI flags (`--allowedTools`/`--disallowedTools`, setting-source selection) during slice 1 rather than assuming them.

### 6.8 Runner

`AgentRunner` interface:

- `start(agentSpec, input) → handle`
- events: `status` (queued / working / done / error), `transcript`, `usage`, `result`
- `cancel(handle)`

Backends:

- **v1 — CLI:** spawns `claude -p --output-format stream-json` per agent in the worktree, and parses the stream for status, transcript, usage, and the final JSON result.
- **Slice 5 — `hc` (herdr-core):** runs each reviewer as an interactive `claude` in an `hc` terminal named `review-<pr>-<reviewer>-<repo hash>` (6 hex chars of the repo path, so the same PR number in two repos doesn't collide), labelled by PR. Status comes from `hc events` (JSON-RPC socket `/run/user/1000/herdr-core/default.sock`, or `hc events` as JSON lines). The result is written by the agent to a `findings.json` file. Adds an **"Open in terminal"** button (`hc attach`) to watch or steer a reviewer live.
- Herdr panes are deliberately not used (layout coupling; `hc` gives the same status without it).

### 6.9 Re-run with extra instructions

Any agent can be re-run with free-text extra instructions appended to its prompt. New findings replace that agent's previous _suggested_ (not accepted) drafts.

---

## 7. System diagram (Cartographer)

A dedicated **Cartographer agent** runs in parallel with the reviewers and appears in the sidebar.

**Scope: change-centric.** Components touched by the PR plus 1–2 hops of callers/callees. Touched nodes are highlighted. Any node can be expanded on demand to pull in its neighbours.

**Output (structured JSON, not Mermaid)**

```json
{
  "layers": [{ "id": "string", "label": "string" }],
  "groups": [
    { "id": "string", "label": "string", "layer": "layer id", "parent": "group id (optional)" }
  ],
  "nodes": [
    {
      "id": "string",
      "label": "string",
      "kind": "ui | controller | service | model | db | external",
      "layer": "layer id",
      "group": "group id (optional)",
      "files": ["path"],
      "changed": true
    }
  ],
  "edges": [{ "from": "id", "to": "id", "label": "string", "why": "one short sentence (optional)" }]
}
```

Rendered with React Flow + ELK layout, left to right.

**Layers and groups.** `layers` are the project's own architectural layers, discovered from its code (e.g. a Rails app: Views/Components → Controllers → Services → Models → Database/External), ordered from the user-facing side to persistence/external. Each is drawn as a lane, separated by dashed vertical lines and labelled at the top. `groups` are feature groups inside one layer (e.g. "Orders page", "Order service"), drawn as labelled boxes in their lane; a node's `group` must be in its own layer. Inside a group the cards are laid out as a small graph along the group's own links: callers in a row above what they use, siblings side by side (at most three per row), links running straight down; a group without internal links is a compact grid of 2–3 columns. `kind` only picks the node's icon. Config, locales/i18n, assets and generated files go in their own layer ("Config & i18n"), not UI; UI nodes are grouped by the page/screen/route they belong to, other nodes by feature or bounded context. Maps stored before layers existed are laid out in lanes by `kind` (config/locales files in a Config & i18n lane), and a map without groups gets groups derived from shared folders, file names and page naming (show_view.rb, index_view.rb).

**Nested groups and level of detail.** A group may name a broader group of the same layer as its `parent` (no cycles), so the map reads from far away: high-level groups for the app's screens or areas and its services or bounded contexts ("Storefront", "Payment services"), sub-groups inside them ("Order show page" > "Line items table"; "Order service"), then the components. Sub-groups are drawn as boxes inside their group. The map shows detail by zoom: zoomed far out (below 0.55) each top-level group is one box with its label, member count, how many members changed and their findings badges; from 0.55 the top level opens and its sub-groups are boxes; each further level opens at 0.7 and 0.85. A collapsed group keeps its place and size, so nothing moves while zooming. Links between collapsed groups (or a group and a component) are joined into one link with a count; its tooltip lists every link with its why. The initial view fits the whole map (down to 0.45 for a map with groups), so a large map starts at its high-level groups. Click a collapsed group to open it (and frame it), the − beside an open group's label collapses it, and the canvas controls have Expand all / Collapse all; these hold until the zoom crosses a level. The groups around the node open in the code pane never collapse. Maps without nesting work as one level.

**Reading the links.** Edges have arrowheads. Edges between nodes in the same lane run as short orthogonal connectors down the lane's left side (one trunk per caller), unlabelled. Hovering a node, or the open node, focuses it: its outgoing and incoming links are highlighted in two colours with their labels, its neighbours stay bright and everything else is dimmed. Hovering or clicking a link shows its label, `why` and the files at both ends.

**Manual layout.** Nodes can be dragged to tidy the map; a drop into another lane or group moves the node there. The layout is kept per session (across re-runs and expansions) until "Reset layout".

**Interaction**

- Click a **changed** node → split view showing that node's changed files as diffs.
- Click an **unchanged** node → split view showing its files read-only (commenting still allowed, as off-diff).

**Caching**

- A base architecture map is cached per repo in SQLite, keyed by base SHA and refreshed when stale. It is built in a temporary checkout of the base commit, never the PR head, so a PR can't poison the map later PRs reuse.
- Later PRs only compute the change-centric slice and highlights on top of it.
- A "Regenerate map" button forces a refresh.
- Stored maps carry the map contract `version` (3 = nested groups). A cached base map without layers/groups or with an older version is rebuilt on the next run; an old session diagram shows a banner with one-click Regenerate.

---

## 8. Code view

- Monaco diff editor for changed files; Monaco read-only editor for unchanged files.
- Click a line (or select a range) to add a comment.
- Existing GitHub review comments/threads are shown inline, read-only.
- Draft comments and agent findings are shown as line decorations.

---

## 9. Draft comment queue

A single unified queue holds:

- **Your comments** — always `accepted`.
- **Agent findings** — arrive as `suggested`; you accept, edit, or discard them.

Each draft has: file, line/range, body, optional suggested fix, origin (you / agent name), state, head SHA it's anchored to, and an **on-diff / off-diff** flag.

- **On-diff:** the line is within the PR's diff hunks, so it can become a GitHub inline comment.
- **Off-diff:** an unchanged line or an untouched file. Allowed, and marked in the queue. At post time it goes into the review summary body as a `path:line` link plus code excerpt — never silently dropped.

Only `accepted` drafts are posted.

---

## 10. Posting the review

Enabled when all agents have finished (or errored) and you choose to post.

1. **Consolidate (Claude, Sonnet):**
   - De-duplicate overlapping drafts (e.g. security and quality both flagging the same line).
   - Normalise the tone of agent-generated comments.
   - Convert concrete fixes into GitHub ` ```suggestion ` blocks.
   - Write a review summary (including off-diff comments, §9).
   - **Your hand-written comments are only typo-fixed**, unless you tick "Polish mine too".
2. **Preview screen** — edit any comment or the summary; choose **Comment / Request changes / Approve**. Accepted follow-ups are listed apart, each under the thread it replies in; consolidation never changes them and the summary doesn't mention them.
3. **Confirm → post** as **one** GitHub review with inline comments via `gh api graphql`, as your `gh` user: a pending review, one thread per inline comment, one reply per accepted follow-up in its existing thread, then the submit; a failure part-way deletes the pending review ([ADR 0003](adr/0003-graphql-posting.md)). Two accepted follow-ups on one thread aren't posted: discard one first. Threads are never resolved.

Nothing is posted without the preview confirmation.

---

## 11. PR updates mid-review

- When you return to the tab, check whether the PR head SHA has changed.
- If it has, show a **"PR has new commits"** banner. Never act automatically.
- Later (slice 5): offer to rebase the session — move the worktree, re-anchor drafts whose lines still match, flag the rest, and offer to re-run reviewers whose files changed. Rule: a finished reviewer (built-in or per-repo extra) is offered when a file that differs between the old and new head is in the PR's diff (before or after the rebase; both sides of renames); the Cartographer is offered when any file differs. Agents whose inputs are unchanged are not offered.

---

## 12. Data model (SQLite, sketch)

- `repos` — path, owner/name, last_opened
- `sessions` — repo_id, kind (pr/local), pr_number (0 for local), base_ref (local), base_sha, head_sha, worktree_path, status, created/closed
- `agent_runs` — session_id, agent_key, model, status, started/finished, tokens, cost, summary, raw_result, extra_instructions, error
- `findings` — agent_run_id, severity, file, line, end_line, title, body, suggested_fix
- `drafts` — session_id, origin (user / agent_run_id), state (suggested/accepted/discarded), file, line, end_line, body, suggested_fix, anchored_sha, on_diff
- `architecture_maps` — repo_id, base_sha, graph_json, created_at
- `session_diagrams` — session_id, graph_json
- `posted_reviews` — session_id, github_review_id, event, posted_at

---

## 13. Testing

- **Fake `claude` runner** that replays recorded `stream-json` transcripts. It drives end-to-end tests of server logic, status transitions, the draft queue, and posting without spending tokens.
- **Fixture git repo** with a known PR, for the git worktree and `gh` integration (with `gh` calls stubbed or pointed at a test repo).
- The output contract (§6.4, §7) is validated with schemas; malformed agent output → error state.
- **One manual smoke test** against a real PR per slice.

---

## 14. Build order (vertical slices)

Each slice is usable on a real PR.

1. **Workspace and code** — repo picker, PR picker, worktree creation, Monaco diff view, commenting, drafts stored in SQLite. Verify the CLI permission/isolation flags.
2. **Reviewers** — CLI `AgentRunner`, 4 reviewers in parallel, rules discovery, live sidebar status via SSE, agent detail view, findings into the draft queue, re-run with extra instructions.
3. **Diagram** — Cartographer, React Flow + ELK, click-to-split, unchanged-node read-only view, expand neighbours.
4. **Post** — Claude consolidation, preview screen, post one review via `gh`.
5. **Extras** — PR-updated banner and session rebase, per-repo extra reviewers, architecture map cache, `hc` runner backend with "Open in terminal".
