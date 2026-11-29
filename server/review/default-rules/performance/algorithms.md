# Algorithms and hot paths

- Watch for accidental O(n²): nested loops, or `includes`/`indexOf`/`find` inside a loop over the same data (use a Set or Map).
- Expensive work (regex compilation, parsing, serialization) is not repeated per item or per request when it can be hoisted or cached.
- Large collections are sorted or copied only when needed.
- Only flag performance where input can realistically be large or the code is on a hot path. Don't micro-optimise cold code.
