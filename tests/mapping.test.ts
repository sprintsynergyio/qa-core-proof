import { describe, expect, it } from 'vitest';
import { parseConfig } from '../src/config.js';
import { applyMapping, toMinorUnits } from '../src/mapping.js';
import { ledgerBalanced } from '../src/packs/fin.js';
import { fetchState } from '../src/state.js';
import type { HttpResponse, RequestSpec, Target } from '../src/types.js';
import { InsufficientEvidence } from '../src/types.js';

const fixed = (body: unknown): Target => ({ request: async (_r: RequestSpec): Promise<HttpResponse> => ({ status: 200, body }) });

describe('toMinorUnits', () => {
  it('converts decimals exactly, without float error', () => {
    expect(toMinorUnits('19.99', 2)).toBe(1999);
    expect(toMinorUnits(0.1 + 0.2, 2, 'half-up')).toBe(30);
    expect(toMinorUnits('1234', 0)).toBe(1234);
    expect(toMinorUnits('1.234', 3)).toBe(1234);
    expect(toMinorUnits('-5.5', 2)).toBe(-550);
  });
  it('keeps fractions with exact, rounds by the stated rule otherwise', () => {
    expect(toMinorUnits('10.005', 2)).toBe(1000.5);
    expect(toMinorUnits('10.005', 2, 'half-up')).toBe(1001);
    expect(toMinorUnits('10.005', 2, 'half-even')).toBe(1000);
    expect(toMinorUnits('10.015', 2, 'half-even')).toBe(1002);
    expect(toMinorUnits('10.0051', 2, 'half-even')).toBe(1001);
    expect(toMinorUnits('10.009', 2, 'truncate')).toBe(1000);
    expect(toMinorUnits('-10.001', 2, 'floor')).toBe(-1001);
    expect(toMinorUnits('-10.001', 2, 'ceil')).toBe(-1000);
  });
  it('refuses non-numeric amounts', () => {
    expect(() => toMinorUnits('abc', 2)).toThrow(InsufficientEvidence);
  });
});

describe('applyMapping', () => {
  it('splits transfers into balanced ledger legs with currency exponents', () => {
    const txs = [
      { transaction_id: 't1', source: 'alice', destination: 'bob', amount: '12.50', currency: 'USD' },
      { transaction_id: 't2', source: 'bob', destination: 'alice', amount: 500, currency: 'JPY' },
    ];
    const amount = { from: 'amount', minor: { currencyFrom: 'currency' } };
    const out = applyMapping(txs, {
      fields: { txId: 'transaction_id', amount_minor: amount },
      keep: false,
      split: [
        { account: 'source', direction: { value: 'debit' } },
        { account: 'destination', direction: { value: 'credit' } },
      ],
    });
    expect(out).toEqual([
      { txId: 't1', amount_minor: 1250, account: 'alice', direction: 'debit' },
      { txId: 't1', amount_minor: 1250, account: 'bob', direction: 'credit' },
      { txId: 't2', amount_minor: 500, account: 'bob', direction: 'debit' },
      { txId: 't2', amount_minor: 500, account: 'alice', direction: 'credit' },
    ]);
    expect(ledgerBalanced.assert(out, {}).ok).toBe(true);
  });
  it('renames values, turns lists into maps and maps into lists', () => {
    expect(applyMapping([{ id: 'a', bal: '1.00' }, { id: 'b', bal: '-0.5' }], { fields: { amount_minor: { from: 'bal', minor: { exponent: 2 } } }, toMap: { key: 'id', value: 'amount_minor' } })).toEqual({ a: 100, b: -50 });
    expect(applyMapping({ s1: { qty: 2 } }, { toList: { keyAs: 'sku' } })).toEqual([{ sku: 's1', qty: 2 }]);
    expect(applyMapping({ id: 'x', d: 'DR' }, { wrap: true, fields: { direction: { from: 'd', values: { DR: 'debit', CR: 'credit' } } } })).toEqual([{ id: 'x', d: 'DR', direction: 'debit' }]);
    expect(applyMapping({ s1: { on_hand: 3 } }, { each: 'values', fields: { stock: 'on_hand' } })).toEqual({ s1: { on_hand: 3, stock: 3 } });
  });
  it('refuses on shape mismatches', () => {
    expect(() => applyMapping({ a: 1 }, { toMap: { key: 'id' } })).toThrow(InsufficientEvidence);
    expect(() => applyMapping([{ amount: 1 }], { fields: { amount_minor: { from: 'amount', minor: { currencyFrom: 'currency' } } } })).toThrow(/no currency/);
  });
});

