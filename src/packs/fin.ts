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

interface Payment {
  id: string;
  idempotency_key?: string;
  amount_minor: number;
  currency: string;
  refunds?: { amount_minor: number; currency?: string }[];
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

/** fin.no-cross-account-access: user A cannot read or move user B's money. */
export const noCrossAccountAccess: CheckDef = crossAccessCheck({
  id: 'fin.no-cross-account-access',
  pack: 'fin',
  title: "A user cannot read or act on another user's accounts",
  severity: 'critical',
  what: 'accounts, transactions or payments being probed',
});

/** FinProof (`fin`): money movement, access and card-data checks. */
export const finPack: Pack = {
  id: 'fin',
  title: 'FinProof: money, ledger and card-data checks',
  checks: [ledgerBalanced, noDoubleCharge, balanceMatchesLedger, refundWithinCapture, noCardDataExposed, noCrossAccountAccess],
};
