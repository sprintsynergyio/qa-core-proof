import { describe, expect, it } from 'vitest';
import { injectFaults } from '../src/faults.js';
import { couponRules, noOversell, priceChargedMatchesShown, refundRestores, totalsConsistent } from '../src/packs/shop.js';
import type { CheckDef } from '../src/types.js';

const allKilled = (c: CheckDef, obs: unknown) => {
  const f = injectFaults(c, obs, {});
  expect(f.length).toBeGreaterThan(0);
  expect(f.every((x) => x.applicable && x.killed)).toBe(true);
};
const order = { id: 'o1', cart_id: 'c1', status: 'paid', items: [{ sku: 's', qty: 3, unit_price_minor: 1000 }], subtotal_minor: 3000, discount_minor: 300, tax_minor: 270, shipping_minor: 500, total_minor: 3470 };
const cart = { id: 'c1', subtotal_minor: 3000, discount_minor: 300, total_minor: 3470, coupons: ['SAVE10'] };
const inv = { s: { initial: 5, stock: 2, sold: 3 } };

describe('ShopProof', () => {
  it('totals-consistent', () => {
    const obs = { orders: [order], carts: [cart] };
    expect(totalsConsistent.assert(obs, {}).ok).toBe(true);
    expect(totalsConsistent.assert({ orders: [{ ...order, tax_minor: 300, total_minor: 3500 }], carts: [cart] }, {}).message).toContain('order total 3500 != cart total 3470');
    allKilled(totalsConsistent, obs);
  });
  it('price-charged-matches-shown', () => {
    const obs = { orders: [order], payments: [{ order_id: 'o1', type: 'charge', amount_minor: 3470 }] };
    expect(priceChargedMatchesShown.assert(obs, {}).ok).toBe(true);
    expect(priceChargedMatchesShown.assert({ ...obs, payments: [{ order_id: 'o1', type: 'charge', amount_minor: 3000 }] }, {}).message).toContain('charged 3000 != shown total 3470');
    allKilled(priceChargedMatchesShown, obs);
  });
  it('no-oversell', () => {
    expect(noOversell.assert(inv, {}).ok).toBe(true);
    expect(noOversell.assert({ s: { initial: 5, stock: -3, sold: 8 } }, {}).message).toContain('stock -3 below zero');
    allKilled(noOversell, inv);
  });
  it('coupon-rules', () => {
    const coupons = { SAVE10: { exclusive: true }, FIVEOFF: { exclusive: true }, OLD: { expired: true } };
    const obs = { coupons, carts: [cart] };
    expect(couponRules.assert(obs, {}).ok).toBe(true);
    expect(couponRules.assert({ coupons, carts: [{ ...cart, coupons: ['SAVE10', 'FIVEOFF'] }] }, {}).message).toContain('2 exclusive coupons stacked');
    expect(couponRules.assert({ coupons, carts: [{ ...cart, coupons: ['OLD'] }] }, {}).message).toContain('expired coupon OLD');
    allKilled(couponRules, obs);
  });
  it('refund-restores', () => {
    const obs = {
      orders: [{ ...order, status: 'cancelled' }],
      payments: [
        { order_id: 'o1', type: 'charge', amount_minor: 3470 },
        { order_id: 'o1', type: 'refund', amount_minor: 3470 },
      ],
      inventory: { s: { initial: 5, stock: 5, sold: 0 } },
    };
    expect(refundRestores.assert(obs, {}).ok).toBe(true);
    const twice = { ...obs, payments: [...obs.payments, { order_id: 'o1', type: 'refund', amount_minor: 3470 }], inventory: { s: { initial: 5, stock: 8, sold: 0 } } };
    expect(refundRestores.assert(twice, {}).message).toContain('2 refunds, expected 1');
    allKilled(refundRestores, obs);
  });
});
