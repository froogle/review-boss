import { type JSX, useCallback, useEffect, useState } from 'react';

// Filters on the open-PR list (#37); the server maps them to `gh pr list` flags and qualifiers.
// An update sets a filter to undefined to clear it.
interface Filters {
  mine?: boolean | undefined;
  requested?: boolean | undefined;
  assigned?: boolean | undefined;
  draft?: 'draft' | 'ready' | undefined;
  reviewed?: 'yes' | 'no' | undefined;
  q?: string | undefined;
}

const CHIPS = [
  ['mine', 'Mine'],
  ['requested', 'Review requested'],
  ['assigned', 'Assigned to me'],
] as const;
const DRAFT = [
  ['draft', 'Draft'],
  ['ready', 'Ready'],
] as const;
const REVIEWED = [
  ['yes', 'Has my review'],
  ['no', 'Not reviewed by me'],
] as const;

const SEARCH_DELAY_MS = 300;
const filtersKey = (path: string) => `review-boss.prFilters:${path}`;

// The last filters used on this repo, remembered per browser. Storage is untrusted: only the
// fields that hold a filter's values are kept.
function savedFilters(path: string): Filters {
  let saved: unknown;
  try {
    saved = JSON.parse(localStorage.getItem(filtersKey(path)) ?? '{}');
  } catch {
    return {};
  }
  if (typeof saved !== 'object' || saved === null) return {};
  const stored = new Map<string, unknown>(Object.entries(saved));
  const f: Filters = {};
  for (const [key] of CHIPS) if (stored.get(key) === true) f[key] = true;
  const draft = DRAFT.find(([v]) => v === stored.get('draft'));
  if (draft) f.draft = draft[0];
  const reviewed = REVIEWED.find(([v]) => v === stored.get('reviewed'));
  if (reviewed) f.reviewed = reviewed[0];
  const q = stored.get('q');
  if (typeof q === 'string') f.q = q;
  return f;
}

function saveFilters(path: string, f: Filters) {
  try {
    localStorage.setItem(filtersKey(path), JSON.stringify(f));
  } catch {
    // storage blocked: the filters just aren't remembered
  }
}

function prsUrl(path: string, f: Filters): string {
  const p = new URLSearchParams({ repo: path });
  for (const [key] of CHIPS) if (f[key] === true) p.set(key, 'true');
  if (f.draft) p.set('draft', f.draft);
  if (f.reviewed) p.set('reviewed', f.reviewed);
  if (f.q !== undefined && f.q !== '') p.set('q', f.q);
  return `/api/prs?${p}`;
}

export interface PrFilterState {
  filters: Filters;
  update: (patch: Filters) => void;
  text: string; // the search box, which sets the `q` filter once typing pauses
  setText: (text: string) => void;
  clearAll: () => void;
  url: string; // the open-PR list's, with the filters applied
  filtered: boolean;
}

// The open-PR list's filters and search text for a repo, and the list's URL with them applied.
// Search text applies once typing pauses.
export function usePrFilters(repoPath: string): PrFilterState {
  const [filters, setFilters] = useState<Filters>(() => savedFilters(repoPath));
  const [text, setText] = useState(filters.q ?? '');
  const url = prsUrl(repoPath, filters);
  const filtered = url !== prsUrl(repoPath, {});

  const update = useCallback(
    (patch: Filters) => {
      setFilters((f) => {
        const next = { ...f, ...patch };
        saveFilters(repoPath, next);
        return next;
      });
    },
    [repoPath],
  );

  useEffect(() => {
    const t = setTimeout(() => update({ q: text.trim() || undefined }), SEARCH_DELAY_MS);
    return () => clearTimeout(t);
  }, [text, update]);

  function clearAll() {
    setText('');
    setFilters({});
    saveFilters(repoPath, {});
  }

  return { filters, update, text, setText, clearAll, url, filtered };
}

// The Filter strip (#28): the filter chips, the draft and reviewed chip pairs, the search box and
// Clear all.
export function PrFilterBar({
  prFilters: { filters, update, text, setText, clearAll, filtered },
}: {
  prFilters: PrFilterState;
}): JSX.Element {
  return (
    <div role="group" aria-label="Filter PRs" className="pr-filters">
      <span className="pr-filters-label" aria-hidden="true">
        Filter
      </span>
      {CHIPS.map(([key, label]) => (
        <button
          key={key}
          className="chip"
          aria-pressed={filters[key] === true}
          onClick={() => update({ [key]: filters[key] !== true })}
        >
          {label}
        </button>
      ))}
      <OneOrNone options={DRAFT} value={filters.draft} onChange={(draft) => update({ draft })} />
      <OneOrNone
        options={REVIEWED}
        value={filters.reviewed}
        onChange={(reviewed) => update({ reviewed })}
      />
      <input
        type="search"
        aria-label="Search PRs"
        placeholder="Title, #number, author or branch"
        maxLength={200}
        value={text}
        onChange={(e) => setText(e.target.value)}
      />
      <button className="btn-subtle" disabled={!filtered && !text} onClick={clearAll}>
        Clear all
      </button>
    </div>
  );
}

// A pair of chips where at most one is pressed; pressing the pressed one clears it.
function OneOrNone<V extends string>({
  options,
  value,
  onChange,
}: {
  options: readonly (readonly [V, string])[];
  value: V | undefined;
  onChange: (value: V | undefined) => void;
}) {
  return (
    <span className="chip-pair">
      {options.map(([option, label]) => (
        <button
          key={option}
          className="chip"
          aria-pressed={value === option}
          onClick={() => onChange(value === option ? undefined : option)}
        >
          {label}
        </button>
      ))}
    </span>
  );
}
