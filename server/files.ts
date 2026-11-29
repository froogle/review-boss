import { access } from 'node:fs/promises';

// Whether something exists at `path`: the async stand-in for `existsSync` (false on any error).
export const pathExists = (path: string): Promise<boolean> =>
  access(path).then(
    () => true,
    () => false,
  );
