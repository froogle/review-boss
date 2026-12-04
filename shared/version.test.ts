import { describe, expect, it } from 'vitest';

import { compareVersions } from './version';

describe('compareVersions', () => {
  it('orders MAJOR.MINOR.PATCH by each part in turn', () => {
    expect(compareVersions('1.2.3', '1.2.3')).toBe(0);
    expect(compareVersions('1.2.4', '1.2.3')).toBeGreaterThan(0);
    expect(compareVersions('1.3.0', '1.2.9')).toBeGreaterThan(0);
    expect(compareVersions('2.0.0', '1.9.9')).toBeGreaterThan(0);
    expect(compareVersions('1.2.3', '1.2.4')).toBeLessThan(0);
    expect(compareVersions('0.9.9', '1.0.0')).toBeLessThan(0);
  });

  it('compares numbers, not text', () => {
    expect(compareVersions('0.10.0', '0.9.0')).toBeGreaterThan(0);
    expect(compareVersions('1.0.10', '1.0.2')).toBeGreaterThan(0);
  });

  it.each(['v1.2.3', '1.2', '1.2.3-rc.1', '1.2.3.4', 'x.y.z', ''])(
    'gives null when a side (%j) is not a bare MAJOR.MINOR.PATCH',
    (bad) => {
      expect(compareVersions(bad, '1.2.3')).toBeNull();
      expect(compareVersions('1.2.3', bad)).toBeNull();
    },
  );
});
