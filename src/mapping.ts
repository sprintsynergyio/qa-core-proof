import { InsufficientEvidence } from './types.js';
import { getPath } from './util.js';

/** Rounding rule for decimal-to-minor conversion. `exact` keeps fractions, so integer checks flag them. */
export type Rounding = 'exact' | 'half-up' | 'half-even' | 'floor' | 'ceil' | 'truncate';

/** How to fill one field of a mapped record. A plain string is a dotted source path. */
export type FieldSpec =
  | string
  | {
      /** Dotted source path inside the record. Omit to use `value`. */
      from?: string;
      /** Constant value (used when `from` is missing or resolves to undefined). */
      value?: unknown;
      /** Rename values, e.g. { DR: debit, CR: credit }. Unlisted values pass through. */
      values?: Record<string, unknown>;
      /** Convert a decimal amount (number or string) to integer minor units. */
      minor?: {
        /** Fixed currency exponent (USD 2, JPY 0, KWD 3). */
        exponent?: number;
        /** Dotted path to the record's ISO 4217 currency code; exponent looked up from it. */
        currencyFrom?: string;
        /** Default `exact`. */
        rounding?: Rounding;
      };
      /** Map each item of a nested list, e.g. a payment's `refunds`. `null` counts as an empty list. Unmapped item fields follow the mapping's `keep`. */
      items?: Record<string, FieldSpec>;
      /** Flip the sign of a number (after `minor`), e.g. a discount the app stores as a negative amount. A non-number is refused. */
      negate?: boolean;
    };

/**
 * Field mapping for one state source (keyed by the path a check reads, e.g. `/ledger`).
 * Order: pick -> shape (unwrap/toList) -> fields per record -> toMap.
 */
export interface StateMapping {
  /** Dotted path in the response body where the data lives; replaces the check's default pick. Use "" for the whole body. */
  pick?: string;
  /** Turn a single object into a one-item list. */
  wrap?: boolean;
  /** Turn a map { key: record } into a list, writing the key into field `keyAs`. */
  toList?: { keyAs: string };
  /** Turn a list into a map: key from field `key`, value = field `value` (or the whole record). */
  toMap?: { key: string; value?: string };
  /** Map records: target field <- source. Applied to each list item, or each map value with `each: values`. */
  fields?: Record<string, FieldSpec>;
  each?: 'items' | 'values' | 'self';
  /** Emit several records per source record, e.g. one debit and one credit leg per transfer. Each entry is a fields map merged over `fields`. */
  split?: Record<string, FieldSpec>[];
  /** Keep source keys that are not mapped (default true). */
  keep?: boolean;
  /** Currency exponent overrides, e.g. { CLF: 4 }. */
  exponents?: Record<string, number>;
  /** Combine data from other reads into each record (applied after fields/split, before toMap). */
  join?: JoinSpec[];
}

/**
 * Bring records from another GET into each record of this mapping, matched on key fields.
 * Anything that cannot be matched unambiguously makes the check REFUSED.
 */
export interface JoinSpec {
  /** Path to GET ({{vars}} allowed). */
  path: string;
  /** Dotted path to the list in that response; "" (default) for the whole body. */
  pick?: string;
  /** Make one record per item of this nested list (e.g. an order's `items`); the parent is available as `$parent`. */
  unwind?: string;
  /** Keep only joined records whose fields equal these values (a list means any of them). Checked after `fields`. */
  where?: Record<string, unknown>;
  /** Field mapping for the joined records (same rules as `fields`). */
  fields?: Record<string, FieldSpec>;
  /** Keep unmapped fields of joined records (default true). */
  keep?: boolean;
  /** Match keys: { joinedField: thisField }. Several pairs form a composite key. Values compare as strings. */
  on: Record<string, string>;
  /** Field to write on each record. Must not exist already. */
  as: string;
  /**
   * `many` (default): list of matches. `one`: exactly one match (more is ambiguous; none is REFUSED unless `optional`).
   * `sum`: sum of `value` over matches (0 when none). `count`: number of matches.
   */
  mode?: 'many' | 'one' | 'sum' | 'count';
  /** Field of the joined record to sum (mode `sum`) or to take instead of the whole record (`many`/`one`). */
  value?: string;
  /** Mode `one`: allow no match (the field is then left out). */
  optional?: boolean;
}

