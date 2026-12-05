#!/usr/bin/env bash
# Checks that a tag can become a release: it is vX.Y.Z (no prerelease suffix), the package.json
# version at the tagged commit is X.Y.Z, and the commit is on origin/main. Run in the checkout,
# with main fetched; the release workflow runs it before anything else. Exits non-zero with
# the reason otherwise. Usage: scripts/checkReleaseTag.sh vX.Y.Z
set -euo pipefail

fail() { echo "error: $*" >&2; exit 1; }

tag="${1:-}"
[[ "$tag" =~ ^v[0-9]+\.[0-9]+\.[0-9]+$ ]] || fail "$tag is not a release tag (vX.Y.Z)"
git rev-parse --verify --quiet "refs/tags/$tag^{commit}" >/dev/null || fail "no such tag: $tag"
git rev-parse --verify --quiet origin/main >/dev/null ||
  fail "origin/main hasn't been fetched; fetch it (the workflow checks out with fetch-depth: 0)"

version="$(git show "$tag:package.json" | node -p 'JSON.parse(require("fs").readFileSync(0, "utf8")).version')"
[ "$tag" = "v$version" ] || fail "tag $tag does not match the package.json version $version at that commit"
git merge-base --is-ancestor "$tag" origin/main || fail "$tag is not on origin/main"
echo "$tag is a release tag."
