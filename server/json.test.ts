import { describe, expect, it } from 'vitest';

import {
  isArrayOf,
  isBoolean,
  isInteger,
  isJsonObject,
  isNumber,
  isObjectOf,
  isOneOf,
  isOptional,
  isString,
  parseJson,
  parseJsonObject,
  readStoredJson,
} from './json';

describe('JSON reading', () => {
  it('tells JSON objects from arrays, null and primitives', () => {
    expect(isJsonObject({ a: 1 })).toBe(true);
    for (const value of [null, [], 'x', 1, true, undefined])
      expect(isJsonObject(value)).toBe(false);
  });

  it('parses untrusted text to unknown and throws on invalid JSON', () => {
    expect(parseJson('[1,2]')).toEqual([1, 2]);
    expect(() => parseJson('{not json')).toThrow(SyntaxError);
  });

  it('keeps only objects from parseJsonObject', () => {
    expect(parseJsonObject('{"a":1}')).toEqual({ a: 1 });
    expect(parseJsonObject('[1]')).toBeUndefined();
    expect(parseJsonObject('null')).toBeUndefined();
    expect(() => parseJsonObject('')).toThrow(SyntaxError);
  });

  it('reads back stored JSON as written', () => {
    const steps = [{ label: 'Fetching', status: 'done' }];
    expect(readStoredJson<typeof steps>(JSON.stringify(steps))).toEqual(steps);
  });

  it('builds a guard for an object type from one guard per property', () => {
    const isItem = isObjectOf<{ name: string; size?: number; tags: ('a' | 'b')[]; on: boolean }>({
      name: isString,
      size: isOptional(isInteger),
      tags: isArrayOf(isOneOf(['a', 'b'] as const)),
      on: isBoolean,
    });
    expect(isItem({ name: 'x', size: 2, tags: ['a', 'b'], on: true })).toBe(true);
    expect(isItem({ name: 'x', tags: [], on: false, extra: 1 })).toBe(true); // optional left out
    for (const value of [
      null,
      [],
      { name: 1, tags: [], on: true },
      { name: 'x', size: 1.5, tags: [], on: true },
      { name: 'x', size: null, tags: [], on: true },
      { name: 'x', tags: ['c'], on: true },
      { name: 'x', tags: 'a', on: true },
      { name: 'x', tags: [] },
    ])
      expect(isItem(value)).toBe(false);
    expect(isNumber(1.5)).toBe(true);
    expect(isNumber('1')).toBe(false);
  });
});