/** ISO 4217 minor-unit exponents that differ from 2. */
export const CURRENCY_EXPONENTS: Record<string, number> = {
  BIF: 0, CLP: 0, DJF: 0, GNF: 0, ISK: 0, JPY: 0, KMF: 0, KRW: 0, PYG: 0, RWF: 0, UGX: 0, UYI: 0, VND: 0, VUV: 0, XAF: 0, XOF: 0, XPF: 0,
  BHD: 3, IQD: 3, JOD: 3, KWD: 3, LYD: 3, OMR: 3, TND: 3, CLF: 4, UYW: 4,
};

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

function decimalString(v: unknown): string {
  if (typeof v === 'number') {
    if (!Number.isFinite(v)) throw new InsufficientEvidence(`amount ${v} is not a finite number`);
    return Math.abs(v) < 1e21 && !/e/i.test(String(v)) ? String(v) : v.toFixed(20);
  }
  if (typeof v === 'string' && /^\s*[-+]?(\d+\.?\d*|\.\d+)\s*$/.test(v)) return v.trim();
  throw new InsufficientEvidence(`amount ${JSON.stringify(v)} is not a decimal number`);
}

/**
 * Convert a decimal amount to integer minor units using exact decimal arithmetic (no float error).
 * `exact` returns a fractional number when digits remain, so integer-minor-unit checks fail visibly.
 */
export function toMinorUnits(value: unknown, exponent: number, rounding: Rounding = 'exact'): number {
  if (!Number.isInteger(exponent) || exponent < 0 || exponent > 8) throw new InsufficientEvidence(`currency exponent ${exponent} is not 0-8`);
  const s = decimalString(value);
  const neg = s.startsWith('-');
  const [intPart = '0', frac = ''] = s.replace(/^[-+]/, '').split('.');
  const padded = (frac + '0'.repeat(exponent)).slice(0, exponent);
  const rest = frac.slice(exponent).replace(/0+$/, '');
  let units = BigInt((intPart || '0') + padded);
  if (rest) {
    if (rounding === 'exact') return (neg ? -1 : 1) * Number(`${units}.${rest}`);
    const firstDigit = Number(rest[0]);
    const half = firstDigit > 5 || (firstDigit === 5 && rest.length > 1) ? 'above' : firstDigit === 5 ? 'half' : 'below';
    let up: boolean;
    if (rounding === 'half-up') up = half !== 'below';
    else if (rounding === 'half-even') up = half === 'above' || (half === 'half' && units % 2n === 1n);
    else if (rounding === 'truncate') up = false;
    else if (rounding === 'floor') up = neg;
    else up = !neg; // ceil
    if (up) units += 1n;
  }
  const n = Number(units);
  return neg && n !== 0 ? -n : n;
}

function exponentFor(rec: unknown, spec: NonNullable<Exclude<FieldSpec, string>['minor']>, overrides: Record<string, number>): number {
  if (typeof spec.exponent === 'number') return spec.exponent;
  if (spec.currencyFrom) {
    const cur = getPath(rec, spec.currencyFrom);
    if (typeof cur !== 'string' || !cur) throw new InsufficientEvidence(`no currency at "${spec.currencyFrom}" for minor-unit conversion`);
    const code = cur.toUpperCase();
    return overrides[code] ?? CURRENCY_EXPONENTS[code] ?? 2;
  }
  return 2;
}

function mapRecord(rec: unknown, m: StateMapping): unknown {
  if (!m.fields) return rec;
  if (!isObj(rec)) throw new InsufficientEvidence('state mapping: expected each record to be an object');
  const out: Record<string, unknown> = m.keep === false ? {} : { ...rec };
  for (const [field, spec] of Object.entries(m.fields)) {
    const s = typeof spec === 'string' ? { from: spec } : spec;
    let v = s.from !== undefined ? getPath(rec, s.from) : undefined;
    if (v === undefined) v = s.value;
    if (v === undefined) continue;
    if (s.values && (typeof v === 'string' || typeof v === 'number') && String(v) in s.values) v = s.values[String(v)];
    if (s.minor) v = toMinorUnits(v, exponentFor(rec, s.minor, m.exponents ?? {}), s.minor.rounding ?? 'exact');
    if (s.negate) {
      if (typeof v !== 'number' || !Number.isFinite(v)) throw new InsufficientEvidence(`state mapping negate: "${s.from ?? field}" is not a number (add minor: to convert a decimal string)`);
      v = v === 0 ? 0 : -v;
    }
    if (s.items) {
      if (v === null) v = []; // e.g. Hyperswitch returns refunds: null for a payment with no refunds
      if (!Array.isArray(v)) throw new InsufficientEvidence(`state mapping items: "${s.from ?? field}" is not a list`);
      const inner: StateMapping = { fields: s.items, keep: m.keep, exponents: m.exponents };
      v = v.map((item) => mapRecord(item, inner));
    }
    out[field] = v;
  }
  return out;
}

