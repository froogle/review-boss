# Errors and tests

- Errors are handled or propagated, never swallowed (empty `catch`, unawaited promise, ignored exit code). Messages say what failed.
- Behaviour changes come with tests that exercise the behaviour through a public interface, not implementation details.
- Tests are deterministic: no reliance on wall-clock time, ordering, the network or shared state.
- A bug fix includes a test that fails without the fix.
