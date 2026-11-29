# Design and simplicity

- No dead code, commented-out code, debug output, or TODOs without an issue.
- No duplicate of logic that already exists in the codebase; reuse the existing helper.
- No speculative abstraction, configuration or flexibility the change doesn't need.
- Functions and modules do one thing.
- Public interfaces, types and API responses stay backwards compatible, or the break is intended and called out.
