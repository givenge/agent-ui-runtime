import { Ajv, type ValidateFunction } from 'ajv';
import protocolSchema from './protocol.schema.json' with { type: 'json' };
import type { JsonSchema, JsonValue, RequestMethod } from './types.js';

function serializedBytes(value: unknown): number {
  const text = JSON.stringify(value);
  if (text === undefined) throw new TypeError('Expected JSON data.');
  let bytes = 0;
  for (const character of text) {
    const point = character.codePointAt(0)!;
    bytes += point < 0x80 ? 1 : point < 0x800 ? 2 : point < 0x10000 ? 3 : 4;
  }
  return bytes;
}

export function assertJson(value: unknown, maxBytes?: number): asserts value is JsonValue {
  const ancestors = new Set<object>();
  function visit(item: unknown, depth: number): void {
    if (depth > 100) throw new TypeError('JSON nesting exceeds 100 levels.');
    if (item === null || typeof item === 'string' || typeof item === 'boolean') return;
    if (typeof item === 'number' && Number.isFinite(item)) return;
    if (typeof item !== 'object' || item === null) throw new TypeError('Expected JSON data.');
    const array = Array.isArray(item);
    const prototype: unknown = Object.getPrototypeOf(item);
    if (array ? prototype !== Array.prototype : prototype !== Object.prototype && prototype !== null) {
      throw new TypeError('Expected plain JSON data.');
    }
    if (ancestors.has(item)) throw new TypeError('JSON data cannot contain cycles.');
    const keys = Reflect.ownKeys(item);
    if (array && keys.length !== item.length + 1) throw new TypeError('Expected a dense JSON array.');
    ancestors.add(item);
    for (const key of keys) {
      if (array && key === 'length') continue;
      const descriptor = Object.getOwnPropertyDescriptor(item, key)!;
      if (typeof key !== 'string' || !descriptor.enumerable || !('value' in descriptor)) {
        throw new TypeError('Expected enumerable JSON data properties.');
      }
      if (array && (!/^(0|[1-9]\d*)$/.test(key) || Number(key) >= item.length)) {
        throw new TypeError('Expected a JSON array index.');
      }
      visit(descriptor.value, depth + 1);
    }
    ancestors.delete(item);
  }
  visit(value, 0);
  if (maxBytes !== undefined && serializedBytes(value) > maxBytes) throw new TypeError('JSON data exceeds the byte limit.');
}

export function jsonBytes(value: unknown): number {
  assertJson(value);
  return serializedBytes(value);
}

export function cloneJson<T>(value: T): T {
  assertJson(value);
  return JSON.parse(JSON.stringify(value)) as T;
}

export function canonicalJson(value: unknown): string {
  assertJson(value);
  function serialize(item: JsonValue): string {
    if (item === null || typeof item !== 'object') return JSON.stringify(item);
    if (Array.isArray(item)) return `[${item.map(serialize).join(',')}]`;
    return `{${Object.keys(item).sort().map(key => `${JSON.stringify(key)}:${serialize(item[key]!)}`).join(',')}}`;
  }
  return serialize(value);
}

const ajv = new Ajv({ strict: true, ownProperties: true });
ajv.addSchema(protocolSchema);
const requestValidators = Object.fromEntries(
  (['describe', 'query', 'execute', 'getOperation', 'changes'] as const).map(method => [
    method,
    ajv.compile({ $ref: `${protocolSchema.$id}#/definitions/${method}Request` }),
  ]),
) as Record<RequestMethod, ValidateFunction>;

export function validateRequest(method: RequestMethod, value: unknown): boolean {
  try {
    assertJson(value);
    return requestValidators[method](value);
  } catch {
    return false;
  }
}

export function compileSchema(schema: JsonSchema): ValidateFunction {
  assertJson(schema);
  // A separate compiler keeps application schema IDs out of the protocol validator.
  const validator = new Ajv({ strict: true, ownProperties: true }).compile(cloneJson(schema));
  if ('$async' in validator && validator.$async) throw new TypeError('Asynchronous schemas are not supported.');
  return validator;
}
