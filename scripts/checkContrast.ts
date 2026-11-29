// Prints the WCAG contrast of every theme's checked token pairs (web/contrast.ts) and exits 1 on
// any failure. Run: npx tsx scripts/checkContrast.ts [--all]  (--all also lists passing pairs)
import { readFileSync } from 'node:fs';

import { checkThemes, parseThemes } from '../web/contrast';

const css = readFileSync(new URL('../web/themes.css', import.meta.url), 'utf8');
const results = checkThemes(parseThemes(css));
const all = process.argv.includes('--all');
let failed = 0;
const themes = new Set(results.map((r) => r.theme));
for (const theme of themes) {
  const mine = results.filter((r) => r.theme === theme);
  const bad = mine.filter((r) => r.ratio < r.min);
  const lowest = mine.filter((r) => r.min === 4.5).toSorted((a, b) => a.ratio - b.ratio)[0];
  failed += bad.length;
  const verdict = bad.length > 0 ? `FAIL ${bad.length}` : 'pass';
  const lowestText =
    lowest === undefined ? 'none' : `--${lowest.fg} on --${lowest.on} ${lowest.ratio.toFixed(2)}`;
  console.log(`${theme.padEnd(12)} ${verdict}  (${mine.length} pairs; lowest text: ${lowestText})`);
  const listed = all ? mine : bad;
  for (const r of listed) {
    console.log(
      `  ${r.ratio < r.min ? '✗' : '✓'} --${r.fg} on --${r.on}: ${r.ratio.toFixed(2)} (min ${r.min})`,
    );
  }
}
process.exit(failed > 0 ? 1 : 0);
