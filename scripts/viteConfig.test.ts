import { readFileSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { createServer, type ViteDevServer } from 'vite';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

// vite.config.ts points monaco-editor's vendored DOMPurify at the npm `dompurify`, which the
// package.json override keeps at a fixed version (ENGINEERING_STANDARDS.md, Dependencies). This
// resolves monaco's import with the app's own config, so the alias can't silently stop applying.

const root = fileURLToPath(new URL('..', import.meta.url));
const domSanitize = `${root}node_modules/monaco-editor/esm/vs/base/browser/domSanitize.js`;

let server: ViteDevServer;
beforeAll(async () => {
  server = await createServer({
    configFile: `${root}vite.config.ts`,
    server: { middlewareMode: true, ws: false },
    appType: 'custom',
    logLevel: 'silent',
  });
});
afterAll(() => server.close());

// The real file `./dompurify/dompurify.js` resolves to from `importer`, or '' when it resolves to nothing.
async function resolveFrom(importer: string): Promise<string> {
  const resolved = await server.environments.client.pluginContainer.resolveId(
    './dompurify/dompurify.js',
    importer,
  );
  return resolved ? realpathSync(resolved.id.split('?', 1)[0] ?? '') : '';
}

const npmDompurify = () => join(realpathSync(join(root, 'node_modules', 'dompurify')), '/');

describe('vite.config.ts', () => {
  it("resolves monaco-editor's vendored DOMPurify to the npm dompurify", async () => {
    expect(readFileSync(domSanitize, 'utf8')).toContain("from './dompurify/dompurify.js'");

    const file = await resolveFrom(domSanitize);

    expect(file.startsWith(npmDompurify()), file).toBe(true);
  });

  it('leaves the same import from any other module alone', async () => {
    const file = await resolveFrom(join(root, 'web', 'main.tsx'));

    expect(file.startsWith(npmDompurify()), file).toBe(false);
  });
});
