import { readFileSync } from 'node:fs';

type Schema = Record<string, unknown>;
let cached: Schema | undefined;

/** The proof.yaml JSON Schema (schema/proof.schema.json, shipped with the package). */
export function proofSchema(): Schema {
  cached ??= JSON.parse(readFileSync(new URL('../schema/proof.schema.json', import.meta.url), 'utf8')) as Schema;
  return cached;
}

const typeOf = (v: unknown): string => (v === null ? 'null' : Array.isArray(v) ? 'array' : Number.isInteger(v) ? 'integer' : typeof v);

/**
 * Minimal JSON Schema validator for the keywords our schema uses:
 * type, enum, required, properties, additionalProperties, items, minItems, minLength,
 * minimum, maximum, pattern, oneOf, $ref (local). Returns readable problems.
 */
export function validateSchema(value: unknown, schema: Schema = proofSchema(), root: Schema = schema, at = '$'): string[] {
  if (typeof schema.$ref === 'string') {
    const target = schema.$ref.replace(/^#\//, '').split('/').reduce<unknown>((o, k) => (o as Schema)?.[k], root);
    return validateSchema(value, target as Schema, root, at);
  }
  const p: string[] = [];
  const t = typeOf(value);
  if (schema.enum && !(schema.enum as unknown[]).includes(value)) return [`${at}: must be one of ${JSON.stringify(schema.enum)}`];
  if (typeof schema.type === 'string') {
    const ok = schema.type === t || (schema.type === 'number' && t === 'integer');
    if (!ok) return [`${at}: expected ${schema.type}, got ${t}`];
  }
  if (Array.isArray(schema.oneOf)) {
    const passing = (schema.oneOf as Schema[]).filter((s) => validateSchema(value, s, root, at).length === 0);
    if (passing.length !== 1) {
      // When exactly one form has the right JSON type, report its specific problems.
      const sameType = (schema.oneOf as Schema[]).filter((s) => typeof s.type !== 'string' || s.type === t || (s.type === 'number' && t === 'integer'));
      if (passing.length === 0 && sameType.length === 1) return validateSchema(value, sameType[0]!, root, at);
      return [`${at}: does not match exactly one allowed form`];
    }
  }
  if (t === 'string') {
    const s = value as string;
    if (typeof schema.minLength === 'number' && s.length < schema.minLength) p.push(`${at}: must not be empty`);
    if (typeof schema.pattern === 'string' && !new RegExp(schema.pattern).test(s)) p.push(`${at}: must match ${schema.pattern}`);
  }
  if (t === 'integer' || t === 'number') {
    const n = value as number;
    if (typeof schema.minimum === 'number' && n < schema.minimum) p.push(`${at}: must be >= ${schema.minimum}`);
    if (typeof schema.maximum === 'number' && n > schema.maximum) p.push(`${at}: must be <= ${schema.maximum}`);
  }
  if (t === 'array') {
    const a = value as unknown[];
    if (typeof schema.minItems === 'number' && a.length < schema.minItems) p.push(`${at}: needs at least ${schema.minItems} item(s)`);
    if (schema.items) a.forEach((v, i) => p.push(...validateSchema(v, schema.items as Schema, root, `${at}[${i}]`)));
  }
  if (t === 'object') {
    const o = value as Record<string, unknown>;
    for (const r of (schema.required as string[] | undefined) ?? []) if (!(r in o)) p.push(`${at}.${r}: required`);
    const props = (schema.properties as Record<string, Schema> | undefined) ?? {};
    for (const [k, v] of Object.entries(o)) {
      if (props[k]) p.push(...validateSchema(v, props[k], root, `${at}.${k}`));
      else if (schema.additionalProperties === false) p.push(`${at}.${k}: unknown field`);
      else if (schema.additionalProperties && typeof schema.additionalProperties === 'object') {
        p.push(...validateSchema(v, schema.additionalProperties as Schema, root, `${at}.${k}`));
      }
    }
  }
  return p;
}
