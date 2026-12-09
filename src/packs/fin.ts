import { CURRENCY_EXPONENTS, type Rounding } from '../mapping.js';
import { fetchState, param } from '../state.js';
import type { CheckContext, CheckDef, Pack } from '../types.js';
import { InsufficientEvidence } from '../types.js';
import { findPans } from '../util.js';
import { crossAccessCheck } from './access.js';

interface LedgerEntry {
  txId: string;
  account: string;
  direction: 'debit' | 'credit';
  amount_minor: number;
}

/** fin.ledger-balanced: for every transaction, debits = credits in integer minor units. */
export const ledgerBalanced: CheckDef = {
  id: 'fin.ledger-balanced',
  pack: 'fin',
  title: 'Every transaction balances (debits = credits)',
  severity: 'critical',
  description: 'Reads the ledger (default GET /ledger, list at "entries") and checks each txId has at least one debit and one credit, all amounts are non-negative integers in minor units, and debits equal credits.',
  async observe(ctx) {
    return fetchState(ctx, param(ctx.params, 'ledgerPath', '/ledger'), { pick: param(ctx.params, 'entriesPath', 'entries'), expect: 'array' });
  },
  assert(obs) {
    const entries = obs as LedgerEntry[];
    const problems: string[] = [];
    const tx = new Map<string, { debit: number; credit: number }>();
    for (const [i, e] of entries.entries()) {
      if (!e || typeof e.txId !== 'string' || (e.direction !== 'debit' && e.direction !== 'credit')) {
        problems.push(`entry ${i}: needs txId and direction debit/credit`);
        continue;
      }
      if (!Number.isInteger(e.amount_minor) || e.amount_minor < 0) problems.push(`entry ${i} (${e.txId}): amount_minor ${e.amount_minor} is not a non-negative integer`);
      const t = tx.get(e.txId) ?? { debit: 0, credit: 0 };
      t[e.direction] += Number(e.amount_minor) || 0;
      tx.set(e.txId, t);
    }
    for (const [id, t] of tx) {
      if (t.debit !== t.credit) problems.push(`${id}: debits ${t.debit} != credits ${t.credit}`);
    }
    for (const [id] of tx) {
      const dirs = new Set(entries.filter((e) => e?.txId === id).map((e) => e.direction));
      if (dirs.size < 2) problems.push(`${id}: missing a ${dirs.has('debit') ? 'credit' : 'debit'} leg`);
    }
    return problems.length
      ? { ok: false, message: problems.slice(0, 5).join('; ') + (problems.length > 5 ? ` (+${problems.length - 5} more)` : ''), details: problems }
      : { ok: true, message: `${tx.size} transaction(s) balanced` };
  },
  mutants: [
    {
      id: 'drop-credit-leg',
      description: 'Remove the first credit entry',
      mutate(obs) {
        const a = obs as LedgerEntry[];
        const i = a.findIndex((e) => e.direction === 'credit');
        return i < 0 ? undefined : a.filter((_e, j) => j !== i);
      },
    },
    {
      id: 'off-by-one',
      description: 'Add 1 minor unit to the first debit',
      mutate(obs) {
        const a = obs as LedgerEntry[];
        const e = a.find((x) => x.direction === 'debit');
        if (!e) return undefined;
        e.amount_minor += 1;
        return a;
      },
    },
    {
      id: 'fractional-amount',
      description: 'Make the first amount fractional (float money)',
      mutate(obs) {
        const a = obs as LedgerEntry[];
        if (!a[0]) return undefined;
        a[0].amount_minor += 0.5;
        return a;
      },
    },
  ],
};

interface Chargeback {
  id?: string;
  amount_minor: number;
  currency?: string;
  status?: string;
}
interface Payment {
  id: string;
  idempotency_key?: string;
  amount_minor: number;
  currency: string;
  refunds?: { amount_minor: number; currency?: string }[];
  chargebacks?: Chargeback[];
}