const keyOf = (rec: unknown, fields: string[], what: string): string => {
  const parts = fields.map((f) => {
    const v = getPath(rec, f);
    if (v === undefined || v === null || (typeof v === 'object')) throw new InsufficientEvidence(`state join: ${what} without a usable key "${f}"`);
    return String(v);
  });
  return JSON.stringify(parts);
};

/** Turn a joined response into a list of records: unwind, map fields, filter with `where`. Pure. */
export function prepareJoined(value: unknown, j: JoinSpec): Record<string, unknown>[] {
  let list: unknown[];
  if (Array.isArray(value)) list = value;
  else if (isObj(value)) list = [value];
  else throw new InsufficientEvidence(`state join ${j.path}: expected a list${j.pick ? ` at "${j.pick}"` : ''}`);
  if (j.unwind) {
    list = list.flatMap((parent) => {
      const items = getPath(parent, j.unwind!);
      if (items === null || items === undefined) return [];
      if (!Array.isArray(items)) throw new InsufficientEvidence(`state join ${j.path}: "${j.unwind}" is not a list`);
      return items.map((it) => (isObj(it) ? { ...it, $parent: parent } : { value: it, $parent: parent }));
    });
  }
  const mapped = list.map((r) => {
    if (!isObj(r)) throw new InsufficientEvidence(`state join ${j.path}: expected each record to be an object`);
    return j.fields ? (mapRecord(r, { fields: j.fields, keep: j.keep }) as Record<string, unknown>) : r;
  });
  if (!j.where) return mapped;
  return mapped.filter((r) =>
    Object.entries(j.where!).every(([f, want]) => {
      const got = getPath(r, f);
      return Array.isArray(want) ? want.some((w) => String(w) === String(got)) : String(want) === String(got);
    }),
  );
}

function joinInto(rec: unknown, j: JoinSpec, index: Map<string, Record<string, unknown>[]>): unknown {
  if (!isObj(rec)) throw new InsufficientEvidence('state join: expected each record to be an object');
  if (j.as in rec) throw new InsufficientEvidence(`state join ${j.path}: field "${j.as}" already exists; pick another "as"`);
  const matches = index.get(keyOf(rec, Object.values(j.on), 'a record')) ?? [];
  const take = (r: Record<string, unknown>) => (j.value ? getPath(r, j.value) : r);
  const mode = j.mode ?? 'many';
  const out: Record<string, unknown> = { ...rec };
  if (mode === 'many') out[j.as] = matches.map(take);
  else if (mode === 'count') out[j.as] = matches.length;
  else if (mode === 'sum') {
    if (!j.value) throw new InsufficientEvidence(`state join ${j.path}: mode sum needs "value"`);
    let total = 0;
    for (const r of matches) {
      const n = getPath(r, j.value);
      if (typeof n !== 'number' || !Number.isFinite(n)) throw new InsufficientEvidence(`state join ${j.path}: "${j.value}" is not a number (${JSON.stringify(n)})`);
      total += n;
    }
    out[j.as] = total;
  } else {
    if (matches.length > 1) throw new InsufficientEvidence(`state join ${j.path}: ambiguous, ${matches.length} records match ${keyOf(rec, Object.values(j.on), 'a record')} for "${j.as}"`);
    if (matches.length === 0) {
      if (!j.optional) throw new InsufficientEvidence(`state join ${j.path}: no record matches ${keyOf(rec, Object.values(j.on), 'a record')} for "${j.as}"`);
      return out;
    }
    out[j.as] = take(matches[0]!);
  }
  return out;
}

