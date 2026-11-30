# Glossary

Domain terms used across review-boss, server and web. Use these names in code, tests and docs.

- **Session**: one review workspace. Kind `pr` (a GitHub pull request) or `local` (the user's own working tree). Has a status (`creating`, `failed`, `open`, `closed`), a `baseSha..headSha` range and a worktree.
- **Session store** (`SessionStore`, `server/sessions.ts`): owns every write to a session row: create (from a PR or a local base ref), rebase (a PR's new commits or Refresh snapshot, picking the head resolver by kind), dismiss a rebase, close, and startup recovery of creations and rebases a restart interrupted. _Busy_ is its answer to what blocks a rebase or a re-run: `rebasing`, `agents` or nothing.
- **Worktree**: the detached git worktree under `<home>/worktrees/` that agents run in.
- **Snapshot**: for a local session, a commit object of the user's working tree taken through a temporary index. _Refresh snapshot_ takes it again.
- **Base ref**: the branch or commit a local session diffs against.
- **Step**: one progress item of creating or rebasing a session, shown in the UI.
- **Head resolver**: works out the title, base and head that a creation or rebase moves to. One per session kind (PR, local).
- **Rebase**: moving a session to its PR's new head and re-anchoring its drafts.
- **Agent**: a model run with a spec (model, prompt, schema, tools). Reviewers and the Cartographer are agents.
- **Reviewer**: an agent with a review focus. Built-ins live in `REVIEWERS`; _extra reviewers_ come from `.pr-review/reviewers/` at the base commit.
- **Cartographer**: the agent that maps the system. It runs a _base map_ phase (cached per repo + base SHA), then a _slice_ phase (centred on the change).
- **Agent run**: one row in `agent_runs`. It has a status (queued, working, done, error), a step and a verdict.
- **Agent runner**: the backend that runs agents: `cli` (`claude -p`, ADR 0001) or `hc` (herdr-core terminal, ADR 0002).
- **One-shot run** (`server/agents/runOnce.ts`): an agent a request waits on (consolidation, explain, expand). Not an agent run: no row, no card. It is cancelled when the client goes away, the session is closed or the server stops.
- **Finding**: one issue a reviewer reported, with a severity (blocker, major, minor, nit). Each finding becomes a suggested draft.
- **Draft**: a candidate review comment. Origin `user` or `agent`; state `suggested`, `accepted`, `discarded` or `posted`. A `posted` draft went out in a posted review: it keeps the GitHub comment ID it became (none if it went in the review summary) and is never sent again or changed. Stale when its anchor isn't the current head.
- **Current draft**: the draft being looked at, shown in the diagram, the queue and the code at once.
- **Review focus** (`web/reviewFocus.tsx`): where the user is in the review: the current draft and the code showing it (open file or node, revealed line, full-screen code view). Moving through the drafts follows the queue order; a decision moves on to the next undecided suggestion. Not a reviewer's focus (what a reviewer looks for).
- **Code file view** (`CodeFileView`, `web/CodeFileView.tsx`): one open file in the code pane: a changed file as a diff, any other read-only. It loads the file, holds the selected lines and their comment form, and in the code view sets the draft margin beside its editor.
- **Draft margin** (`web/DraftMargin.tsx`): the code view's column of the open file's drafts, each beside its line and following the scroll.
- **Editor geometry** (`EditorGeometry`, `web/DraftMargin.tsx`): what the draft margin asks of the editor: line count, a line's top in the viewport, scrolling, and a change subscription. Two adapters: `monacoGeometry` (`web/DiffEditor.tsx`, handed up when the editor mounts) and `FakeGeometry` (tests).
- **Rules**: project and default review rules handed to reviewers. _Rules sent_ are the ones in the prompt; _rules used_ are the ones the model cited.
- **Repo config**: `.pr-review/config.json` at the base commit.
- **Review context**: what every reviewer is given up front: the PR's title, description and linked issues, the diff, the rules and the prior issues (which include the existing review threads).
- **PR history** (`listPrHistory`, `server/drafts.ts`): every draft from every session on the same repo and PR number, open or closed. A local session's history is its own drafts. A query, not a table: drafts stay keyed by session.
- **Prior issues**: the part of the review context that lists what was already raised on the PR: the PR history's accepted, discarded and posted drafts, and each review thread, each with its location and a short description (the first line of content, skipping quotes and code fences); a thread's replies go under it in full. A posted draft whose thread is listed is left out. Like the rest of the PR content it sits inside the untrusted fence; the shared reviewer instructions say not to raise these again unless the problem is materially different or in a different place.
- **Review plan** (`server/review/plan.ts`): a session's review at its base..head, resolved once: the agents that apply (built-in reviewers, extra reviewers, Cartographer), the repo config and reviewer-file errors, and each agent's _brief_ (spec, prompt, rules sent). Its review context is gathered once and shared by every run started from the plan (one _Run review_ = one plan).
- **Prompt override** (`server/review/promptOverrides.ts`): a repo's replacement for an agent's editable prompt part (a built-in reviewer's focus, or the Cartographer's _guidance_: "How to build the map" steps 1–3, inside the read-only contract of its slice prompt), stored in review-boss, not the repo. One per repo and agent; none means the built-in default. It is read when a brief is built, so it applies to runs started after it is saved. A card with one is marked _customised_; _Reset to default_ deletes it.
- **Review threads**: existing GitHub review comments on the PR.
- **Consolidation**: an agent that polishes the accepted drafts into the review. The _preview_ is the proposed review; a _posted review_ is what went to GitHub.
- **Explain**: a cached explanation of a selected range of lines.
- **Diagram / map**: the Cartographer's nodes, layers, groups and edges. _Layout_ is the user's drag positions; _Expand_ pulls in a node's neighbours.
- **Map view** (`web/mapView.ts`): the decisions behind the diagram as drawn, apart from React Flow (`DiagramCanvas` is its adapter). _Level of detail_ (`Detail`): how many levels of groups the zoom opens, plus the groups the user expanded or collapsed by hand, forgotten when the user zooms across a level. _Shift_: added to every drawn position so that, when the level of detail reflows the map, what was under the pointer stays put (`reanchor`). A drop on the compact map is saved as a layout change at the card's expanded place (`dropLayout`). A _fit target_ is what a re-frame shows: the open node and its neighbours, or the whole map at a viewport (`fitTarget`).
- **GitHub module** (`server/github.ts`): everything review-boss asks of GitHub, per repo: slug, open PRs, a PR, an issue, review comments, posting a review. Two adapters sit behind it: `ghGitHub` (the `gh` CLI) and `FakeGitHub` (tests). The slug is resolved once and cached.
