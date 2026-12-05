# Security policy

review-boss runs Claude agents against code you didn't write and posts to GitHub as you, so
security reports are taken seriously. The design is described in the README's
[Security model](README.md#security-model).

## Reporting a vulnerability

Please report vulnerabilities privately through GitHub:
[Report a vulnerability](https://github.com/froogle/review-boss/security/advisories/new). Don't
open a public issue.

Useful things to include: what an attacker controls (a PR's code or text, a repo's
`.pr-review/` files, network access to the server, ...), what they can make happen, and the steps
to reproduce it.

## Supported versions

Only the latest release is supported. Fixes are not backported: update to the latest release
(README "Updating").

## Updates: trust model

Update & restart (and `scripts/update.sh`) install releases of
[froogle/review-boss](https://github.com/froogle/review-boss): the version is GitHub's latest
release, and the code is that release's `vX.Y.Z` tag, fetched over git from the checkout's
`origin`. Tags are not signed and not verified, so whoever can publish a release or a tag there can
ship code to every install that updates. See [ADR 0006](docs/adr/0006-self-update-via-the-launcher.md).

- **Who can start an update.** Anyone who can reach the server (see "No authentication" below),
  but only to the latest release: the server refuses any other version.
- **JSON only.** `POST /api/update/apply` accepts `application/json` only. A cross-site "simple"
  form post can't send that without a CORS preflight, which the server doesn't answer, so a web page
  you visit can't trigger an update. Don't relax this route to accept form posts.

## Known, accepted risks

- **No authentication.** The server binds every interface by default, and anyone who can reach
  its port can use it, including posting reviews as you. Run it only on a trusted network, or pass
  `--host 127.0.0.1`. Reports that only restate this are out of scope.
