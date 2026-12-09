import { describe, expect, it } from 'vitest';
import { injectFaults } from '../src/faults.js';
import { parseConfig } from '../src/config.js';
import { balanceMatchesLedger, chargebackConsistent, finPack, fxRounding, fxTargetMinor, ledgerBalanced, noCardDataExposed, noDoubleCharge, refundWithinCapture } from '../src/packs/fin.js';
import { runProof } from '../src/runner.js';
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

const usdJpy = {
  id: 'fx1',
  source_amount_minor: 1000,
  source_currency: 'USD',
  target_amount_minor: 1494,
  target_currency: 'JPY',
  rate_numerator: 14937,
  rate_denominator: 100,
  rounding: 'half-even',
};
const usdEur = {
  id: 'fx2',
  source_amount_minor: 2000,
  source_currency: 'USD',
  target_amount_minor: 1840,
  target_currency: 'EUR',
  rate_numerator: 92,
  rate_denominator: 100,
  rounding: 'half-even',
};
const payment = {
  id: 'p1',
  amount_minor: 10000,
  currency: 'USD',
  refunds: [] as { amount_minor: number; currency?: string }[],
  chargebacks: [
    { id: 'dp_lost', amount_minor: 2000, currency: 'USD', status: 'lost' },
    { id: 'dp_won', amount_minor: 9000, currency: 'USD', status: 'won' },
  ],
};

describe('fin.fx-rounding', () => {
  it('passes JPY (exponent 0) and an exact EUR rate, fails truncation, kills faults', () => {
    expect(fxTargetMinor(1000n, 2, 0, 14937n, 100n, 'half-even')).toBe(1494n);
    expect(fxTargetMinor(1000n, 2, 0, 14937n, 100n, 'truncate')).toBe(1493n);
    expect(fxTargetMinor(100n, 2, 3, 3765n, 10000n, 'half-even')).toBe(376n);
    expect(fxTargetMinor(100n, 2, 3, 3765n, 10000n, 'half-up')).toBe(377n);
    const rows = [usdJpy, usdEur];
    expect(fxRounding.assert(rows, {}).ok).toBe(true);
    expect(fxRounding.assert([{ ...usdJpy, target_amount_minor: 1493 }], {}).message).toContain('target 1493 JPY != 1494');
    allKilled(fxRounding, rows);
  });
});

describe('fin.chargeback-consistent', () => {
  it('passes a lost dispute and a won dispute, fails a duplicate and an over-capture, kills faults', () => {
    expect(chargebackConsistent.assert([payment], {}).ok).toBe(true);
    const dup = [{ ...payment, chargebacks: [...payment.chargebacks, payment.chargebacks[0]] }];
    expect(chargebackConsistent.assert(dup, {}).message).toContain('duplicate chargeback id');
    const over = [{ ...payment, chargebacks: [{ ...payment.chargebacks[0]!, amount_minor: 10001 }, payment.chargebacks[1]!] }];
    expect(chargebackConsistent.assert(over, {}).message).toContain('open and lost chargebacks 10001 > captured 10000');
    allKilled(chargebackConsistent, [payment]);
  });
});

type FinBug = 'none' | 'fx-truncate' | 'double-chargeback';
class FinEndState implements Target {
  constructor(private readonly bug: FinBug) {}
  async request(req: RequestSpec): Promise<HttpResponse> {
    if (req.method === 'POST') return { status: 204, body: null };
    if (req.path === '/fx') {
      return { status: 200, body: { conversions: [this.bug === 'fx-truncate' ? { ...usdJpy, target_amount_minor: 1493 } : usdJpy, usdEur] } };
    }
    if (req.path === '/payments') {
      const cbs = this.bug === 'double-chargeback' ? [payment.chargebacks[0], payment.chargebacks[0], payment.chargebacks[1]] : payment.chargebacks;
      return { status: 200, body: { payments: [{ ...payment, chargebacks: cbs }] } };
    }
    return { status: 404, body: null };
  }
}
const FIN_YAML = `
version: 1
project: fin-bugs
target: { baseUrl: http://localhost:9, reset: { method: POST, path: /reset } }
packs: [fin]
runs: 1
scenarios:
  - id: fx
    steps: []
    checks: [fin.fx-rounding]
  - id: dispute
    steps: []
    checks: [fin.chargeback-consistent]
`;

describe('FinProof planted bugs', () => {
  const verdicts = async (bug: FinBug) =>
    Object.fromEntries((await runProof({ config: parseConfig(FIN_YAML), target: new FinEndState(bug), packs: [finPack] })).scenarios.flatMap((s) => s.checks.map((c) => [c.checkId, c.verdict])));

  it('PASS when FX and chargebacks are consistent, and each planted bug fails only its check', async () => {
    expect(await verdicts('none')).toEqual({ 'fin.fx-rounding': 'PASS', 'fin.chargeback-consistent': 'PASS' });
    expect(await verdicts('fx-truncate')).toEqual({ 'fin.fx-rounding': 'FAIL', 'fin.chargeback-consistent': 'PASS' });
    expect(await verdicts('double-chargeback')).toEqual({ 'fin.fx-rounding': 'PASS', 'fin.chargeback-consistent': 'FAIL' });
  });
});
