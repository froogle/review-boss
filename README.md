# review-boss

**New here? Start with the [video overview](https://www.youtube.com/watch?v=3L8IT0u782Y).** It's the quickest way to see what review-boss does and how a review feels.

[![Watch the review-boss video overview on YouTube](https://img.youtube.com/vi/3L8IT0u782Y/hqdefault.jpg)](https://www.youtube.com/watch?v=3L8IT0u782Y)

review-boss is a local web app for reviewing GitHub pull requests (or your own uncommitted work) with a team of Claude reviewer agents. Pick a repo and a PR; review-boss checks it out into an isolated worktree, runs security, performance, standards and domain reviewers in parallel, draws a map of the part of the system the change touches, and turns their findings into draft comments beside the code. You read, edit, accept or discard them, and nothing reaches GitHub until you have previewed the review and confirmed it.

![A review session: agents and changed files on the left, the change map in the middle, draft comments on the right](docs/images/session.png)

![Code view: the diff with its draft comments beside the lines they belong to](docs/images/code-view.png)

## Features

- **Parallel reviewers**: Security, Performance, Code Quality / Standards and Domain Rules run side by side, plus any reviewers a repo defines itself (`.pr-review/reviewers/*.md`). Each one's status, findings, tokens and transcript are in the left rail.
- **Rules from the project**: reviewers follow the repo's own `CLAUDE.md` / `AGENTS.md` (root and nested), `docs/adr/`, linter configs and `.pr-review/rules/`, falling back to bundled default packs. The Domain reviewer says so when a repo has no domain rules instead of passing.
- **Change map**: the Cartographer agent draws the area under review as layers and feature groups, with changed parts highlighted. Click a box to open its files; expand a box to pull in its neighbours. A base map per repo is cached and reused.
- **Code view**: Monaco diffs with syntax highlighting, existing GitHub review threads inline, draft comments in the margin next to their lines, and "Explain this code" on any selection.
- **Draft queue**: suggested drafts from every reviewer plus your own comments, with severities and suggested fixes. Accept, edit or discard each.
- **Posting**: Claude de-duplicates and tidies the accepted drafts (your own are only typo-fixed unless you ask), you preview and edit the result, then it is posted as one GitHub review (Comment, Request changes or Approve) as your `gh` user.
- **Local mode**: "Review my changes" reviews your working tree (unpushed commits plus staged, unstaged and untracked files) against a base you pick, without touching your checkout. Export the review as Markdown instead of posting.
- **PR updates**: when the PR gets new commits, a banner offers to rebase the session, re-anchor drafts and re-run only the reviewers whose files changed.
- **Sessions persist** in SQLite, so you can close the browser and resume later. Twelve colour themes and a text-size setting.

![Picking a PR: open PRs with filters, or paste a URL or number](docs/images/pick-a-pr.png)

## Requirements

- Linux or macOS
- Node.js >= 22.20 and npm
- git
- [GitHub CLI](https://cli.github.com) (`gh`), logged in (`gh auth login`)
- [Claude Code](https://docs.claude.com/en/docs/claude-code) (`claude`), logged in
- Optional: `hc` (herdr-core). When it is on your PATH, its server answers and its terminals can start `claude`, each agent runs as an interactive `claude` in an hc terminal you can attach to; otherwise agents run headless with `claude -p`.

## Install

```sh
git clone https://github.com/froogle/review-boss.git
cd review-boss
scripts/update.sh
scripts/install.sh
```

`scripts/update.sh` moves the checkout to the latest release (it needs `gh`, logged in). `scripts/install.sh` checks the prerequisites, runs `npm ci`, builds the UI and links `~/.local/bin/review-boss` to `bin/review-boss` in the checkout (it warns if `~/.local/bin` is not on your PATH). No root needed. `scripts/install.sh --uninstall` removes the launcher and leaves your data in `~/.review-boss` alone. To update later, see [Updating](#updating).

## Updating

Stop review-boss, then in the checkout run:

```sh
scripts/update.sh          # the latest release
scripts/update.sh v0.2.0   # a specific release, e.g. to go back one
```

It fetches the release tags, checks out the release, runs `npm ci` and builds the UI, and writes its output to `~/.review-boss/update.log` (in `REVIEW_BOSS_HOME` when set). It refuses to run when the checkout has uncommitted changes, so it can't overwrite your edits. If it fails, it keeps your previous dependencies in `.update-backup/` until the next run. Start `review-boss` again when it's done.

If you cloned `main` before releases existed, your checkout has no `scripts/update.sh` yet: run `git pull` once, then `scripts/update.sh`. From then on you get the update banner.

When a newer release is out, a banner says so. It offers an **Update & restart** button when review-boss was started with the `review-boss` command and the checkout is a clean copy of its release (HEAD at the `v<version>` tag, no local changes). Otherwise the banner says why and points at `scripts/update.sh`. The button waits while agents are running. It restarts review-boss into the new release and the page reloads when it's back. If the update fails, review-boss goes back to the previous release and the banner names the log. In releases after v0.1.1, going back doesn't need the network. If you started review-boss from v0.1.1 or earlier, going back still reinstalls the dependencies and needs the network until you next start review-boss by hand. See [ADR 0006](docs/adr/0006-self-update-via-the-launcher.md).

## Usage

```sh
review-boss                     # start the server and open the browser
review-boss --host 127.0.0.1    # only reachable from this machine
review-boss --port 5000 --no-open
review-boss --version           # print the version
review-boss --help
```

| Flag            | Default                     | Meaning                                                                                                                                                      |
| --------------- | --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `--host <addr>` | `0.0.0.0` (every interface) | Address to bind (env `HOST`)                                                                                                                                 |
| `--port <n>`    | `4317`                      | Port (env `PORT`)                                                                                                                                            |
| `--no-open`     |                             | Don't open the browser (env `REVIEW_BOSS_NO_OPEN`)                                                                                                           |
| `--version`     |                             | Print the version and exit                                                                                                                                   |
| `--rebuild`     |                             | Rebuild the UI before starting. The launcher already rebuilds when files under `web/`, `vite.config.ts` or `package-lock.json` are newer than the last build |

At startup it prints the localhost URL and, when bound to every interface, each network URL.

**Reviewing a PR**

1. Pick a repo. review-boss lists the git repos under your repo folders (Settings, or `REVIEW_BOSS_ROOTS`; default `~/develops`).
2. Choose **Open a PR**, then pick one from the list (filters: mine, review requested, assigned to me, draft/ready, and so on) or paste a PR URL or number.
3. review-boss fetches the PR head into a worktree under `~/.review-boss/worktrees/` and starts the reviewers and the Cartographer. At most five agents run at once.
4. Explore the map, open code, read findings and work through the draft queue. Re-run a reviewer with extra instructions, or **Re-run everything**.
5. **Post review…**: preview the consolidated review, edit it, pick Comment / Request changes / Approve and confirm.
6. **Close session** removes the worktree.

**Reviewing your own changes**: after picking a repo choose **Review my changes**, pick a base (default: the merge-base with the remote's default branch) and start. review-boss snapshots your working tree into a commit object and reviews that; your branch, index, files and stash are never modified. **Refresh snapshot** picks up later edits, and **Export review** gives you the result as Markdown.

**Updates**: when a newer release is out, a banner at the top of every page says so, with its release notes and **Skip this version**. See [Updating](#updating).

Keyboard: `[` and `]` show or hide the left and right panels; Esc leaves the code view; with focus in the drafts panel, `a` / `d` accept / discard the current suggestion and `j` / `k` move between drafts.

## Configuration

**Settings** (gear icon): theme, text size, repo folders to scan (saved folders replace `REVIEW_BOSS_ROOTS`), scan depth and **Check for updates** (on by default; when off, review-boss never asks GitHub for releases). The panel also shows the running version.

**Environment variables**

| Var                   | Default                       | Purpose                                                                                                                                                                                                                                                                                                                                                                                  |
| --------------------- | ----------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `REVIEW_BOSS_HOME`    | `~/.review-boss`              | App data: SQLite database, worktrees, agent run files                                                                                                                                                                                                                                                                                                                                    |
| `REVIEW_BOSS_ROOTS`   | `~/develops`                  | Colon-separated folders scanned for git repos, used until folders are saved in Settings                                                                                                                                                                                                                                                                                                  |
| `HOST`                | `0.0.0.0`                     | Bind address (`--host` wins)                                                                                                                                                                                                                                                                                                                                                             |
| `PORT`                | `4317`                        | Port (`--port` wins)                                                                                                                                                                                                                                                                                                                                                                     |
| `REVIEW_BOSS_NO_OPEN` | unset                         | Set to skip opening the browser (same as `--no-open`)                                                                                                                                                                                                                                                                                                                                    |
| `REVIEW_BOSS_RUNNER`  | `hc` if available, else `cli` | `hc` runs each agent as an interactive `claude` in a herdr-core terminal named `review-<pr>-<agent>-<repo hash>`; `cli` runs `claude -p`. Unset, the server uses hc when `hc` is on PATH, its server answers and its terminals can start `claude`, else the CLI, logging why (the Agents rail then shows "Headless agents · hc unavailable"). See [ADR 0002](docs/adr/0002-hc-runner.md) |

With the hc runner, a running agent's card has **Open in terminal**. The server runs `xdg-terminal-exec hc attach <name>`, which opens your default terminal emulator, and the card also shows the `hc attach <name>` command so you can run it by hand if no window opens. Ctrl+\ detaches. The run ends, and its terminal is killed, as soon as claude finishes its first turn, so steer it before then. Token usage and the transcript come from the session log claude writes under `~/.claude/projects/`, which is deleted when the run ends. The run also says yes to claude's "trust this folder" prompt, which claude records for the repo in `~/.claude.json`; that entry is removed again when the last run in the repo ends, unless you had trusted the repo yourself. Cards show tokens, not cost.

**Per-repo configuration** lives in `.pr-review/` in the reviewed repo and is always read from the PR's **base** commit, so a PR can't change the rules it is reviewed by:

```
.pr-review/
  config.json            # models, timeouts, exclusions, allowed commands per reviewer
  rules/
    domain/*.md          # domain rules for the Domain reviewer
    security/*.md        # extra or overriding rules for a built-in reviewer
    performance/*.md
    standards/*.md
  reviewers/*.md         # extra reviewers
```

`.pr-review/config.json` (every key optional; unknown keys are an error shown in the UI):

```json
{
  "reviewers": {
    "security": { "model": "sonnet", "timeoutMinutes": 30 },
    "standards": { "allowedCommands": ["npm run lint"] }
  },
  "exclusions": ["**/*.snap"],
  "largePrThreshold": 5000
}
```

Keys under `reviewers`: `security`, `performance`, `standards`, `domain`, `cartographer`, plus any extra reviewer's key (below). `exclusions` are added to the default large-PR exclusions; `"!<glob>"` removes the default written exactly that way (e.g. `"!**/package-lock.json"` to review the lockfile; the defaults are listed in `server/review/largePr.ts`). Each allowed command is plain words (no shell operators, quotes, wildcards or colons) and becomes a `Bash(<cmd>:*)` rule for that reviewer only, still in `dontAsk` mode inside the sandbox (read-only worktree, no network).

Extra reviewers: each `.pr-review/reviewers/<key>.md` at the **base** commit is one more reviewer, run alongside the built-ins with the same prompt contract, output schema, verdict colours and suggested drafts, and its own card. The file name is the key (lowercase letters, digits, `-`, `_`), which is also its key under `reviewers` in `config.json` and its `.pr-review/rules/<key>/` folder. The name is front matter `name:` if present, else the first `# Heading`, else the key. The rest of the file is the reviewer's instructions. Default model `sonnet`; model, timeout and allowed commands come only from `config.json` (front matter other than `name` is refused, so a prompt file can't grant itself tools). Files named after a built-in agent (`security`, `performance`, `standards`, `domain`, `cartographer`) or otherwise unusable are not run and are listed as errors in the rail.

```markdown
---
name: Accessibility
---

Check every new interactive element has an accessible name and keyboard support.
```

## Security model

- **Agents only read.** Each reviewer is a `claude` process with an explicit tool allowlist (read, search and read-only git), in `dontAsk` permission mode (anything not allowed is refused, never prompted), inside Claude Code's sandbox with writes to the worktree denied and no network. A repo can allow specific extra commands per reviewer in `.pr-review/config.json`; they run under the same sandbox. Bypass-permissions mode is never used. See [ADR 0001](docs/adr/0001-claude-cli-reviewer-flags.md).
- **Your own Claude setup stays out.** Agents run without your user-level settings, `CLAUDE.md`, hooks, plugins or MCP servers; only the reviewed project's files and the reviewer prompt apply.
- **The PR can't rewrite its own rules.** Rules, `CLAUDE.md` / `AGENTS.md`, extra reviewers and `.pr-review/config.json` are read from the base commit, not the PR head. PR text, code and comments are treated as untrusted data in the prompts, and agent output is rendered without raw HTML or images.
- **Your checkout is never touched.** PRs are reviewed in separate worktrees under `REVIEW_BOSS_HOME`; local mode snapshots your working tree without changing HEAD, the index, files or stash.
- **Nothing is posted without you.** The review goes to GitHub only after the preview and your confirmation, as your `gh` user.
- **Updates come from the official releases.** Update & restart installs only the latest GitHub release of froogle/review-boss, from its tag; tags aren't signed. Anyone who can reach the server can start that update, and the request is JSON-only, so a web page you visit can't. See [SECURITY.md](SECURITY.md) and [ADR 0006](docs/adr/0006-self-update-via-the-launcher.md).
- **No authentication.** The server binds `0.0.0.0` by default so you can reach it from your other machines (e.g. over Tailscale), and anyone who can reach the port can use it, including posting reviews as you. Only run it on a trusted network, or pass `--host 127.0.0.1` to keep it local. It is a single-user tool.

## Contributing

Bug reports, ideas and pull requests are welcome. [CONTRIBUTING.md](CONTRIBUTING.md) covers
setting up a development checkout, the quality gate every change must pass, and where the
architecture, module, styling and engineering docs live. Please report security problems
privately: see [SECURITY.md](SECURITY.md).

## License

MIT, (c) 2026, Peter Wright. See [LICENSE](LICENSE).

## Credits

(c) 2026, Peter Wright.