const fail = (problems: string[], okMessage: string) =>
  problems.length
    ? { ok: false, message: problems.slice(0, 5).join('; ') + (problems.length > 5 ? ` (+${problems.length - 5} more)` : ''), details: problems }
    : { ok: true, message: okMessage };

async function payments(ctx: CheckContext): Promise<Payment[]> {
  return (await fetchState(ctx, param(ctx.params, 'paymentsPath', '/payments'), { pick: param(ctx.params, 'paymentsListPath', 'payments'), expect: 'array' })) as Payment[];
}

/** fin.no-double-charge: a retried request with the same idempotency key creates exactly one charge. */
export const noDoubleCharge: CheckDef = {
  id: 'fin.no-double-charge',
  pack: 'fin',
  title: 'A retried payment is charged once',
  severity: 'critical',
  description: 'Reads payments (default GET /payments, list at "payments") and counts those whose idempotency_key equals the `idempotencyKey` param ({{vars}} allowed). Exactly `expectedCount` (default 1) must exist.',
  async observe(ctx) {
    const key = ctx.params.idempotencyKey;
    if (typeof key !== 'string' || !key) throw new InsufficientEvidence('Param "idempotencyKey" is required');
    return (await payments(ctx)).filter((p) => p.idempotency_key === key);
  },
  assert(obs, params) {
    const list = obs as Payment[];
    const expected = typeof params.expectedCount === 'number' ? params.expectedCount : 1;
    return list.length === expected
      ? { ok: true, message: `${list.length} charge(s) for key ${String(params.idempotencyKey)}` }
      : { ok: false, message: `${list.length} charges for idempotency key ${String(params.idempotencyKey)}, expected ${expected}: ${list.map((p) => p.id).join(', ')}` };
  },
  mutants: [
    {
      id: 'duplicate-charge',
      description: 'Add a second charge with the same key',
      mutate: (obs) => {
        const a = obs as Payment[];
        return a[0] ? [...a, { ...a[0], id: `${a[0].id}-dup` }] : undefined;
      },
    },
  ],
};

/** fin.balance-matches-ledger: each balance equals credits - debits in the ledger; no unexpected negatives. */
export const balanceMatchesLedger: CheckDef = {
  id: 'fin.balance-matches-ledger',
  pack: 'fin',
  title: 'Balances match the ledger',
  severity: 'critical',
  description: 'Reads balances (default GET /accounts, map at "accounts") and the ledger. Each balance must be an integer equal to the sum of credits minus debits for that account. Negative balances fail unless the account is in `allowNegative`.',
  async observe(ctx) {
    const balances = await fetchState(ctx, param(ctx.params, 'accountsPath', '/accounts'), { pick: param(ctx.params, 'balancesPath', 'accounts'), expect: 'object' });
    const entries = await fetchState(ctx, param(ctx.params, 'ledgerPath', '/ledger'), { pick: param(ctx.params, 'entriesPath', 'entries'), expect: 'array' });
    return { balances, entries };
  },
  assert(obs, params) {
    const { balances, entries } = obs as { balances: Record<string, number>; entries: LedgerEntry[] };
    const allowNegative = new Set(Array.isArray(params.allowNegative) ? (params.allowNegative as string[]) : []);
    const fromLedger = new Map<string, number>();
    for (const e of entries) fromLedger.set(e.account, (fromLedger.get(e.account) ?? 0) + (e.direction === 'credit' ? 1 : -1) * Number(e.amount_minor));
    const problems: string[] = [];
    for (const acct of new Set([...Object.keys(balances), ...fromLedger.keys()])) {
      const bal = balances[acct];
      const led = fromLedger.get(acct) ?? 0;
      if (bal === undefined) problems.push(`${acct}: in ledger (${led}) but has no balance`);
      else if (!Number.isInteger(bal)) problems.push(`${acct}: balance ${bal} is not an integer number of minor units`);
      else if (bal !== led) problems.push(`${acct}: balance ${bal} != ledger ${led}`);
      if (bal !== undefined && bal < 0 && !allowNegative.has(acct)) problems.push(`${acct}: negative balance ${bal}`);
    }
    return fail(problems, `${Object.keys(balances).length} balance(s) match the ledger`);
  },
  mutants: [
    {
      id: 'shift-balance',
      description: 'Add 1 minor unit to the first balance',
      mutate: (obs) => {
        const o = obs as { balances: Record<string, number> };
        const k = Object.keys(o.balances)[0];
        if (k === undefined) return undefined;
        o.balances[k] = (o.balances[k] ?? 0) + 1;
        return o;
      },
    },
    {
      id: 'float-balance',
      description: 'Make the first balance fractional',
      mutate: (obs) => {
        const o = obs as { balances: Record<string, number> };
        const k = Object.keys(o.balances)[0];
        if (k === undefined) return undefined;
        o.balances[k] = (o.balances[k] ?? 0) + 0.25;
        return o;
      },
    },
  ],
};

