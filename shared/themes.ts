// The colour themes. Each id has a `[data-theme="<id>"]` token block in web/themes.css (Navy's is
// also the `:root` fallback). Pure data shared by the UI and the server, which validates PUT
// /api/settings against it.
export interface Theme {
  id: string;
  name: string;
  scheme: 'dark' | 'light';
}

export const THEMES: Theme[] = [
  { id: 'navy', name: 'Navy', scheme: 'dark' },
  { id: 'ink', name: 'Midnight Ink', scheme: 'dark' },
  { id: 'graphite', name: 'Graphite', scheme: 'dark' },
  { id: 'forest', name: 'Forest', scheme: 'dark' },
  { id: 'plum', name: 'Plum', scheme: 'dark' },
  { id: 'solar-dark', name: 'Solar Dark', scheme: 'dark' },
  { id: 'paper', name: 'Paper', scheme: 'light' },
  { id: 'daylight', name: 'Daylight', scheme: 'light' },
  { id: 'sand', name: 'Sand', scheme: 'light' },
  { id: 'mint', name: 'Mint', scheme: 'light' },
  { id: 'lavender', name: 'Lavender', scheme: 'light' },
  { id: 'solar-light', name: 'Solar Light', scheme: 'light' },
];

export const DEFAULT_THEME = 'navy';
export const isTheme = (id: string): boolean => THEMES.some((t) => t.id === id);

// Root font scale (CSS var --font-scale): multiplies every --fs-* token and Monaco's font size.
export const FONT_SCALE = { min: 0.8, max: 1.5, step: 0.1, default: 1 };
