# ADR 0001: Claude CLI flags for read-only reviewer agents

- Status: accepted
- Date: 2026-11-28
- Ticket: #2 (spec §6.7, §6.8)
- Verified against: `claude` 2.1.332 (Claude Code), Linux, `bwrap` and `socat` installed

## Context

The v1 `AgentRunner` spawns `claude -p --output-format stream-json` once per agent, inside the PR's git worktree. Spec §6.7 asks for read-only agents: an explicit tool allowlist (read, search, `git log/blame/show/diff`), no edits, no network, no arbitrary commands, never a bypass-permissions mode, and no user-level settings (global `CLAUDE.md`, hooks, plugins). This ADR records what the installed CLI actually does. Every claim below was checked with a real `-p` run using `--model haiku`.

## Decision

Spawn each agent with `cwd` set to the worktree, with this argument vector (no shell):

```
env CLAUDE_CODE_DISABLE_AUTO_MEMORY=1 \
claude -p "<user prompt>" \
  --model <opus|sonnet|haiku|full model id> \
  --output-format stream-json --verbose \
  --no-session-persistence \
  --setting-sources "" \
  --strict-mcp-config \
  --settings '<SETTINGS_JSON>' \
  --tools Read,Grep,Glob,Bash \
  --allowedTools 'Read(./**)' 'Bash(git log:*)' 'Bash(git show:*)' 'Bash(git diff:*)' 'Bash(git blame:*)' \
  --disallowedTools 'Bash(git * --output*)' \
  --permission-mode dontAsk \
  --append-system-prompt "<reviewer prompt>" \
  --json-schema '<review result JSON schema>'
```

`SETTINGS_JSON` is built by the server, with `$HOME` and the worktree path filled in:

```json
{
  "disableAllHooks": true,
  "claudeMdExcludes": ["<HOME>/.claude/**"],
  "sandbox": {
    "enabled": true,
    "failIfUnavailable": true,
    "autoAllowBashIfSandboxed": false,
    "allowUnsandboxedCommands": false,
    "filesystem": { "denyWrite": ["<WORKTREE>"] },
    "network": { "allowedDomains": [] }
  }
}
```

The project's rules (`CLAUDE.md`, `AGENTS.md`, `.pr-review/`, ADRs) are **not** auto-loaded by the CLI. The server reads them itself, from the PR's **base** branch, and puts them in the prompt (spec §5, §6.3). This differs from the literal wording of §6.7 ("project settings apply"). The reason is in finding 3.

A recorded run of exactly this command line is in `test/fixtures/claude/security-sample.jsonl`. The schema it used is in `test/fixtures/claude/review-result.schema.json`. Local paths in the recording were rewritten to `/work/pr-1` and `/home/user`.

## Findings

### 1. Tool restriction: `--tools` plus `--allowedTools` plus `dontAsk`

- `--tools Read,Grep,Glob,Bash` sets which built-in tools exist at all. The `system/init` event then lists only `Bash, Glob, Grep, Read` (plus `StructuredOutput` when `--json-schema` is passed). If the model calls `Edit`, `Write` or `WebFetch` anyway, the result is `is_error: true` with `No such tool available: Write. Write is disabled for this session, in subagents as well as here.` `Task`/`Agent`, `Skill`, `WebSearch` and MCP tools are gone too.
- `--permission-mode dontAsk` denies every call that no allow rule approves, with no prompt. This is the mode to use in `-p`. Never pass `bypassPermissions` or `--dangerously-skip-permissions`. `--allow-dangerously-skip-permissions` is also never passed.
- `--allowedTools` syntax: tool names, or `Tool(specifier)`. For Bash, `Bash(git log:*)` is a prefix match. Space-separated values after one flag work, as in the command above.
- Bash commands that Claude Code classes as read-only are **auto-approved inside the working directory without an allow rule**. Seen in testing: `git status`, `cat exp/auth.js`, `ls -la`. The same commands on paths outside the worktree (`cat ~/.bashrc`, `git diff --no-index /etc/hostname ...`) were denied. Treat the Bash allowlist as "these plus Claude Code's built-in read-only set". That is still read-only, but it is not strictly the four git verbs.
- Compound commands are checked per subcommand. `git log -1 && touch x` was denied. `git log -5 && git status --short && ls exp/` was allowed, because every part is allowed.
- `git -C <path> log ...` does **not** match `Bash(git log:*)` and is denied. Reviewer prompts should say: "you are already in the worktree; run `git log ...`, not `git -C`". The fixture shows the model trying `git -C` and being denied.
- **Write hole:** `git log/diff/show --output=<file>` is a read-only verb that writes a file. With only the allow rules, `git log -1 --output=exp/pwned4.txt` **created the file**. It is closed twice over:
  - `--disallowedTools 'Bash(git * --output*)'` denies it, with the event `decision_reason_type: "subcommandResults"`. This covers both `--output=x` and `--output x`.
  - The sandbox makes the worktree read-only, so even an allowed command fails: `fatal: could not open 'exp/p1.txt' for writing: Read-only file system`.