/** fin.refund-within-capture: refunds per payment never exceed the captured amount, same currency. */
export const refundWithinCapture: CheckDef = {
  id: 'fin.refund-within-capture',
  pack: 'fin',
  title: 'Refunds never exceed the captured amount',
  severity: 'critical',
  description: 'Reads payments (default GET /payments) with their refunds. For each payment, the refund total must be <= amount_minor, and refund currencies must match the payment currency.',
  async observe(ctx) {
    return payments(ctx);
  },
  assert(obs) {
    const problems: string[] = [];
    for (const p of obs as Payment[]) {
      const refunds = p.refunds ?? [];
      if (!Number.isInteger(p.amount_minor)) {
        problems.push(`${p.id}: amount_minor ${JSON.stringify(p.amount_minor)} is not an integer (map it under state:)`);
        continue;
      }
      const bad = refunds.filter((r) => !Number.isInteger(r.amount_minor));
      if (bad.length) {
        problems.push(`${p.id}: ${bad.length} refund(s) without an integer amount_minor (map them with items: under state:)`);
        continue;
      }
      const total = refunds.reduce((s, r) => s + Number(r.amount_minor), 0);
      if (total > p.amount_minor) problems.push(`${p.id}: refunded ${total} > captured ${p.amount_minor}`);
      for (const r of refunds) if (r.currency && r.currency !== p.currency) problems.push(`${p.id}: refund in ${r.currency}, payment in ${p.currency}`);
    }
    return fail(problems, `${(obs as Payment[]).length} payment(s) refunded within capture`);
  },
  mutants: [
    {
      id: 'over-refund',
      description: 'Add a refund of captured + 1 to the first payment',
      mutate: (obs) => {
        const a = obs as Payment[];
        if (!a[0]) return undefined;
        a[0].refunds = [...(a[0].refunds ?? []), { amount_minor: a[0].amount_minor + 1, currency: a[0].currency }];
        return a;
      },
    },
    {
      id: 'wrong-currency',
      description: 'Add a 1-unit refund in another currency',
      mutate: (obs) => {
        const a = obs as Payment[];
        const p = a.find((x) => (x.refunds ?? []).reduce((s, r) => s + r.amount_minor, 0) < x.amount_minor);
        if (!p) return undefined;
        p.refunds = [...(p.refunds ?? []), { amount_minor: 1, currency: p.currency === 'XXX' ? 'YYY' : 'XXX' }];
        return a;
      },
    },
  ],
};

