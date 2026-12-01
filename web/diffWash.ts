// Alphas (0-255) of the inserted-code washes in the diff editor, one per wash kind for every theme.
// Shared by the Monaco theme (web/diffTheme.ts) and the contrast checks (web/contrast.ts, #73).
// Monaco paints the changed characters' wash on top of the inserted-line wash.
export const INSERTED_LINE_ALPHA = 0x1f;
export const INSERTED_TEXT_ALPHA = 0x20;
export const INSERTED_GUTTER_ALPHA = 0x2e;
