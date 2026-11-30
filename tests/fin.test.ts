import { describe, expect, it } from 'vitest';
import { injectFaults } from '../src/faults.js';
import { balanceMatchesLedger, ledgerBalanced, noCardDataExposed, noDoubleCharge, refundWithinCapture } from '../src/packs/fin.js';
import type { CheckDef, HttpResponse, RequestSpec, Target } from '../src/types.js';

const allKilled = (c: CheckDef, obs: unknown, params: Record<string, unknown> = {}) => {
  const f = injectFaults(c, obs, params);
  expect(f.length).toBeGreaterThan(0);
  expect(f.every((x) => x.applicable && x.killed)).toBe(true);
};

const ledger = [
  { txId: 't1', account: 'a', direction: 'debit', amount_minor: 500 },
  { txId: 't1', account: 'b', direction: 'credit', amount_minor: 500 },
];

describe('fin.ledger-balanced', () => {
  it('passes balanced, fails a missing leg, kills faults', () => {
    expect(ledgerBalanced.assert(ledger, {}).ok).toBe(true);
    expect(ledgerBalanced.assert(ledger.slice(0, 1), {}).message).toContain('t1: debits 500 != credits 0');
    allKilled(ledgerBalanced, ledger);
  });
});

describe('fin.no-double-charge', () => {
  const pays = [{ id: 'p1', idempotency_key: 'k1', amount_minor: 100, currency: 'USD' }];
  it('passes one charge, fails two, kills faults', () => {
    expect(noDoubleCharge.assert(pays, { idempotencyKey: 'k1' }).ok).toBe(true);
    expect(noDoubleCharge.assert([...pays, { ...pays[0]!, id: 'p2' }], { idempotencyKey: 'k1' }).message).toContain('2 charges');
    allKilled(noDoubleCharge, pays, { idempotencyKey: 'k1' });
  });
  it('observe filters by key and refuses without a key', async () => {
    const target: Target = {
      request: async (_r: RequestSpec): Promise<HttpResponse> => ({ status: 200, body: { payments: [...pays, { id: 'p9', idempotency_key: 'other', amount_minor: 1, currency: 'USD' }] } }),
    };
    expect(await noDoubleCharge.observe({ target, vars: {}, steps: [], params: { idempotencyKey: 'k1' } })).toHaveLength(1);
    await expect(noDoubleCharge.observe({ target, vars: {}, steps: [], params: {} })).rejects.toThrow(/idempotencyKey/);
  });
});

describe('fin.balance-matches-ledger', () => {
  const obs = { balances: { a: -500, b: 500 }, entries: ledger };
  it('passes when balances match (with allowNegative), fails drift and negatives, kills faults', () => {
    expect(balanceMatchesLedger.assert(obs, { allowNegative: ['a'] }).ok).toBe(true);
    expect(balanceMatchesLedger.assert(obs, {}).message).toContain('a: negative balance -500');
    expect(balanceMatchesLedger.assert({ ...obs, balances: { a: -500, b: 500.25 } }, { allowNegative: ['a'] }).message).toContain('not an integer');
    allKilled(balanceMatchesLedger, obs, { allowNegative: ['a'] });
  });
});

describe('fin.refund-within-capture', () => {
  const pays = [{ id: 'p1', amount_minor: 1999, currency: 'USD', refunds: [{ amount_minor: 1500, currency: 'USD' }] }];
  it('passes within capture, fails over-refund, kills faults', () => {
    expect(refundWithinCapture.assert(pays, {}).ok).toBe(true);
    const over = [{ ...pays[0]!, refunds: [...pays[0]!.refunds, { amount_minor: 1500, currency: 'USD' }] }];
    expect(refundWithinCapture.assert(over, {}).message).toContain('refunded 3000 > captured 1999');
    allKilled(refundWithinCapture, pays);
  });
  it('fails when amounts are not mapped to integer minor units, instead of passing silently', () => {
    const unmapped = [{ id: 'p1', amount_minor: 1999, currency: 'USD', refunds: [{ amount: 1500, currency: 'USD' }] }];
    expect(refundWithinCapture.assert(unmapped as never, {}).message).toContain('without an integer amount_minor');
    expect(refundWithinCapture.assert([{ id: 'p2', amount: 10, currency: 'USD' }] as never, {}).ok).toBe(false);
  });
});

describe('fin.no-card-data-exposed', () => {
  const sources = [{ source: 'GET /__logs', text: 'card ending 1111, ts 2026-11-28T10:00:00Z, id 1234567890123' }];
  it('passes masked data, fails a full PAN, kills faults', () => {
    expect(noCardDataExposed.assert(sources, {}).ok).toBe(true);
    expect(noCardDataExposed.assert([{ source: 'err', text: '{"card_number":"4111 1111 1111 1111"}' }], {}).message).toContain('ending 1111');
    allKilled(noCardDataExposed, sources);
  });
});