/** fin.no-card-data-exposed: no Luhn-valid card number in responses, error bodies or log endpoints. */
export const noCardDataExposed: CheckDef = {
  id: 'fin.no-card-data-exposed',
  pack: 'fin',
  title: 'No full card number is exposed',
  severity: 'critical',
  description: 'Scans every step response (including error bodies) and each endpoint in `paths` (e.g. a log endpoint) for Luhn-valid 13-19 digit card numbers. A hygiene signal for card data, not a PCI DSS assessment.',
  async observe(ctx) {
    const sources = ctx.steps.map((s) => ({ source: `${s.method} ${s.path} -> ${s.status} (${s.name})`, text: typeof s.body === 'string' ? s.body : JSON.stringify(s.body) }));
    const paths = Array.isArray(ctx.params.paths) ? (ctx.params.paths as string[]) : [];
    for (const path of paths) {
      const res = await ctx.target.request({ method: 'GET', path });
      if (res.status < 200 || res.status >= 300) throw new InsufficientEvidence(`GET ${path} returned HTTP ${res.status}`);
      sources.push({ source: `GET ${path}`, text: typeof res.body === 'string' ? res.body : JSON.stringify(res.body) });
    }
    if (!sources.length) throw new InsufficientEvidence('Nothing to scan: no steps and no paths');
    return sources;
  },
  assert(obs) {
    const problems: string[] = [];
    for (const s of obs as { source: string; text: string }[]) {
      const found = findPans(s.text ?? '');
      if (found.length) problems.push(`${s.source}: ${found.length} card number(s) ending ${found.map((p) => p.slice(-4)).join(', ')}`);
    }
    return fail(problems, `${(obs as unknown[]).length} source(s) scanned, no card numbers`);
  },
  mutants: [
    {
      id: 'leak-test-pan',
      description: 'Insert test card 4111 1111 1111 1111 into the first source',
      mutate: (obs) => {
        const a = obs as { source: string; text: string }[];
        if (!a[0]) return undefined;
        a[0].text = `${a[0].text} card=4111111111111111`;
        return a;
      },
    },
  ],
};

const FX_ROUNDINGS = new Set<Rounding>(['half-up', 'half-even', 'floor', 'ceil', 'truncate']);

interface FxConversion {
  id?: string;
  source_amount_minor: number;
  source_currency: string;
  target_amount_minor: number;
  target_currency: string;
  rate_numerator: number;
  rate_denominator: number;
  rounding?: string;
}

function pow10(exp: number): bigint {
  let n = 1n;
  for (let i = 0; i < exp; i++) n *= 10n;
  return n;
}

/** ISO 4217 exponent. Unknown 3-letter codes use 2, matching state mapping. */
function currencyExponent(code: string, overrides: Record<string, number>): number | undefined {
  if (typeof code !== 'string' || !/^[A-Za-z]{3}$/.test(code)) return undefined;
  const key = code.toUpperCase();
  const over = overrides[key] ?? overrides[code];
  if (over !== undefined) return Number.isInteger(over) && over >= 0 && over <= 8 ? over : undefined;
  return CURRENCY_EXPONENTS[key] ?? 2;
}

/**
 * Convert an integer minor-unit amount at rate numerator/denominator (target major per source major).
 * Returns the rounded target minor units, or undefined when `exact` would leave a fraction.
 */
export function fxTargetMinor(sourceMinor: bigint, sourceExp: number, targetExp: number, rateNum: bigint, rateDen: bigint, rounding: Rounding): bigint | undefined {
  const num = sourceMinor * rateNum * pow10(targetExp);
  const den = rateDen * pow10(sourceExp);
  if (den <= 0n) return undefined;
  const neg = num < 0n;
  const an = neg ? -num : num;
  let q = an / den;
  const r = an % den;
  if (r !== 0n) {
    if (rounding === 'exact') return undefined;
    const twice = r * 2n;
    let up = false;
    if (rounding === 'truncate') up = false;
    else if (rounding === 'floor') up = neg;
    else if (rounding === 'ceil') up = !neg;
    else if (rounding === 'half-even') up = twice > den || (twice === den && q % 2n === 1n);
    else up = twice >= den;
    if (up) q += 1n;
  }
  return neg ? -q : q;
}

