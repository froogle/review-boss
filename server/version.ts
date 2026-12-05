import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

import { parseJsonObject } from './json';

// The running version: `version` in the package.json of the review-boss checkout (`appDir`).
export async function readVersion(appDir: string): Promise<string> {
  const file = join(appDir, 'package.json');
  const version = parseJsonObject(await readFile(file, 'utf8'))?.['version'];
  if (typeof version !== 'string') throw new TypeError(`No version in ${file}`);
  return version;
}
