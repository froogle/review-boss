# Frontend

- No avoidable re-renders: unstable props or callbacks passed to memoised children, state held higher than needed, effects that set state on every render.
- Long lists are virtualised or paginated.
- Large dependencies are not added for small features; heavy views are code-split.
- Images and assets are sized and lazy-loaded where appropriate.
