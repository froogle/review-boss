#!/usr/bin/env bash
# Move this checkout to a release of review-boss: the latest one, or the vX.Y.Z tag given.
# Fetches tags, checks out the tag detached, runs `npm ci` and builds the UI. Refuses to run
# on a checkout with uncommitted or untracked changes. Output goes to the terminal and to
# update.log in the review-boss home (REVIEW_BOSS_HOME, default ~/.review-boss), one run per file.
# Restart review-boss afterwards. Usage: scripts/update.sh [vX.Y.Z]
set -euo pipefail

repo="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd -P)"
home="${REVIEW_BOSS_HOME:-$HOME/.review-boss}"

fail() { echo "error: $*" >&2; exit 1; }

# The checkout replaces this file mid-run, so all the work happens in main, which bash has
# fully read before it starts; the last line runs it and exits.
main() {
  cd "$repo"
  if [ -n "$(git status --porcelain)" ]; then
    fail "$repo has uncommitted or untracked changes; commit, stash or remove them first"
  fi

  local tag="${1:-}"
  if [ -z "$tag" ]; then
    echo "Asking GitHub for the latest release..."
    # github.com by name: a GH_HOST set for another host mustn't redirect the lookup.
    tag="$(gh release view --repo github.com/froogle/review-boss --json tagName --jq .tagName)"
  fi
  [[ "$tag" =~ ^v[0-9]+\.[0-9]+\.[0-9]+$ ]] || fail "not a release tag: $tag"

  echo "Updating to $tag..."
  git fetch --quiet --tags origin
  git rev-parse --verify --quiet "refs/tags/$tag^{commit}" >/dev/null || fail "no such tag: $tag"
  git -c advice.detachedHead=false checkout --quiet --detach "refs/tags/$tag"

  echo "Installing dependencies..."
  npm ci --no-audit --no-fund

  echo "Building the UI..."
  node_modules/.bin/vite build --logLevel warn

  echo "Updated to $tag. Restart review-boss to run it."
}

mkdir -p "$home"
main "$@" 2>&1 | tee "$home/update.log"; exit
