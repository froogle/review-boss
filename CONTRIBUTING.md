# Contributing to review-boss

Thanks for your interest. Bug reports, ideas and pull requests are welcome.

- **Bugs and ideas**: open an [issue](https://github.com/froogle/review-boss/issues). For a bug,
  say what you did, what you expected and what happened, plus your OS, Node.js version and
  whether agents ran headless or under hc.
- **Security problems**: please don't open a public issue; see [SECURITY.md](SECURITY.md).
- **Pull requests**: for anything beyond a small fix, open an issue first so we can agree the
  approach. Keep a PR to one change, and make sure `npm run quality` passes (CI runs it on
  every PR). `main` is protected, so all changes go through a pull request.

## Development

Use the Node.js version in `.nvmrc` (any Node.js >= 22.20 works).

```sh
npm ci
npm start        # builds the UI, starts the server on port 4317 (all interfaces), opens the browser
npm run dev      # hot reload: Vite HMR on 127.0.0.1:4317 (HOST overrides), API under `tsx watch` on 127.0.0.1:4318 (API_PORT overrides; proxied)
npm test         # Vitest: server (node) + web (jsdom) projects
npm run quality  # the mandatory gate, also run by CI: everything below, in order
npm run smoke:monaco [-- <dir>]  # production-builds web/smoke/monaco.html, checks syntax colours + diff tinting in headless Chromium (CHROME=<binary>), saves screenshots
```

`npm run quality` fails on the first problem and never changes files. Its steps, each runnable
on its own:

| Script                                | Checks                                                                     |
| ------------------------------------- | -------------------------------------------------------------------------- |
| `format:check` (`format` fixes)       | Prettier formatting                                                        |
| `typecheck`                           | TypeScript 7 `tsc` with the strict options in `tsconfig.json`              |
| `lint` (`lint:fix` fixes what it can) | ESLint, zero warnings (`eslint.config.js`)                                 |
| `deadcode`                            | knip: unused files, exports and dependencies                               |
| `architecture`                        | dependency-cruiser: cycles and the boundaries in `.dependency-cruiser.cjs` |
| `duplication`                         | jscpd, at most 3% duplicated source                                        |
| `test:coverage`                       | the test suite with coverage thresholds (`vitest.config.ts`)               |
| `build`                               | the production UI build                                                    |

Also: `npm run lint:advisory` (complexity and size metrics, not blocking),
`npm run audit:security` (`npm audit`, also a CI job), `npm run validate:release` (quality plus
audit), `npm run architecture:graph` (a Mermaid module graph in `reports/`).

## Cutting a release

Versions are semver `X.Y.Z` with no prerelease suffix (no `-rc.1`); releases are tagged `vX.Y.Z`.
On an up-to-date `main` with a clean tree (pushing to `main` directly needs the maintainer's
ruleset bypass):

```sh
npm version minor            # or patch / major: bumps package.json and package-lock.json, commits, tags vX.Y.Z
git push origin main --follow-tags
```

Pushing the tag runs the release workflow (`.github/workflows/release.yml`). On Node.js 22.20.0
and 26 it checks the tag with `scripts/checkReleaseTag.sh` (the tag is `v` + the `package.json`
version at that commit, has no prerelease suffix, and is on `main`), then runs
`npm run validate:release`. Only if all of that passes does it publish a GitHub Release with
generated notes. A tag that fails gets no release: fix the problem and cut the next version.
Run `scripts/checkReleaseTag.sh vX.Y.Z` before pushing to check the tag locally.

## Conventions

- **Tests**: `*.test.ts` under `server/` run in node; `*.test.tsx` under `web/` run in jsdom. Server tests go through HTTP (`buildApp(...).inject`) against a temp `home` dir; UI tests stub `fetch`.
- **Migrations**: append a SQL string to `migrations` in `server/db.ts`. Applied in order, tracked by `PRAGMA user_version`. Never edit a shipped one.
- **External commands**: take an `Exec` (from `server/exec.ts`) as a dependency, never call `child_process` directly, so tests can pass a stub.
- **Config/time**: pass `home`, `roots`, `now` into `buildApp`; don't read env or the clock inside modules.
- **Everything else** (TypeScript rules, untrusted data, errors, suppressions, dependencies): [docs/engineering/ENGINEERING_STANDARDS.md](docs/engineering/ENGINEERING_STANDARDS.md).

## Where things are documented

| Document                                                                               | What it covers                                                |
| -------------------------------------------------------------------------------------- | ------------------------------------------------------------- |
| [docs/engineering/ARCHITECTURE.md](docs/engineering/ARCHITECTURE.md)                   | the shape of the app, dependency rules, adding a module       |
| [docs/engineering/MODULES.md](docs/engineering/MODULES.md)                             | a file-by-file guide to `server/`, `shared/` and `web/`       |
| [docs/engineering/STYLING.md](docs/engineering/STYLING.md)                             | UI tokens, classes, themes and Monaco setup                   |
| [docs/engineering/ENGINEERING_STANDARDS.md](docs/engineering/ENGINEERING_STANDARDS.md) | TypeScript rules, untrusted data, errors, tests, suppressions |
| [GLOSSARY.md](GLOSSARY.md)                                                             | the domain vocabulary; use its terms in names                 |
| [docs/adr/](docs/adr/)                                                                 | decisions with lasting consequences                           |
| [docs/SPEC.md](docs/SPEC.md)                                                           | the original product specification                            |
| [AGENTS.md](AGENTS.md)                                                                 | instructions for coding agents working on this repo           |
