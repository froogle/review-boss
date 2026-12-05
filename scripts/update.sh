#!/usr/bin/env bash
# Move this checkout to a release of review-boss: the latest one, or the vX.Y.Z tag given.
# Fetches tags, checks out the tag detached, runs `npm ci` and builds the UI. During the install
# the previous node_modules waits in .update-backup (bin/review-boss restores it if the update
# fails); it is removed on success, and a copy left by an earlier run is cleared at the start.
# Refuses to run on a checkout with uncommitted or untracked changes. Output goes to the terminal and to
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
  # A copy left by an update that didn't finish belongs to whatever HEAD was then: never keep it.
  rm -rf .update-backup .update-trash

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
  local start; start="$(git rev-parse HEAD)"
  git -c advice.detachedHead=false checkout --quiet --detach "refs/tags/$tag"

  # Set the installed dependencies aside: going back restores them without the network
  # (bin/review-boss, ADR 0006). A directory holding only node_modules stays out of `git status`.
  # Only when HEAD moved: the launcher goes back (and restores) only then.
  if [ "$(git rev-parse HEAD)" != "$start" ] && [ -d node_modules ]; then
    mkdir .update-backup
    mv node_modules .update-backup/node_modules
  fi

  echo "Installing dependencies..."
  npm ci --no-audit --no-fund

  echo "Building the UI..."
  node_modules/.bin/vite build --logLevel warn

  # Renamed before deleting, so a run stopped mid-delete never leaves half a copy to restore.
  if [ -d .update-backup ]; then mv .update-backup .update-trash; fi
  rm -rf .update-trash || echo "warning: could not remove $repo/.update-trash"

  echo "Updated to $tag. Restart review-boss to run it."
}

mkdir -p "$home"
main "$@" 2>&1 | tee "$home/update.log"; exit
