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