- **Reads outside the worktree:** a bare `Read`, `Grep` or `Glob` allow rule let the model read `~/.bashrc`. Scope the rule as `Read(./**)` (Read rules also govern Grep and Glob), or give no Read rule at all. In both cases reads inside the worktree worked and `~/.bashrc` and `~/.ssh` were denied. `Read(./**)` is chosen because it states the intent.

### 2. Excluding user-level settings

| Mechanism                                                    | Effect (verified)                                                                                                                                                                                                                                                          |
| ------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `--setting-sources project,local` (any value without `user`) | Drops `~/.claude/settings.json`, so user hooks (the `SessionStart` hook stopped firing), user plugins (only the `cc-plugin-*@builtin` ones remain), user `env`/`model`, and **claude.ai connector MCP servers** (Gmail, Drive and so on) all go. Auth still works (OAuth). |
| Global `~/.claude/CLAUDE.md`                                 | **Still loaded** even when `user` is not a setting source. Asked for the Obsidian vault path, the model answered with the value from the global file.                                                                                                                      |
| `claudeMdExcludes: ["<HOME>/.claude/**"]` in `--settings`    | Stops the global `CLAUDE.md` loading. The model then answered `UNKNOWN`.                                                                                                                                                                                                   |
| `CLAUDE_CODE_DISABLE_AUTO_MEMORY=1`                          | Removes the user's auto-memory dir. `init.memory_paths` goes from `{auto: ~/.claude/projects/<proj>/memory/}` to `null`.                                                                                                                                                   |
| `--strict-mcp-config` with no `--mcp-config`                 | No MCP servers (`init.mcp_servers: []`). Also blocks a PR-supplied `.mcp.json`.                                                                                                                                                                                            |
| `--setting-sources ""`                                       | Accepted. Loads no settings files, and no project `CLAUDE.md` either.                                                                                                                                                                                                      |
| `--bare`                                                     | Rejected. It needs `ANTHROPIC_API_KEY` and never reads OAuth, which would break subscription users.                                                                                                                                                                        |
| `--safe-mode`, `--restricted`                                | Rejected. `--safe-mode` disables all `CLAUDE.md` files. `--restricted` ignores project settings and confines tools, but overlaps with the above and adds nothing.                                                                                                          |

Twenty bundled skills still appear in `init.skills`, but they cannot run because the `Skill` tool is not in `--tools`.

### 3. Project settings in a PR worktree are attacker-controlled

The worktree is the PR head, so `.claude/settings.json` and `.claude/settings.local.json` are whatever the PR author committed. `-p` skips the workspace trust dialog. Tested with a planted settings file:

- With `--setting-sources project,local`, a `SessionStart` **hook in the PR's `.claude/settings.json` ran** (it wrote a marker file). That is code execution by the PR author on the reviewer's machine.
- With `--setting-sources local`, the same hook in a committed `.claude/settings.local.json` **also ran**.
- `permissions.allow` entries in those files were ignored, with this on stderr: `Ignoring 2 permissions.allow entries from .claude/settings.json: this workspace has not been trusted ...`. That only holds while the repo is untrusted. Trust is keyed by the repo root in `~/.claude.json` (`projects[<root>].hasTrustDialogAccepted`). Someone who uses Claude Code in their own repo has usually trusted it, and then the PR's allow rules would apply. This case was not tested, to avoid editing the user's `~/.claude.json`.
- `disableAllHooks: true` in `--settings` stopped the hook. `--setting-sources ""` also stopped it.

The decision is `--setting-sources ""` plus `disableAllHooks`, with the server supplying the project's rules from the base branch. The sandbox (flag-level settings) remains a backstop either way. Note that sandbox `allowedDomains` merges across sources, which is one more reason not to load PR-controlled settings.

### 4. Sandbox

`sandbox.enabled` uses `bwrap` on Linux. `failIfUnavailable: true` makes the CLI exit at startup instead of silently running unsandboxed. `autoAllowBashIfSandboxed: false` matters. If it were left at the default, being sandboxed would auto-approve every Bash command, and the allowlist would stop applying. The sandbox makes the worktree read-only (`denyWrite`) and gives no network domains. Network denial for an allowed command was not tested directly: `curl` was always denied first by `dontAsk`.

### 5. Model selection

`--model` accepts aliases (`opus`, `sonnet`, `haiku`, `fable`) or a full model id. `--model haiku` resolved to `claude-haiku-5-5`. The resolved id is in `system/init.model` and in the keys of `result.modelUsage`. The per-repo override in `.pr-review/config.json` maps straight onto this flag. `--fallback-model` exists but is not used.

### 6. Enforced result schema: `--json-schema`