describe('nested items mapping', () => {
  it('maps each item of a nested list', () => {
    const body = [{ payment_id: 'pay_1', amount_received: 1000, currency: 'USD', refunds: [{ refund_id: 'r1', amount: 600, currency: 'USD' }] }];
    const out = applyMapping(body, {
      keep: false,
      fields: { id: 'payment_id', amount_minor: 'amount_received', currency: 'currency', refunds: { from: 'refunds', items: { amount_minor: 'amount', currency: 'currency' } } },
    });
    expect(out).toEqual([{ id: 'pay_1', amount_minor: 1000, currency: 'USD', refunds: [{ amount_minor: 600, currency: 'USD' }] }]);
  });
  it('treats a null nested list as empty', () => {
    expect(applyMapping([{ refunds: null }], { keep: false, fields: { refunds: { from: 'refunds', items: { amount_minor: 'amount' } } } })).toEqual([{ refunds: [] }]);
  });
  it('refuses when the nested value is not a list', () => {
    expect(() => applyMapping([{ refunds: 'x' }], { fields: { refunds: { from: 'refunds', items: { amount_minor: 'amount' } } } })).toThrow(InsufficientEvidence);
  });
});

describe('state mapping in proof.yaml', () => {
  const yaml = `
version: 1
project: mapped
target: { baseUrl: http://localhost:9 }
state:
  /v1/ledger:
    pick: data
    fields:
      txId: tx
      direction: { from: side, values: { D: debit, C: credit } }
      amount_minor: { from: amount, minor: { exponent: 2, rounding: half-even } }
scenarios:
  - id: s
    steps: []
    checks: [{ id: fin.ledger-balanced, with: { ledgerPath: /v1/ledger } }]
`;
  it('validates and is applied by fetchState', async () => {
    const config = parseConfig(yaml);
    const body = { data: [{ tx: 't', side: 'D', account: 'a', amount: '1.10' }, { tx: 't', side: 'C', account: 'b', amount: 1.1 }] };
    const obs = await fetchState({ target: fixed(body), vars: {}, steps: [], params: {}, state: config.state }, '/v1/ledger', { pick: 'entries', expect: 'array' });
    expect(obs).toMatchObject([{ txId: 't', direction: 'debit', amount_minor: 110 }, { direction: 'credit', amount_minor: 110 }]);
  });
  it('matches a mapping key with {{vars}} when the check passes an already-resolved path', async () => {
    const state = { '/payments/{{pid}}': { pick: '', wrap: true, keep: false, fields: { id: 'payment_id' } } };
    const ctx = { target: fixed({ payment_id: 'pay_1' }), vars: { pid: 'pay_1' }, steps: [], params: {}, state };
    expect(await fetchState(ctx, '/payments/pay_1', { pick: 'payments' })).toEqual([{ id: 'pay_1' }]);
    expect(await fetchState(ctx, '/payments/{{pid}}', { pick: 'payments' })).toEqual([{ id: 'pay_1' }]);
  });
  it('skips mapping keys whose variables are not set in this run', async () => {
    const state = { '/orders/{{orderId}}': { pick: 'x' }, '/payments/{{pid}}': { pick: '', wrap: true } };
    const ctx = { target: fixed({ payment_id: 'pay_1' }), vars: { pid: 'pay_1' }, steps: [], params: {}, state };
    expect(await fetchState(ctx, '/payments/pay_1')).toEqual([{ payment_id: 'pay_1' }]);
  });
  it('rejects a bad rounding rule', () => {
    expect(() => parseConfig(yaml.replace('half-even', 'bankers'))).toThrow(/rounding/);
  });
});

describe('examples', () => {
  it('every examples/*/proof.yaml is valid with the built-in checks', async () => {
    const { readdirSync, readFileSync } = await import('node:fs');
    const { BUILTIN_PACKS } = await import('../src/packs/index.js');
    const known = new Set(BUILTIN_PACKS.flatMap((p) => p.checks.map((c) => c.id)));
    for (const dir of readdirSync('examples')) {
      expect(() => parseConfig(readFileSync(`examples/${dir}/proof.yaml`, 'utf8'), known), dir).not.toThrow();
    }
  });
});

describe('field negate', () => {
  it('flips a negative decimal discount to a positive minor amount (Spree stores discounts as negative)', () => {
    const out = applyMapping({ discount_total: '-5.00', zero: '0.00' }, { wrap: true, keep: false, fields: { discount_minor: { from: 'discount_total', minor: { exponent: 2 }, negate: true }, z: { from: 'zero', minor: { exponent: 2 }, negate: true } } });
    expect(out).toEqual([{ discount_minor: 500, z: 0 }]);
    expect(Object.is((out as { z: number }[])[0]?.z, -0)).toBe(false);
  });
  it('refuses to negate a non-number (a decimal string without minor:)', () => {
    expect(() => applyMapping({ d: '-5.00' }, { wrap: true, fields: { d: { from: 'd', negate: true } } })).toThrow(InsufficientEvidence);
  });
  it('is accepted by the proof.yaml schema', () => {
    const yaml = `version: 1\nproject: p\ntarget: { baseUrl: "http://x" }\npacks: [shop]\nstate:\n  /orders:\n    fields:\n      discount_minor: { from: discount_total, minor: { exponent: 2 }, negate: true }\nscenarios:\n  - { id: s, steps: [], checks: [shop.totals-consistent] }\n`;
    expect(() => parseConfig(yaml)).not.toThrow();
    expect(() => parseConfig(yaml.replace('negate: true', 'negate: yes-please'))).toThrow();
  });
});