/** Join prepared records (see prepareJoined) into one value: a list, a map of records, or a single record. Pure. */
export function applyJoin(value: unknown, j: JoinSpec, joined: Record<string, unknown>[], each: 'items' | 'values' | 'self' = Array.isArray(value) ? 'items' : 'self'): unknown {
  if (!Object.keys(j.on).length) throw new InsufficientEvidence(`state join ${j.path}: "on" needs at least one key pair`);
  const index = new Map<string, Record<string, unknown>[]>();
  for (const r of joined) {
    const k = keyOf(r, Object.keys(j.on), `joined record from ${j.path}`);
    index.set(k, [...(index.get(k) ?? []), r]);
  }
  if (each === 'items') {
    if (!Array.isArray(value)) throw new InsufficientEvidence(`state join ${j.path}: expected a list to join into`);
    return value.map((r) => joinInto(r, j, index));
  }
  if (each === 'values') {
    if (!isObj(value)) throw new InsufficientEvidence(`state join ${j.path}: each: values needs a map`);
    return Object.fromEntries(Object.entries(value).map(([k, r]) => [k, joinInto(r, j, index)]));
  }
  return joinInto(value, j, index);
}

/** Apply a state mapping to the picked value of a response. Pure; throws InsufficientEvidence on shape problems. */
export function applyMapping(value: unknown, m: StateMapping, joined?: Record<string, unknown>[][]): unknown {
  let v = value;
  if (m.wrap && !Array.isArray(v)) v = v === undefined || v === null ? [] : [v];
  if (m.toList) {
    if (!isObj(v)) throw new InsufficientEvidence('state mapping toList: expected a map');
    v = Object.entries(v).map(([k, r]) => (isObj(r) ? { [m.toList!.keyAs]: k, ...r } : { [m.toList!.keyAs]: k, value: r }));
  }
  const each = m.each ?? (Array.isArray(v) ? 'items' : 'self');
  if (each === 'items') {
    if (!Array.isArray(v)) throw new InsufficientEvidence('state mapping: expected a list (use each: values or self for maps)');
    v = m.split ? v.flatMap((r) => m.split!.map((leg) => mapRecord(r, { ...m, fields: { ...(m.fields ?? {}), ...leg } }))) : v.map((r) => mapRecord(r, m));
  } else if (each === 'values') {
    if (!isObj(v)) throw new InsufficientEvidence('state mapping each: values needs a map');
    v = Object.fromEntries(Object.entries(v).map(([k, r]) => [k, mapRecord(r, m)]));
  } else v = mapRecord(v, m);
  if (m.join?.length) {
    if (!joined || joined.length !== m.join.length) throw new InsufficientEvidence('state join: joined data was not read (use fetchState)');
    m.join.forEach((j, i) => {
      v = applyJoin(v, j, joined[i]!, each);
    });
  }
  if (m.toMap) {
    if (!Array.isArray(v)) throw new InsufficientEvidence('state mapping toMap: expected a list');
    const out: Record<string, unknown> = {};
    for (const r of v) {
      const k = getPath(r, m.toMap.key);
      if (k === undefined || k === null) throw new InsufficientEvidence(`state mapping toMap: record without "${m.toMap.key}"`);
      out[String(k)] = m.toMap.value ? getPath(r, m.toMap.value) : r;
    }
    v = out;
  }
  return v;
}

/** Round num/den (integers) to an integer using a rounding rule (`exact` behaves like half-up here). */
export function roundRatio(num: number, den: number, rounding: Rounding = 'half-up'): number {
  const n = BigInt(Math.trunc(num));
  const d = BigInt(Math.trunc(den));
  if (d === 0n) throw new Error('division by zero');
  const neg = n < 0n !== d < 0n && n !== 0n;
  const an = n < 0n ? -n : n;
  const ad = d < 0n ? -d : d;
  let q = an / ad;
  const r = an % ad;
  if (r !== 0n) {
    const twice = r * 2n;
    let up: boolean;
    if (rounding === 'truncate') up = false;
    else if (rounding === 'floor') up = neg;
    else if (rounding === 'ceil') up = !neg;
    else if (rounding === 'half-even') up = twice > ad || (twice === ad && q % 2n === 1n);
    else up = twice >= ad;
    if (up) q += 1n;
  }
  return Number(neg ? -q : q);
}
