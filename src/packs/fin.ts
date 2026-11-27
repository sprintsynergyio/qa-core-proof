import { fetchState, param } from '../state.js';
import type { CheckDef, Pack } from '../types.js';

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

/** FinProof. Remaining checks land Tue (see SPEC.md section 7). */
export const finPack: Pack = { id: 'fin', title: 'FinProof: money, ledger and card-data checks', checks: [ledgerBalanced] };
