import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { createServer } from 'vite';
import { describe, expect, it } from 'vitest';

// `npm run dev` serves monaco-editor from Vite's dependency pre-bundle, not through the plugin
// pipeline the build uses. The vendored DOMPurify 3.4.17 (GHSA-hrxw-jjj6-2g2j,
// GHSA-qm7q-q8h9-jg8q) must not be in that pre-bundle either: the dev UI must run the npm
// `dompurify` too (ENGINEERING_STANDARDS.md, Dependencies).

const root = fileURLToPath(new URL('..', import.meta.url));

describe('vite dev dependency pre-bundle', () => {
  it("bundles the npm dompurify into monaco-editor, not monaco's vendored 3.4.17", async () => {
    const cacheDir = mkdtempSync(join(tmpdir(), 'vite-deps-'));
    const server = await createServer({
      configFile: join(root, 'vite.config.ts'),
      cacheDir,
      // Pre-bundle monaco-editor at startup, as the dev server does on first import.
      optimizeDeps: { include: ['monaco-editor'], noDiscovery: true, force: true },
      server: { middlewareMode: true, ws: false },
      appType: 'custom',
      logLevel: 'silent',
    });
    try {
      const optimizer = server.environments.client.depsOptimizer;
      await optimizer?.init();
      await optimizer?.metadata.optimized['monaco-editor']?.processing;
      const deps = join(cacheDir, 'deps');
      const versions = readdirSync(deps)
        .filter((f) => f.endsWith('.js'))
        .flatMap((f) =>
          [...readFileSync(join(deps, f), 'utf8').matchAll(/\.version = "(3\.\d+\.\d+)"/g)].map(
            (m) => `${f}: ${m[1]}`,
          ),
        );
      expect(versions.length).toBeGreaterThan(0);
      expect(versions.filter((v) => v.endsWith(': 3.4.17'))).toEqual([]);
    } finally {
      await server.close();
      rmSync(cacheDir, { recursive: true, force: true });
    }
  }, 120_000);
});
