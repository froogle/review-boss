import { Ajv, type ValidateFunction } from 'ajv';

import type { Guard } from '../json';
import type { AgentSpec } from './runner';

// An agent's output: the runners check it against its spec's outputSchema, then read it with the
// spec's readOutput, which types it.

// Specs are built once and reused across runs, so compile each schema object once.
const validators = new WeakMap<object, ValidateFunction>();
function compiled(schema: object): ValidateFunction {
  let v = validators.get(schema);
  if (!v) {
    v = new Ajv({ allErrors: true, strict: false }).compile(schema);
    validators.set(schema, v);
  }
  return v;
}

// Why `output` does not match spec.outputSchema, or null.
export function schemaErrors(spec: AgentSpec, output: unknown): string | null {
  const validate = compiled(spec.outputSchema);
  if (validate(output)) return null;
  return (validate.errors ?? []).map((er) => `${er.instancePath || '/'} ${er.message}`).join('; ');
}

// A spec's readOutput from `isOutput`, the guard for the type its schema describes (written next
// to the schema), and `check`, what JSON Schema can't say (a message = malformed).
export const outputReader =
  <T>(isOutput: Guard<T>, check?: (output: T) => string | null): AgentSpec<T>['readOutput'] =>
  (output) => {
    if (!isOutput(output)) return { problem: 'it is not the type its schema describes' };
    const problem = check?.(output) ?? '';
    return problem === '' ? { output } : { problem };
  };
