import type { JSX } from 'react';

// Small CSS spinner (`.spinner` in web/styles.css). Decorative by default; pass `label` when no
// visible text next to it says what is loading.
export function Spinner({ label, large }: { label?: string; large?: boolean }): JSX.Element {
  const labelled = label !== undefined && label !== '';
  return (
    <span
      className={large ? 'spinner spinner-lg' : 'spinner'}
      role={labelled ? 'img' : undefined}
      aria-label={label}
      aria-hidden={labelled ? undefined : true}
    />
  );
}
