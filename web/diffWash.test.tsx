import { describe, expect, it } from 'vitest';

import {
  alphaHex,
  INSERTED_GUTTER_ALPHA,
  INSERTED_LINE_ALPHA,
  INSERTED_TEXT_ALPHA,
} from './diffWash';

// What Monaco paints for a `#rrggbbaa` theme colour: it writes the alpha as CSS rgba() with 2
// decimals (monaco-editor/esm/vs/base/common/color.js formatRGBA, `+a.toFixed(2)`). #73 D1.
const painted = (hex: string) => Number((Number.parseInt(hex, 16) / 255).toFixed(2));

describe('diff wash alphas (#73)', () => {
  it('are the decided 2-decimal fractions', () => {
    expect([INSERTED_LINE_ALPHA, INSERTED_TEXT_ALPHA, INSERTED_GUTTER_ALPHA]).toEqual([
      0.12, 0.12, 0.18,
    ]);
  });

  it('give a hex alpha that Monaco paints as exactly that fraction, so the contrast model holds', () => {
    for (const alpha of [INSERTED_LINE_ALPHA, INSERTED_TEXT_ALPHA, INSERTED_GUTTER_ALPHA]) {
      expect(alphaHex(alpha)).toMatch(/^[0-9a-f]{2}$/);
      expect(painted(alphaHex(alpha))).toBe(alpha);
    }
  });
});
