import type { JSX } from 'react';

import { DEFAULT_THEME, FONT_SCALE, type Theme, THEMES } from '../shared/themes';

// The appearance half of Settings: text size and the theme swatches.

const round = (n: number) => Math.round(n * 10) / 10;

export function TextSize({
  scale,
  onChange,
}: {
  scale: number;
  onChange: (scale: number) => void;
}): JSX.Element {
  return (
    <section className="settings-section" aria-labelledby="settings-text-size">
      <h3 id="settings-text-size">Text size</h3>
      <div className="row text-size">
        <button
          aria-label="Smaller text"
          disabled={scale <= FONT_SCALE.min}
          onClick={() => onChange(round(scale - FONT_SCALE.step))}
        >
          A−
        </button>
        <span className="mono text-size-value" aria-live="polite">
          {Math.round(scale * 100)}%
        </span>
        <button
          aria-label="Larger text"
          disabled={scale >= FONT_SCALE.max}
          onClick={() => onChange(round(scale + FONT_SCALE.step))}
        >
          A+
        </button>
        <button
          className="btn-subtle"
          aria-label="Reset text size"
          disabled={scale === FONT_SCALE.default}
          onClick={() => onChange(FONT_SCALE.default)}
        >
          Reset
        </button>
      </div>
    </section>
  );
}

export function ThemeGrid({
  selected,
  onPick,
  onPreview,
}: {
  selected: string;
  onPick: (id: string) => void;
  onPreview: (id: string | null) => void; // null = back to the selected theme
}): JSX.Element {
  const group = (scheme: Theme['scheme'], label: string) => (
    <>
      <h4 aria-hidden="true">{label}</h4>
      <div role="group" aria-label={`${label} themes`} className="theme-grid">
        {THEMES.filter((t) => t.scheme === scheme).map((t) => (
          <button
            key={t.id}
            data-theme={t.id}
            className="theme-swatch"
            aria-pressed={t.id === (selected || DEFAULT_THEME)}
            onClick={() => onPick(t.id)}
            onMouseEnter={() => onPreview(t.id)}
            onMouseLeave={() => onPreview(null)}
            onFocus={() => onPreview(t.id)}
            onBlur={() => onPreview(null)}
          >
            <span className="theme-swatch-art" aria-hidden="true">
              <span className="theme-swatch-card">
                <span className="theme-swatch-bar" />
                <span className="theme-swatch-line" />
              </span>
              <span className="theme-swatch-dots">
                <span className="status-working" />
                <span className="status-pass" />
                <span className="status-blocker" />
              </span>
            </span>
            <span className="theme-swatch-name">{t.name}</span>
          </button>
        ))}
      </div>
    </>
  );
  return (
    <section className="settings-section" aria-labelledby="settings-theme">
      <h3 id="settings-theme">Theme</h3>
      {group('dark', 'Dark')}
      {group('light', 'Light')}
    </section>
  );
}
