import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

import { THEMES } from '../shared/themes';
import { checkThemes, parseThemes } from './contrast';

const themes = parseThemes(readFileSync(resolve('web/themes.css'), 'utf8'));
const navy = themes.get('navy');
if (!navy) throw new Error('themes.css has no navy block');
const byName = (a: string, b: string) => a.localeCompare(b);

describe('theme token blocks (web/themes.css)', () => {
  it('has a block for each of the 6 light and 6 dark themes', () => {
    expect([...themes.keys()].toSorted(byName)).toEqual(THEMES.map((t) => t.id).toSorted(byName));
    expect(THEMES.filter((t) => t.scheme === 'light')).toHaveLength(6);
    expect(THEMES.filter((t) => t.scheme === 'dark')).toHaveLength(6);
  });

  it('defines every colour token in every theme, as #rrggbb', () => {
    for (const [id, tokens] of themes) {
      expect(Object.keys(tokens).toSorted(byName), `${id} tokens`).toEqual(
        Object.keys(navy).toSorted(byName),
      );
      for (const [name, value] of Object.entries(tokens))
        expect(value, `${id} --${name}`).toMatch(/^#[0-9a-f]{6}$/);
    }
  });

  it('meets WCAG AA contrast for text, status, severity and code tokens on their surfaces', () => {
    const failures = checkThemes(themes)
      .filter((r) => r.ratio < r.min)
      .map((r) => `${r.theme}: --${r.fg} on --${r.on} = ${r.ratio.toFixed(2)} (needs ${r.min})`);
    expect(failures).toEqual([]);
  });
});

describe('contrast on the diff washes (#73)', () => {
  // White --added over a black --surface: the inserted-line wash at 0.12 is #1f1f1f (30.6,
  // rounded), and the changed characters' wash (0.12) stacked on it is #3a3a3a (31 + 224 × 0.12 =
  // 57.9, rounded). Put those colours in two other tokens to compare against the token checks.
  const theme = {
    ...navy,
    surface: '#000000',
    added: '#ffffff',
    bg: '#1f1f1f',
    'surface-raised': '#3a3a3a',
  };
  const results = checkThemes(new Map([['t', theme]]));
  const ratio = (fg: string, on: string) => results.find((r) => r.fg === fg && r.on === on)?.ratio;
  const checked = (on: string, min: number) =>
    results
      .filter((r) => r.on === on && r.min === min)
      .map((r) => r.fg)
      .toSorted(byName);

  it('blends the inserted-line wash over the surface, and the changed characters on top', () => {
    expect(ratio('text', 'inserted-line')).toBe(ratio('text', 'bg'));
    expect(ratio('text', 'inserted-text')).toBe(ratio('text', 'surface-raised'));
  });

  it('checks the six syntax colours at 4.5 on both washes', () => {
    const syntax = ['accent-strong', 'added', 'sev-major', 'sev-minor', 'text', 'text-faint'];
    expect(checked('inserted-line', 4.5)).toEqual(syntax);
    expect(checked('inserted-text', 4.5)).toEqual(syntax);
  });

  it('checks the draft outlines and the accent at 3 on the surface and both washes', () => {
    const outlines = ['accent', 'draft-off', 'draft-on'];
    expect(checked('surface', 3)).toEqual(expect.arrayContaining(outlines)); // and --connector
    expect(checked('inserted-line', 3)).toEqual(outlines);
    // A newly added block is painted with the stacked wash on every line (#53).
    expect(checked('inserted-text', 3)).toEqual(outlines);
  });
});

describe('stylesheets use the tokens', () => {
  const css = ['web/styles.css', 'web/diffTheme.css', 'web/draftLines.css']
    .map((f) => readFileSync(resolve(f), 'utf8'))
    .join('\n');
  const rules = css
    .replaceAll(/\/\*[\s\S]*?\*\//g, '')
    .split('\n')
    .filter((l) => !l.includes('mask-image')); // a mask's #000 is alpha, not a colour

  it('has no hard-coded colours outside themes.css (shadows use --shadow)', () => {
    expect(rules.filter((l) => /#[0-9a-f]{3,8}\b|rgba?\(/i.test(l))).toEqual([]);
    expect(Object.keys(navy)).toContain('shadow');
  });

  it('styles by class, never by aria-label (renaming a label must not change the look)', () => {
    expect(rules.filter((l) => l.includes('[aria-label'))).toEqual([]);
  });

  it('has no fallbacks for tokens that are always defined', () => {
    // Real defaults: --c is set per element by the colour classes, --dy and --explain-max by script.
    expect(rules.filter((l) => /var\(--(?!c,|dy,|explain-max,)[a-z0-9-]+,/.test(l))).toEqual([]);
  });
});
