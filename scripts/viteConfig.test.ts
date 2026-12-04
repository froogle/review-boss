import { readFileSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { createServer } from 'vite';
import { describe, expect, it } from 'vitest';

// vite.config.ts points monaco-editor's vendored DOMPurify at the npm `dompurify`, which the
// package.json override keeps at a fixed version (ENGINEERING_STANDARDS.md, Dependencies). This
// resolves monaco's import with the app's own config, so the alias can't silently stop applying.

const root = fileURLToPath(new URL('..', import.meta.url));
const domSanitize = `${root}node_modules/monaco-editor/esm/vs/base/browser/domSanitize.js`;

describe('vite.config.ts', () => {
  it("resolves monaco-editor's vendored DOMPurify to the npm dompurify", async () => {
    expect(readFileSync(domSanitize, 'utf8')).toContain("from './dompurify/dompurify.js'");
    const server = await createServer({
      configFile: `${root}vite.config.ts`,
      server: { middlewareMode: true, ws: false },
      appType: 'custom',
      logLevel: 'silent',
    });

    const resolved = await server.environments.client.pluginContainer.resolveId(
      './dompurify/dompurify.js',
      domSanitize,
    );
    await server.close();

    const file = realpathSync(resolved?.id.split('?', 1)[0] ?? domSanitize);
    const npmDompurify = realpathSync(join(root, 'node_modules', 'dompurify'));
    expect(file.startsWith(join(npmDompurify, '/')), file).toBe(true);
  });
});
