# Database and network calls

- No N+1 queries: a query or HTTP call inside a loop over rows should be a batch, join or preload.
- Queries on large tables filter on indexed columns; a new filter or sort column may need an index (and its migration).
- Lists over user-growable data are paginated or bounded; no unbounded "fetch all".
- Independent remote calls run concurrently, not one after another.
- Writes in a loop use a transaction or a bulk insert.
