import { describe, expect, it } from 'vitest';
import { parseConfig } from '../src/config.js';
import { injectFaults } from '../src/faults.js';
import { applyJoin, applyMapping, prepareJoined, type JoinSpec } from '../src/mapping.js';
import { noOversell, priceChargedMatchesShown } from '../src/packs/shop.js';
import { fetchState } from '../src/state.js';
import type { CheckDef, HttpResponse, RequestSpec, Target } from '../src/types.js';
import { InsufficientEvidence } from '../src/types.js';

/** Serves a fixed body per path; anything else is 404. */
const routes = (bodies: Record<string, unknown>): Target & { calls: string[] } => {
  const calls: string[] = [];
  return {
    calls,
    request: async (r: RequestSpec): Promise<HttpResponse> => {
      calls.push(r.path);
      return r.path in bodies ? { status: 200, body: bodies[r.path] } : { status: 404, body: null };
    },
  };
};
const ctxFor = (target: Target, state: Record<string, unknown> | undefined, vars: Record<string, unknown> = {}) =>
  ({ target, vars, steps: [], params: {}, state }) as Parameters<typeof fetchState>[0];
const allKilled = (c: CheckDef, obs: unknown, params: Record<string, unknown> = {}) => {
  const f = injectFaults(c, obs, params);
  expect(f.length).toBeGreaterThan(0);
  expect(f.every((x) => x.applicable && x.killed)).toBe(true);
};

const orders = [
  { id: 'o1', total: 1500, status: 'paid', lines: [{ sku: 'A', qty: 2 }, { sku: 'B', qty: 1 }] },
  { id: 'o2', total: 700, status: 'cancelled', lines: [{ sku: 'A', qty: 5 }] },
  { id: 'o3', total: 300, status: 'paid', lines: [{ sku: 'A', qty: 1 }] },
];
const charges = [
  { charge_id: 'c1', order: 'o1', cents: 1500 },
  { charge_id: 'c2', order: 'o3', cents: 300 },
];

describe('state join (pure)', () => {
  const pay: JoinSpec = { path: '/charges', on: { order: 'id' }, as: 'payments' };
  it('many: attaches every match as a list (empty when none)', () => {
    const out = applyJoin(orders, pay, prepareJoined(charges, pay)) as { id: string; payments: unknown[] }[];
    expect(out.map((o) => o.payments.length)).toEqual([1, 0, 1]);
  });
  it('one: exactly one match, value picks a field', () => {
    const j: JoinSpec = { ...pay, mode: 'one', value: 'cents', optional: true };
    const out = applyJoin(orders, j, prepareJoined(charges, j)) as Record<string, unknown>[];
    expect(out.map((o) => o.payments)).toEqual([1500, undefined, 300]);
  });
  it('one: REFUSED when two records match (ambiguous)', () => {
    const j: JoinSpec = { ...pay, mode: 'one' };
    const dup = [...charges, { charge_id: 'c9', order: 'o1', cents: 1 }];
    expect(() => applyJoin(orders.slice(0, 1), j, prepareJoined(dup, j))).toThrow(/ambiguous, 2 records match/);
  });
  it('one: REFUSED when nothing matches, unless optional', () => {
    const j: JoinSpec = { ...pay, mode: 'one' };
    expect(() => applyJoin(orders, j, prepareJoined(charges, j))).toThrow(/no record matches/);
  });
  it('REFUSED when a key is missing on either side, or "as" already exists', () => {
    expect(() => applyJoin([{ ref: 'x' }], pay, prepareJoined(charges, pay))).toThrow(InsufficientEvidence);
    expect(() => applyJoin(orders, pay, prepareJoined([{ cents: 1 }], pay))).toThrow(/without a usable key "order"/);
    expect(() => applyJoin([{ id: 'o1', payments: [] }], pay, prepareJoined(charges, pay))).toThrow(/already exists/);
  });
  it('unwind + where + sum: units sold per SKU from non-cancelled order lines', () => {
    const j: JoinSpec = { path: '/orders', unwind: 'lines', fields: { sku: 'sku', qty: 'qty', status: '$parent.status' }, where: { status: ['paid', 'shipped'] }, on: { sku: 'sku' }, as: 'sold', mode: 'sum', value: 'qty' };
    const out = applyJoin([{ sku: 'A' }, { sku: 'B' }, { sku: 'C' }], j, prepareJoined(orders, j));
    expect(out).toEqual([{ sku: 'A', sold: 3 }, { sku: 'B', sold: 1 }, { sku: 'C', sold: 0 }]);
  });
  it('count and composite keys', () => {
    const j: JoinSpec = { path: '/x', on: { a: 'a', b: 'b' }, as: 'n', mode: 'count' };
    const out = applyJoin([{ a: 1, b: 'x' }, { a: 1, b: 'y' }], j, prepareJoined([{ a: '1', b: 'x' }, { a: 1, b: 'x' }, { a: 1, b: 'z' }], j));
    expect(out).toEqual([{ a: 1, b: 'x', n: 2 }, { a: 1, b: 'y', n: 0 }]);
  });
  it('sum: REFUSED on a non-numeric value', () => {
    const j: JoinSpec = { ...pay, mode: 'sum', value: 'cents' };
    expect(() => applyJoin(orders, j, prepareJoined([{ order: 'o1', cents: '15.00' }], j))).toThrow(/not a number/);
  });
  it('applyMapping refuses a join whose data was not read', () => {
    expect(() => applyMapping(orders, { join: [pay] })).toThrow(/not read/);
  });
});