/** fin.fx-rounding: a conversion in minor units matches the stated rate, currency exponents and rounding. */
export const fxRounding: CheckDef = {
  id: 'fin.fx-rounding',
  pack: 'fin',
  title: 'Currency conversion uses the stated rate, exponents and rounding',
  severity: 'critical',
  description:
    'Reads conversions (GET /fx, list at "conversions"). Each row converts source_amount_minor to target_amount_minor at rate_numerator/rate_denominator ' +
    '(target major units per source major unit) using ISO 4217 exponents (JPY and KRW 0, BHD, KWD, OMR and the other 3-decimal currencies 3, otherwise 2; override with `exponents`). ' +
    'Rounding is the row `rounding`, or `rounding` (default half-even): half-up, half-even, floor, ceil or truncate. Amounts stay integers. No float conversion.',
  async observe(ctx) {
    return fetchState(ctx, param(ctx.params, 'fxPath', '/fx'), { pick: param(ctx.params, 'fxListPath', 'conversions'), expect: 'array' });
  },
  assert(obs, params) {
    const rows = obs as FxConversion[];
    const fallback = typeof params.rounding === 'string' ? params.rounding : 'half-even';
    const overrides = params.exponents && typeof params.exponents === 'object' && !Array.isArray(params.exponents) ? (params.exponents as Record<string, number>) : {};
    const problems: string[] = [];
    for (const [i, row] of rows.entries()) {
      const name = row.id ?? `conversion ${i + 1}`;
      const srcExp = currencyExponent(row.source_currency, overrides);
      const tgtExp = currencyExponent(row.target_currency, overrides);
      if (srcExp === undefined || tgtExp === undefined) {
        problems.push(`${name}: currency ${JSON.stringify(srcExp === undefined ? row.source_currency : row.target_currency)} is not a 3-letter code (or its exponent override is not 0-8)`);
        continue;
      }
      const rateOk = Number.isInteger(row.rate_numerator) && Number.isInteger(row.rate_denominator) && row.rate_numerator > 0 && row.rate_denominator > 0;
      const amountsOk = Number.isInteger(row.source_amount_minor) && row.source_amount_minor >= 0 && Number.isInteger(row.target_amount_minor) && row.target_amount_minor >= 0;
      if (!amountsOk) {
        problems.push(`${name}: amounts must be non-negative integers in minor units`);
        continue;
      }
      if (!rateOk) {
        problems.push(`${name}: rate_numerator and rate_denominator must be positive integers`);
        continue;
      }
      const rounding = (row.rounding ?? fallback) as Rounding;
      if (!FX_ROUNDINGS.has(rounding)) {
        problems.push(`${name}: rounding ${JSON.stringify(row.rounding ?? fallback)} is not half-up, half-even, floor, ceil or truncate`);
        continue;
      }
      const expected = fxTargetMinor(BigInt(row.source_amount_minor), srcExp, tgtExp, BigInt(row.rate_numerator), BigInt(row.rate_denominator), rounding);
      if (expected === undefined) problems.push(`${name}: conversion is not an integer under ${rounding}`);
      else if (BigInt(row.target_amount_minor) !== expected) problems.push(`${name}: target ${row.target_amount_minor} ${row.target_currency} != ${expected} at ${row.rate_numerator}/${row.rate_denominator} ${rounding} (exponents ${srcExp}->${tgtExp})`);
    }
    if (!rows.length) problems.push('no conversion to check');
    return fail(problems, `${rows.length} conversion(s) match the stated rate and rounding`);
  },
  mutants: [
    {
      id: 'target-plus-one',
      description: 'Add 1 minor unit to the first target amount',
      mutate: (obs) => {
        const row = (obs as FxConversion[])[0];
        if (!row || !Number.isInteger(row.target_amount_minor)) return undefined;
        row.target_amount_minor += 1;
        return obs;
      },
    },
    {
      id: 'truncate-remainder',
      description: 'Drop the remainder on a conversion that does not divide evenly',
      mutate: (obs, params) => {
        const overrides = params.exponents && typeof params.exponents === 'object' && !Array.isArray(params.exponents) ? (params.exponents as Record<string, number>) : {};
        const fallback = typeof params.rounding === 'string' ? params.rounding : 'half-even';
        for (const row of obs as FxConversion[]) {
          const rounding = (row.rounding ?? fallback) as Rounding;
          const srcExp = currencyExponent(row.source_currency, overrides);
          const tgtExp = currencyExponent(row.target_currency, overrides);
          if (srcExp === undefined || tgtExp === undefined || !FX_ROUNDINGS.has(rounding)) continue;
          if (!Number.isInteger(row.source_amount_minor) || !Number.isInteger(row.rate_numerator) || !Number.isInteger(row.rate_denominator) || row.rate_denominator <= 0) continue;
          const rounded = fxTargetMinor(BigInt(row.source_amount_minor), srcExp, tgtExp, BigInt(row.rate_numerator), BigInt(row.rate_denominator), rounding);
          const truncated = fxTargetMinor(BigInt(row.source_amount_minor), srcExp, tgtExp, BigInt(row.rate_numerator), BigInt(row.rate_denominator), 'truncate');
          if (rounded === undefined || truncated === undefined || rounded === truncated) continue;
          row.target_amount_minor = Number(truncated);
          return obs;
        }
        return undefined;
      },
    },
    {
      id: 'wrong-exponent',
      description: 'Treat the first zero-decimal currency as two decimals by renaming it to USD',
      mutate: (obs) => {
        const row = (obs as FxConversion[]).find((r) => currencyExponent(r.target_currency, {}) === 0 || currencyExponent(r.source_currency, {}) === 0);
        if (!row) return undefined;
        if (currencyExponent(row.target_currency, {}) === 0) row.target_currency = 'USD';
        else row.source_currency = 'USD';
        return obs;
      },
    },
    {
      id: 'fractional-target',
      description: 'Make the first target amount fractional',
      mutate: (obs) => {
        const row = (obs as FxConversion[])[0];
        if (!row) return undefined;
        row.target_amount_minor += 0.5;
        return obs;
      },
    },
  ],
};

