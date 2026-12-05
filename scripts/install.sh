#!/usr/bin/env bash
# Install review-boss for the current user: checks prerequisites, installs dependencies,
# builds the UI and links ~/.local/bin/review-boss to bin/review-boss in this checkout.
# To update, run scripts/update.sh. `scripts/install.sh --uninstall` removes the launcher. No root needed.
set -euo pipefail

repo="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd -P)"
bin_dir="$HOME/.local/bin"
link="$bin_dir/review-boss"
launcher="$repo/bin/review-boss"

fail() { echo "error: $*" >&2; exit 1; }

case "${1:-}" in
  --uninstall)
    if [ -L "$link" ]; then
      rm "$link"
      echo "Removed $link. App data in ~/.review-boss is left alone."
    elif [ -e "$link" ]; then
      fail "$link is not a symlink made by this script; remove it yourself"
    else
      echo "Nothing to remove: $link does not exist."
    fi
    exit 0 ;;
  -h|--help) echo "Usage: scripts/install.sh [--uninstall]"; exit 0 ;;
  "") ;;
  *) fail "unknown option: $1 (usage: scripts/install.sh [--uninstall])" ;;
esac

echo "Checking prerequisites..."
command -v node >/dev/null || fail "node is not installed (see \"engines\" in package.json for the version)"
# shellcheck disable=SC2016 # JavaScript, not shell
node -e '
  const want = require(process.argv[1]).engines.node.replace(/^>=/, "").split(".").map(Number);
  const have = process.versions.node.split(".").map(Number);
  for (let i = 0; i < 3; i++) {
    if (have[i] > want[i]) process.exit(0);
    if (have[i] < want[i]) {
      console.error(`error: node ${process.versions.node} is too old, need >=${want.join(".")}`);
      process.exit(1);
    }
  }' "$repo/package.json" || exit 1
command -v npm >/dev/null || fail "npm is not installed"
command -v git >/dev/null || fail "git is not installed"
command -v gh >/dev/null || fail "gh (GitHub CLI) is not installed: https://cli.github.com"
gh auth status >/dev/null 2>&1 || fail "gh is not authenticated: run 'gh auth login'"
command -v claude >/dev/null || fail "claude (Claude Code CLI) is not installed: https://docs.claude.com/en/docs/claude-code"
command -v hc >/dev/null || echo "note: hc (herdr-core) not found; agents will run headless with 'claude -p'."

echo "Installing dependencies..."
(cd "$repo" && npm ci --no-audit --no-fund)

echo "Building the UI..."
(cd "$repo" && node_modules/.bin/vite build --logLevel warn)

mkdir -p "$bin_dir"
if [ -e "$link" ] && [ ! -L "$link" ]; then
  fail "$link exists and is not a symlink; move it away and re-run"
fi
ln -sfn "$launcher" "$link"
echo "Installed $link -> $launcher"

case ":$PATH:" in
  *":$bin_dir:"*) ;;
  *) echo "warning: $bin_dir is not on your PATH. Add it, e.g. in ~/.bashrc:"
     echo "  export PATH=\"\$HOME/.local/bin:\$PATH\"" ;;
esac
echo "Run 'review-boss' to start (--help for options)."
