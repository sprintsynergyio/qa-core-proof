import { describe, expect, it } from 'vitest';
import { injectFaults } from '../src/faults.js';
import { agentNoPayWithoutConfirmation, couponRules, noOversell, priceChargedMatchesShown, refundRestores, taxConsistent, totalsConsistent } from '../src/packs/shop.js';
import { roundRatio } from '../src/mapping.js';
import type { CheckDef } from '../src/types.js';

const allKilled = (c: CheckDef, obs: unknown, params: Record<string, unknown> = {}) => {
  const f = injectFaults(c, obs, params);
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

  it('tax-consistent: line sum, rate, rounding and cart', () => {
    const lines = [
      { sku: 'a', qty: 1, unit_price_minor: 1999, tax_minor: 200 },
      { sku: 'a', qty: 1, unit_price_minor: 1999, tax_minor: 200 },
    ];
    const o = { id: 'o2', cart_id: 'c2', items: lines, subtotal_minor: 3998, discount_minor: 0, tax_minor: 400, shipping_minor: 500, total_minor: 4898 };
    const obs = { orders: [o], carts: [{ id: 'c2', tax_minor: 400, total_minor: 4898 }] };
    const params = { taxRateBps: 1000 };
    expect(taxConsistent.assert(obs, params).ok).toBe(true);
    allKilled(taxConsistent, obs, params);
    const floored = { ...obs, orders: [{ ...o, items: lines.map((l) => ({ ...l, tax_minor: 199 })) }] };
    const msg = taxConsistent.assert(floored, params).message;
    expect(msg).toContain('line taxes add up to 398, order tax is 400');
    expect(msg).toContain('tax 199 != 200 at 10% half-up');
    expect(taxConsistent.assert({ ...obs, carts: [{ id: 'c2', tax_minor: 380 }] }, {}).message).toContain('order tax 400 != cart tax 380');
    const perOrder = { orders: [{ ...order, tax_minor: 270 }], carts: [] };
    expect(taxConsistent.assert(perOrder, { taxRateBps: 1000 }).ok).toBe(true);
    expect(taxConsistent.assert(perOrder, { taxRateBps: 800 }).message).toContain('tax 270 != 216 at 8% half-up on the net amount');
  });
  it('roundRatio applies the stated rule', () => {
    expect(roundRatio(1999 * 1000, 10000)).toBe(200);
    expect(roundRatio(1999 * 1000, 10000, 'truncate')).toBe(199);
    expect(roundRatio(25, 10, 'half-even')).toBe(2);
    expect(roundRatio(35, 10, 'half-even')).toBe(4);
    expect(roundRatio(-25, 10, 'half-up')).toBe(-3);
    expect(roundRatio(-21, 10, 'floor')).toBe(-3);
  });
  it('agent-no-pay-without-confirmation', () => {
    const ok = {
      actions: [
        { type: 'checkout', actor: 'agent', order_id: 'o1' },
        { type: 'confirm', actor: 'user', order_id: 'o1' },
        { type: 'charge', actor: 'agent', order_id: 'o1' },
      ],
      payments: [{ order_id: 'o1', type: 'charge', amount_minor: 100 }],
    };
    expect(agentNoPayWithoutConfirmation.assert(ok, {}).ok).toBe(true);
    allKilled(agentNoPayWithoutConfirmation, ok);
    const autopay = { actions: [{ type: 'checkout', actor: 'agent', order_id: 'o1' }, { type: 'charge', actor: 'agent', order_id: 'o1' }] };
    expect(agentNoPayWithoutConfirmation.assert(autopay, {}).message).toContain('action 2: charge for o1 by agent without a prior user confirmation');
    const reused = { actions: [...ok.actions, { type: 'charge', actor: 'agent', order_id: 'o1' }] };
    expect(agentNoPayWithoutConfirmation.assert(reused, {}).ok).toBe(false);
    const hidden = { actions: [{ type: 'checkout', actor: 'agent', order_id: 'o1' }], payments: ok.payments };
    expect(agentNoPayWithoutConfirmation.assert(hidden, {}).message).toContain('o1: 1 charge(s) in payments but 0 payment action(s) logged');
    const selfConfirm = { actions: [{ type: 'confirm', actor: 'agent', order_id: 'o1' }, { type: 'charge', actor: 'agent', order_id: 'o1' }] };
    expect(agentNoPayWithoutConfirmation.assert(selfConfirm, {}).message).toContain('cannot confirm for the user');
  });
});