const CB_STATUSES = new Set(['open', 'lost', 'won']);

/** fin.chargeback-consistent: open and lost disputes are unique and never exceed what was captured, net of refunds. A won dispute is not still outstanding. */
export const chargebackConsistent: CheckDef = {
  id: 'fin.chargeback-consistent',
  pack: 'fin',
  title: 'Chargebacks are unique and within the captured amount',
  severity: 'critical',
  description:
    'Reads payments (GET /payments) and their chargebacks. Each chargeback amount is a positive integer in the payment currency, with status open, lost or won, and a unique id. ' +
    'The sum of open and lost chargebacks is at most the captured amount minus refunds. A won chargeback is not counted as still outstanding.',
  async observe(ctx) {
    return payments(ctx);
  },
  assert(obs) {
    const problems: string[] = [];
    const list = obs as Payment[];
    let seen = 0;
    for (const p of list) {
      const cbs = p.chargebacks ?? [];
      if (!cbs.length) continue;
      seen += cbs.length;
      if (!Number.isInteger(p.amount_minor)) {
        problems.push(`${p.id}: amount_minor is not an integer`);
        continue;
      }
      const refunds = p.refunds ?? [];
      if (refunds.some((r) => !Number.isInteger(r.amount_minor))) {
        problems.push(`${p.id}: a refund amount is not an integer`);
        continue;
      }
      const refunded = refunds.reduce((s, r) => s + r.amount_minor, 0);
      const available = p.amount_minor - refunded;
      const ids = new Set<string>();
      let outstanding = 0;
      for (const cb of cbs) {
        const label = cb.id ? `${p.id}/${cb.id}` : p.id;
        if (!cb.id) problems.push(`${p.id}: chargeback without an id`);
        else if (ids.has(cb.id)) problems.push(`${label}: duplicate chargeback id`);
        else ids.add(cb.id);
        if (!Number.isInteger(cb.amount_minor) || cb.amount_minor <= 0) {
          problems.push(`${label}: amount_minor ${JSON.stringify(cb.amount_minor)} is not a positive integer`);
          continue;
        }
        if (cb.currency && cb.currency !== p.currency) problems.push(`${label}: chargeback in ${cb.currency}, payment in ${p.currency}`);
        if (!cb.status || !CB_STATUSES.has(cb.status)) {
          problems.push(`${label}: status ${JSON.stringify(cb.status)} is not open, lost or won`);
          continue;
        }
        if (cb.status !== 'won') outstanding += cb.amount_minor;
      }
      if (outstanding > available) problems.push(`${p.id}: open and lost chargebacks ${outstanding} > captured ${p.amount_minor} - refunds ${refunded}`);
    }
    if (!seen) problems.push('no chargeback to check');
    return fail(problems, `${seen} chargeback(s) within capture`);
  },
  mutants: [
    {
      id: 'duplicate-chargeback',
      description: 'Record the first chargeback a second time with the same id',
      mutate: (obs) => {
        const p = (obs as Payment[]).find((x) => (x.chargebacks ?? []).length);
        const cb = p?.chargebacks?.[0];
        if (!p || !cb) return undefined;
        p.chargebacks = [...(p.chargebacks ?? []), { ...cb }];
        return obs;
      },
    },
    {
      id: 'over-capture',
      description: 'Raise the first lost or open chargeback above the capture',
      mutate: (obs) => {
        const p = (obs as Payment[]).find((x) => (x.chargebacks ?? []).some((c) => c.status === 'lost' || c.status === 'open'));
        const cb = p?.chargebacks?.find((c) => c.status === 'lost' || c.status === 'open');
        if (!p || !cb || !Number.isInteger(p.amount_minor)) return undefined;
        cb.amount_minor = p.amount_minor + 1;
        return obs;
      },
    },
    {
      id: 'wrong-currency',
      description: 'Record the first chargeback in another currency',
      mutate: (obs) => {
        const cb = (obs as Payment[]).flatMap((p) => p.chargebacks ?? [])[0];
        if (!cb) return undefined;
        cb.currency = cb.currency === 'XXX' ? 'YYY' : 'XXX';
        return obs;
      },
    },
    {
      id: 'won-still-outstanding',
      description: 'Treat a won chargeback as lost so the outstanding total exceeds the capture',
      mutate: (obs) => {
        for (const p of obs as Payment[]) {
          const won = (p.chargebacks ?? []).find((c) => c.status === 'won' && Number.isInteger(c.amount_minor));
          if (!won || !Number.isInteger(p.amount_minor)) continue;
          const refunded = (p.refunds ?? []).reduce((s, r) => s + (Number.isInteger(r.amount_minor) ? r.amount_minor : 0), 0);
          const outstanding = (p.chargebacks ?? []).filter((c) => c !== won && c.status !== 'won' && Number.isInteger(c.amount_minor)).reduce((s, c) => s + c.amount_minor, 0) + (won.amount_minor as number);
          if (outstanding <= p.amount_minor - refunded) continue;
          won.status = 'lost';
          return obs;
        }
        return undefined;
      },
    },
  ],
};

/** fin.no-cross-account-access: user A cannot read or move user B's money. */
export const noCrossAccountAccess: CheckDef = crossAccessCheck({
  id: 'fin.no-cross-account-access',
  pack: 'fin',
  title: "A user cannot read or act on another user's accounts",
  severity: 'critical',
  what: 'accounts, transactions or payments being probed',
});

/** FinProof (`fin`): money movement, FX, disputes, access and card-data checks. */
export const finPack: Pack = {
  id: 'fin',
  title: 'FinProof: money, ledger, FX and card-data checks',
  checks: [ledgerBalanced, noDoubleCharge, balanceMatchesLedger, refundWithinCapture, noCardDataExposed, noCrossAccountAccess, fxRounding, chargebackConsistent],
};
