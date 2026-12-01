import './diffTheme.css';

import * as monaco from 'monaco-editor';

import { THEMES } from '../shared/themes';
import { INSERTED_GUTTER_ALPHA, INSERTED_LINE_ALPHA, INSERTED_TEXT_ALPHA } from './diffWash';

// Monaco theme built from the current colour theme's tokens (web/themes.css), read from the CSS
// custom properties (tokens used here must be #rrggbb: alpha is appended). Light themes build on
// `vs`, dark ones on `vs-dark`. Background = panel surface; syntax colours match the Markdown
// code highlighting. Tuned for the inline diff: inserted code clearly tinted green (stronger on
// the changed characters), removed code nearly invisible grey (text greyed in diffTheme.css), no
// diagonal fill. Redefined whenever <html>'s data-theme or --font-scale changes (settings panel),
// which also resizes every editor's font. Use for every Monaco editor.
export const DIFF_THEME = 'review-boss';

const BASE_FONT_SIZE = 14; // Monaco's default on Linux

export function monacoFontSize(): number {
  // A plain number (index.html sets it from the settings); unset reads as '' (0).
  const scale = Number(getComputedStyle(document.documentElement).getPropertyValue('--font-scale'));
  return Math.round(BASE_FONT_SIZE * (scale === 0 || Number.isNaN(scale) ? 1 : scale));
}

// A colour's alpha suffix: 0x1f -> '1f'.
const hex = (alpha: number) => alpha.toString(16).padStart(2, '0');

function build(): monaco.editor.IStandaloneThemeData {
  const css = getComputedStyle(document.documentElement);
  const token = (name: string) => css.getPropertyValue(name).trim();
  const scheme =
    THEMES.find((t) => t.id === document.documentElement.dataset['theme'])?.scheme ?? 'dark';
  const bg = token('--surface');
  const added = token('--added');
  const faint = token('--text-faint');
  const fg = (name: string) => token(name).slice(1);
  return {
    base: scheme === 'light' ? 'vs' : 'vs-dark',
    inherit: true,
    rules: [
      { token: '', foreground: fg('--text') },
      { token: 'keyword', foreground: fg('--accent-strong') },
      { token: 'string', foreground: fg('--added') },
      { token: 'number', foreground: fg('--sev-minor') },
      { token: 'type', foreground: fg('--sev-major') },
      { token: 'comment', foreground: fg('--text-faint'), fontStyle: 'italic' },
    ],
    colors: {
      'editor.background': bg,
      'editorGutter.background': bg,
      'editor.foreground': token('--text'),
      'editorLineNumber.foreground': faint,
      'editorLineNumber.activeForeground': token('--text-muted'),
      'editorWidget.background': token('--surface-raised'),
      'editorWidget.border': token('--border'),
      // Hovers (a draft's note on its lines) stand out from the code: raised surface, accent border, shadow.
      'editorHoverWidget.background': token('--surface-raised'),
      'editorHoverWidget.foreground': token('--text'),
      'editorHoverWidget.border': token('--accent'),
      'widget.shadow': `${token('--shadow')}59`,
      'diffEditor.border': token('--border'),
      'diffEditor.diagonalFill': '#00000000',
      'diffEditor.insertedLineBackground': added + hex(INSERTED_LINE_ALPHA),
      'diffEditor.insertedTextBackground': added + hex(INSERTED_TEXT_ALPHA),
      'diffEditorGutter.insertedLineBackground': added + hex(INSERTED_GUTTER_ALPHA),
      'diffEditor.removedLineBackground': `${faint}0d`,
      'diffEditor.removedTextBackground': `${faint}14`,
      'diffEditorGutter.removedLineBackground': `${faint}0d`,
      'diffEditorOverview.insertedForeground': `${added}99`,
      'diffEditorOverview.removedForeground': `${faint}80`,
    },
  };
}

let watching = false;
export function defineDiffTheme(): void {
  monaco.editor.defineTheme(DIFF_THEME, build());
  if (watching) return;
  // eslint-disable-next-line unicorn/no-top-level-assignment-in-function -- once-per-page flag: the theme observer is started on the first call only
  watching = true;
  new MutationObserver(() => {
    monaco.editor.defineTheme(DIFF_THEME, build());
    monaco.editor.setTheme(DIFF_THEME);
    const fontSize = monacoFontSize();
    for (const editor of monaco.editor.getEditors()) editor.updateOptions({ fontSize });
  }).observe(document.documentElement, {
    attributes: true,
    attributeFilter: ['data-theme', 'style'],
  });
}
