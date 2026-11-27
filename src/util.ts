import { createHash } from 'node:crypto';

export function sha256(data: string | Buffer): string {
  return createHash('sha256').update(data).digest('hex');
}

/** JSON with sorted object keys, so equal data always hashes the same. */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(sortKeys(value));
}

function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      out[key] = sortKeys((value as Record<string, unknown>)[key]);
    }
    return out;
  }
  return value;
}

export function deepClone<T>(value: T): T {
  return value === undefined ? value : (JSON.parse(JSON.stringify(value)) as T);
}

/** Read a dotted path such as "body.items.0.id". */
export function getPath(obj: unknown, path: string): unknown {
  let cur: unknown = obj;
  for (const part of path.split('.').filter(Boolean)) {
    if (cur === null || cur === undefined || typeof cur !== 'object') return undefined;
    cur = (cur as Record<string, unknown>)[part];
  }
  return cur;
}

/** Replace {{var}} in strings (deep). A string that is exactly "{{var}}" keeps the variable's type. */
export function applyVars<T>(value: T, vars: Record<string, unknown>): T {
  if (typeof value === 'string') {
    const whole = /^\{\{\s*([\w.]+)\s*\}\}$/.exec(value);
    if (whole?.[1]) {
      const v = getPath(vars, whole[1]);
      if (v === undefined) throw new Error(`Unknown variable {{${whole[1]}}}`);
      return v as T;
    }
    return value.replace(/\{\{\s*([\w.]+)\s*\}\}/g, (_m, name: string) => {
      const v = getPath(vars, name);
      if (v === undefined) throw new Error(`Unknown variable {{${name}}}`);
      return String(v);
    }) as T;
  }
  if (Array.isArray(value)) return value.map((v) => applyVars(v, vars)) as T;
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) out[k] = applyVars(v, vars);
    return out as T;
  }
  return value;
}

/** Replace ${ENV} in header values. Values are never written to evidence. */
export function applyEnv(value: string, env: NodeJS.ProcessEnv = process.env): string {
  return value.replace(/\$\{(\w+)\}/g, (_m, name: string) => {
    const v = env[name];
    if (v === undefined) throw new Error(`Environment variable ${name} is not set`);
    return v;
  });
}

const SECRET_KEY = /authorization|cookie|token|secret|password|api[-_]?key/i;

/** Redact secret-looking keys and mask card-like numbers (Luhn-valid, 13-19 digits). */
export function redact(value: unknown): unknown {
  if (typeof value === 'string') return maskPans(value);
  if (typeof value === 'number' && Number.isInteger(value) && String(value).length >= 13) {
    return maskPans(String(value));
  }
  if (Array.isArray(value)) return value.map(redact);
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) out[k] = SECRET_KEY.test(k) ? '[REDACTED]' : redact(v);
    return out;
  }
  return value;
}

export function luhnValid(digits: string): boolean {
  let sum = 0;
  let double = false;
  for (let i = digits.length - 1; i >= 0; i--) {
    let d = digits.charCodeAt(i) - 48;
    if (double) {
      d *= 2;
      if (d > 9) d -= 9;
    }
    sum += d;
    double = !double;
  }
  return digits.length > 0 && sum % 10 === 0;
}

export function findPans(text: string): string[] {
  const out: string[] = [];
  for (const m of text.matchAll(/(?<!\d)(?:\d[ -]?){12,18}\d(?!\d)/g)) {
    const digits = m[0].replace(/[ -]/g, '');
    if (digits.length >= 13 && digits.length <= 19 && luhnValid(digits)) out.push(digits);
  }
  return out;
}

export function maskPans(text: string): string {
  return text.replace(/(?<!\d)(?:\d[ -]?){12,18}\d(?!\d)/g, (m) => {
    const digits = m.replace(/[ -]/g, '');
    if (digits.length < 13 || digits.length > 19 || !luhnValid(digits)) return m;
    return `[PAN ****${digits.slice(-4)}]`;
  });
}
