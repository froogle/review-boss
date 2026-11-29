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

Only the latest `main` is supported. Fixes are not backported.

## Known, accepted risks

- **No authentication.** The server binds every interface by default, and anyone who can reach
  its port can use it, including posting reviews as you. Run it only on a trusted network, or pass
  `--host 127.0.0.1`. Reports that only restate this are out of scope.
