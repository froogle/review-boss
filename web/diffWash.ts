// Alphas of the inserted-code washes in the diff editor, one per wash kind for every theme.
// Shared by the Monaco theme (web/diffTheme.ts) and the contrast checks (web/contrast.ts, #73).
// Monaco paints the changed characters' wash on top of the inserted-line wash. It writes a theme
// colour's alpha with 2 decimals, so these are 2-decimal fractions: what is painted is exactly
// what the contrast checks blend.
export const INSERTED_LINE_ALPHA = 0.12;
export const INSERTED_TEXT_ALPHA = 0.12;
export const INSERTED_GUTTER_ALPHA = 0.18;

// The `aa` suffix of a `#rrggbbaa` theme colour for `alpha`: 0.12 -> '1f' (Monaco paints 0.12).
export function alphaHex(alpha: number): string {
  return Math.round(alpha * 255)
    .toString(16)
    .padStart(2, '0');
}
