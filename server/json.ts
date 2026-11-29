// Reading JSON. Text from outside the app (agent output, `gh` and `hc` output, files a user or
// claude can edit) is parsed to `unknown` and checked before use; JSON the app wrote itself
// (SQLite columns, its own run files) is read back as the type it was written from.

export type JsonObject = Record<string, unknown>;

export const isJsonObject = (value: unknown): value is JsonObject =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

// Parses untrusted text. Throws a SyntaxError on invalid JSON, like `JSON.parse`.
export function parseJson(text: string): unknown {
  return JSON.parse(text);
}

// Parses untrusted text that must hold a JSON object; anything else is `undefined`.
export function parseJsonObject(text: string): JsonObject | undefined {
  const value = parseJson(text);
  return isJsonObject(value) ? value : undefined;
}

// Reads back JSON this app serialised itself from a `T` (a SQLite column, a run file it
// created). Never use it for text from outside the app: validate that instead.
// The one sanctioned unchecked JSON cast in the codebase: re-validating the app's own rows would
// only restate the types of the code that wrote them.
/* eslint-disable @typescript-eslint/no-unnecessary-type-parameters, @typescript-eslint/no-unsafe-type-assertion -- return-only generic by design: a typed read of the app's own stored JSON (see above). */
export function readStoredJson<T>(text: string): T {
  return JSON.parse(text) as T;
}
/* eslint-enable @typescript-eslint/no-unnecessary-type-parameters, @typescript-eslint/no-unsafe-type-assertion -- end of readStoredJson */

// Type guards for untrusted JSON, built up from one guard per value. An agent's output type is
// written this way next to its JSON Schema (see AgentSpec.readOutput).
export type Guard<T> = (value: unknown) => value is T;

export const isString: Guard<string> = (value) => typeof value === 'string';
export const isNumber: Guard<number> = (value) => typeof value === 'number';
// A JSON Schema `integer` (a safe one: line numbers and ids).
export const isInteger = (value: unknown): value is number => Number.isSafeInteger(value);
export const isBoolean: Guard<boolean> = (value) => typeof value === 'boolean';

// A field that should be a string; anything else reads as ''.
export function stringOrEmpty(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

// One of `values` (a JSON Schema enum).
export const isOneOf =
  <T extends string>(values: readonly T[]): Guard<T> =>
  (value): value is T =>
    values.some((v) => v === value);

// A property that may be missing.
export const isOptional =
  <T>(is: Guard<T>): Guard<T | undefined> =>
  (value): value is T | undefined =>
    value === undefined || is(value);

export const isArrayOf =
  <T>(is: Guard<T>): Guard<T[]> =>
  (value): value is T[] =>
    Array.isArray(value) && value.every((item) => is(item));

// An object with a guard for each of its type's properties; extra properties are not checked.
export const isObjectOf =
  <T>(properties: { [K in keyof Required<T>]: Guard<T[K]> }): Guard<T> =>
  (value): value is T =>
    isJsonObject(value) &&
    Object.entries<Guard<unknown>>(properties).every(([key, is]) => is(value[key]));
