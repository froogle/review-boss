// WCAG 2 contrast over the theme token blocks in web/themes.css (#27). Used by web/themes.test.tsx
// and scripts/checkContrast.ts. Pure: takes the CSS text.

export type Tokens = Record<string, string>;

// `[data-theme="id"] { --name: #rrggbb; ... }` blocks, by theme id.
export function parseThemes(css: string): Map<string, Tokens> {
  const themes = new Map<string, Tokens>();
  // The groups are not optional, so a match always has them; the defaults only satisfy the type.
  for (const [, id = '', body = ''] of css.matchAll(/\[data-theme="([a-z-]+)"\]\s*\{([^}]*)\}/g)) {
    const tokens: Tokens = {};
    // One declaration per `;` (the text after the last one is not a declaration).
    const declarations = body.split(';').slice(0, -1);
    for (const declaration of declarations) {
      const [, name = '', value] = /^\s*--([a-z0-9-]+):(.+)$/s.exec(declaration) ?? [];
      if (value !== undefined) tokens[name] = value.trim();
    }
    themes.set(id, tokens);
  }
  return themes;
}

function luminance(hex: string): number {
  const channel = (i: number): number => {
    const c = Number.parseInt(hex.slice(i, i + 2), 16) / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * channel(1) + 0.7152 * channel(3) + 0.0722 * channel(5);
}

function contrast(a: string, b: string): number {
  const [la, lb] = [luminance(a), luminance(b)];
  return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
}

const SURFACES = ['bg', 'surface', 'surface-raised'];
const STATUS = ['status-working', 'status-pass', 'status-blocker', 'status-error'];
const SEVERITY = ['sev-blocker', 'sev-major', 'sev-minor', 'sev-nit'];
const DIFF = ['on-diff', 'off-diff', 'added', 'removed'];

// AA: 4.5 for text (everything coloured here is small text: badges, hljs code, links), 3 for
// non-text marks (diagram edges, draft gutter marks). Code highlighting uses these same tokens on
// `pre` (--surface) and Monaco's background is --surface, so they are covered by SURFACES.
const CHECKS: { fg: string[]; on: string[]; min: number }[] = [
  {
    fg: [
      'text',
      'text-strong',
      'text-muted',
      'text-faint',
      'accent',
      'accent-strong',
      ...STATUS,
      ...SEVERITY,
      ...DIFF,
    ],
    on: SURFACES,
    min: 4.5,
  },
  { fg: ['text', 'text-strong', 'text-muted'], on: ['surface-hover', 'accent-bg'], min: 4.5 },
  { fg: ['on-accent'], on: ['accent', 'accent-strong'], min: 4.5 },
  { fg: ['code-text', 'code-symbol', 'text'], on: ['code-bg'], min: 4.5 },
  { fg: ['connector'], on: ['bg', 'surface'], min: 3 },
  { fg: ['draft-on', 'draft-off'], on: ['surface'], min: 3 },
];

export interface Result {
  theme: string;
  fg: string;
  on: string;
  ratio: number;
  min: number;
}

export function checkThemes(themes: Map<string, Tokens>): Result[] {
  const results: Result[] = [];
  for (const [theme, t] of themes) {
    const token = (name: string): string => {
      const value = t[name];
      if (value === undefined) throw new Error(`theme ${theme} has no --${name}`);
      return value;
    };
    for (const { fg, on, min } of CHECKS) {
      for (const f of fg)
        for (const o of on)
          results.push({ theme, fg: f, on: o, ratio: contrast(token(f), token(o)), min });
    }
  }
  return results;
}
