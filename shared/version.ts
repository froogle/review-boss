// Release versions are bare MAJOR.MINOR.PATCH ("1.2.3": no "v", no prerelease suffix).
const parse = (version: string): number[] | null =>
  /^\d+\.\d+\.\d+$/.test(version) ? version.split('.').map(Number) : null;

// <0, 0 or >0 as `a` is older than, the same as or newer than `b`; null when either isn't a
// MAJOR.MINOR.PATCH version.
export function compareVersions(a: string, b: string): number | null {
  const [pa, pb] = [parse(a), parse(b)];
  if (pa === null || pb === null) return null;
  for (let i = 0; i < 3; i++) {
    const diff = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (diff !== 0) return diff;
  }
  return 0;
}