describe('state join through fetchState, with checks and their faults', () => {
  const products = { products: [{ sku: 'A', initial: 10, on_hand: 7 }, { sku: 'B', initial: 5, on_hand: 4 }] };
  const yaml = `
version: 1
project: joins
target: { baseUrl: http://localhost:9 }
state:
  /products:
    pick: products
    keep: false
    fields: { sku: sku, initial: initial, stock: on_hand }
    join:
      - path: /orders
        unwind: lines
        fields: { sku: sku, qty: qty, status: $parent.status }
        where: { status: paid }
        on: { sku: sku }
        as: sold
        mode: sum
        value: qty
    toMap: { key: sku }
  /orders:
    pick: ""
    keep: false
    fields: { id: id, total_minor: total }
  /orders?view=charges:
    pick: ""
    keep: false
    fields: { id: id }
    join:
      - { path: /charges, on: { order: id }, as: charge, mode: one, optional: true, fields: { order: order, amount_minor: cents } }
scenarios:
  - id: s
    steps: []
    checks: [{ id: shop.no-oversell, with: { inventoryPath: /products } }]
`;
  it('validates in proof.yaml and rejects a join without "as"', () => {
    expect(() => parseConfig(yaml)).not.toThrow();
    expect(() => parseConfig(yaml.replace('        as: sold\n', ''))).toThrow(/as/);
  });
  it('inventory = products + sold units from orders; no-oversell passes and kills its faults', async () => {
    const { state } = parseConfig(yaml);
    const t = routes({ '/products': products, '/orders': orders });
    const inv = await fetchState(ctxFor(t, state), '/products', { expect: 'object' });
    expect(inv).toEqual({ A: { sku: 'A', initial: 10, stock: 7, sold: 3 }, B: { sku: 'B', initial: 5, stock: 4, sold: 1 } });
    expect(t.calls).toEqual(['/products', '/orders']);
    expect(noOversell.assert(inv, {}).ok).toBe(true);
    allKilled(noOversell, inv);
  });
  it('a cancelled order counted as sold (a real bug) FAILs through the join', async () => {
    const { state } = parseConfig(yaml.replace('where: { status: paid }', 'where: { status: [paid, cancelled] }'));
    const inv = await fetchState(ctxFor(routes({ '/products': products, '/orders': orders }), state), '/products', { expect: 'object' });
    const r = noOversell.assert(inv, {});
    expect(r.ok).toBe(false);
    expect(r.message).toContain('A: stock 7 + sold 8 != initial 10');
  });
  it('orders joined with charges feed price-charged; a duplicated charge row is REFUSED, not guessed', async () => {
    const { state } = parseConfig(yaml);
    const paid = orders.filter((o) => o.status === 'paid');
    const t = routes({ '/orders': paid, '/orders?view=charges': paid, '/charges': charges });
    const os = (await fetchState(ctxFor(t, state), '/orders')) as unknown[];
    const joined = (await fetchState(ctxFor(t, state), '/orders?view=charges')) as { id: string; charge: { amount_minor: number } }[];
    const ps = joined.map((o) => ({ order_id: o.id, type: 'charge', amount_minor: o.charge.amount_minor }));
    const obs = { orders: os, payments: ps };
    expect(priceChargedMatchesShown.assert(obs, {}).ok).toBe(true);
    allKilled(priceChargedMatchesShown, obs);
    const dup = routes({ '/orders?view=charges': paid, '/charges': [...charges, { charge_id: 'c3', order: 'o1', cents: 1500 }] });
    await expect(fetchState(ctxFor(dup, state), '/orders?view=charges')).rejects.toThrow(/ambiguous/);
  });
  it('a failed join read is REFUSED with the path', async () => {
    const { state } = parseConfig(yaml);
    await expect(fetchState(ctxFor(routes({ '/products': products }), state), '/products')).rejects.toThrow(/GET \/orders returned HTTP 404/);
  });
});
