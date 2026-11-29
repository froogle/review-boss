# Following the codebase

- Project conventions (CLAUDE.md, AGENTS.md, ADRs, CONTRIBUTING, linter and formatter configs) win over these defaults. Never flag something the project's own linter or formatter config explicitly allows or turns off.
- Don't report what a linter or formatter in the repo would already catch, or pure formatting.
- New code matches the style and patterns of the code around it: naming, file layout, error handling, module boundaries.
- Names say what things are; no misleading names, no abbreviations the codebase doesn't already use.
