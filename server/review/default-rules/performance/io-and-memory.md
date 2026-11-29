# I/O, memory and concurrency

- No blocking or synchronous I/O on a request path or the event loop (`readFileSync`, synchronous HTTP, `sleep`).
- Large files and responses are streamed, not read fully into memory.
- Caches, maps and queues that grow with input have a bound or eviction.
- Listeners, timers, subscriptions, file handles and connections are cleaned up.
- Network calls have timeouts; retries have backoff and a limit.