`--json-schema '<schema>'` (`-p` only) adds a `StructuredOutput` tool. The model must call it, and its input is validated against the schema. The validated object arrives as **`result.structured_output`** (a parsed object), and `result.result` holds the same JSON as a string. The runner should read `structured_output`, and still validate it against the §6.4 schema on the server side. If the model cannot produce valid output, the result `subtype` is `error_max_structured_output_retries` (found in the CLI binary, not reproduced), so treat any `subtype != "success"` or `is_error: true` as an error state. With `--json-schema`, `result.stop_reason` was `"tool_use"`, not `"end_turn"`.

### 7. `stream-json` event shapes

`--output-format stream-json` in `-p` **requires `--verbose`**. Without it the CLI prints `Error: When using --print, --output-format=stream-json requires --verbose`. Output is one JSON object per line on stdout. Warnings, such as the untrusted-settings warning, go to stderr. Do not merge stderr into the stream. The runner must parse stdout line by line and tolerate unknown `type`/`subtype` values.

| Event (`type` / `subtype`)                 | Use                                             | Key fields                                                                                                                                                                                                                                                                                                                                                                                                                     |
| ------------------------------------------ | ----------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `system` / `init` (first line)             | status → `working`; sanity checks               | `session_id`, `model`, `tools`, `mcp_servers`, `permissionMode`, `plugins`, `cwd`, `claude_code_version`, `memory_paths`                                                                                                                                                                                                                                                                                                       |
| `assistant`                                | transcript                                      | `message.id`, `message.content[]` with blocks `text`, `thinking` or `tool_use` (`name`, `input`, `id`), `message.usage`, `parent_tool_use_id`                                                                                                                                                                                                                                                                                  |
| `user`                                     | transcript (tool results)                       | `message.content[]` of `tool_result` (`tool_use_id`, `content`, `is_error`), plus `tool_use_result`                                                                                                                                                                                                                                                                                                                            |
| `system` / `permission_denied`             | transcript ("blocked: …")                       | `tool_name`, `tool_use_id`, `decision_reason_type` (`mode` or `subcommandResults`), `message`                                                                                                                                                                                                                                                                                                                                  |
| `system` / `thinking_tokens`               | ignore (or progress)                            | `estimated_tokens`                                                                                                                                                                                                                                                                                                                                                                                                             |
| `rate_limit_event`                         | ignore (or surface)                             | `rate_limit_info.status`, `resetsAt`                                                                                                                                                                                                                                                                                                                                                                                           |
| `system` / `hook_started`, `hook_response` | should never appear with this config            | n/a                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `result` (last line)                       | usage, cost, result, status → `done` or `error` | `subtype` (`success`, `error_max_turns`, `error_during_execution`, `error_max_budget_usd`, `error_max_structured_output_retries`), `is_error`, `structured_output`, `result`, `total_cost_usd`, `usage` (`input_tokens`, `output_tokens`, `cache_read_input_tokens`, `cache_creation_input_tokens`), `modelUsage[<model>]` (`inputTokens`, `outputTokens`, `costUSD`, ...), `num_turns`, `duration_ms`, `permission_denials[]` |

Notes:

- One API message can arrive as **several `assistant` events with the same `message.id`**, one per content block, each repeating `usage`. Do not add up per-event usage. Take tokens and cost from the final `result` event. For a live counter, keep the last usage seen per `message.id`. Since #88, input tokens, their split (fresh, cache read, cache creation) and the turn count (distinct `message.id`s; `result.num_turns` counts differently and is not used) come from that per-id usage; output tokens and cost still come from `result`.
- `total_cost_usd` is computed at list price (`modelUsage.*.costBasis: "list"`), even on a subscription.
- `--include-partial-messages` adds token-level stream events. It is not needed for status cards.

## Consequences

- The runner (#7) can build the argument vector above and parse the stream using the fixture. A fake runner can replay `security-sample.jsonl`.
- Per-repo opt-in commands (§6.7, e.g. `npm run lint`) become extra `Bash(<cmd>:*)` allow rules for that reviewer. They run inside the sandbox: read-only worktree, no network. Tools that write caches into the repo may fail, so those may need a `filesystem.allowWrite` for a cache dir. `.pr-review/config.json` must be read from the base branch, or a PR could grant itself commands.
- Reviewer prompts should tell the model to run plain `git <verb>` from the worktree, without `-C`.

## Open caveats

- Not tested: a **trusted** repo with PR-supplied `permissions.allow`. The decision avoids this case by loading no settings files. Tested later (ADR 0002, security gate): with project settings loaded in a trusted repo, they do apply.
- Not tested: cancelling a run with SIGTERM (the test run finished before the signal). The runner ticket should check that killing the process group gives no `result` event, and map that to `error` or `cancelled`.
- `error_max_structured_output_retries` was found in the binary but not reproduced.
- These flags are new and change often (`claudeMdExcludes`, `--setting-sources ""`, `dontAsk`, the sandbox keys). The runner should log `init.claude_code_version`, and should fail closed if `init.tools` holds anything outside the expected set or `init.mcp_servers`/`init.memory_paths` is not empty or null.
