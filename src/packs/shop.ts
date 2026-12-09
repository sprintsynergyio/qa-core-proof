import { fetchState, param } from '../state.js';
import { roundRatio, type Rounding } from '../mapping.js';
import type { CheckContext, CheckDef, Pack } from '../types.js';
import { InsufficientEvidence } from '../types.js';

interface OrderLine {
  sku: string;
  qty: number;
  unit_price_minor: number;
  discount_minor?: number;
  tax_minor?: number;
  qty_returned?: number;
}
interface Order {
  id: string;
  cart_id?: string;
  status?: string;
  items: OrderLine[];
  subtotal_minor: number;
  discount_minor: number;
  tax_minor: number;
  shipping_minor: number;
  total_minor: number;
  /** Charge minus refunds, recorded by the app. Required for partial refunds. */
  remaining_minor?: number;
}
interface Cart {
  id: string;
  tax_minor?: number;
  total_minor?: number;
  subtotal_minor?: number;
  discount_minor?: number;
  coupons?: string[];
}
interface Payment {
  order_id: string;
  type: 'charge' | 'refund';
  amount_minor: number;
}
type Inventory = Record<string, { initial: number; stock: number; sold: number }>;

const result = (problems: string[], okMessage: string) =>
  problems.length
    ? { ok: false, message: problems.slice(0, 5).join('; ') + (problems.length > 5 ? ` (+${problems.length - 5} more)` : ''), details: problems }
    : { ok: true, message: okMessage };

const list = (ctx: CheckContext, key: string, path: string, pick: string) =>
  fetchState(ctx, param(ctx.params, `${key}Path`, path), { pick: param(ctx.params, `${key}ListPath`, pick), expect: 'array' });
const orders = (ctx: CheckContext) => list(ctx, 'orders', '/orders', 'orders') as Promise<Order[]>;
const payments = (ctx: CheckContext) => list(ctx, 'payments', '/payments', 'payments') as Promise<Payment[]>;
const inventory = (ctx: CheckContext) =>
  fetchState(ctx, param(ctx.params, 'inventoryPath', '/inventory'), { pick: param(ctx.params, 'inventoryMapPath', 'inventory'), expect: 'object' }) as Promise<Inventory>;
const sumBy = (ps: Payment[], orderId: string, type: Payment['type']) => ps.filter((p) => p.order_id === orderId && p.type === type).reduce((s, p) => s + p.amount_minor, 0);

/** shop.totals-consistent: order total = items - discount + tax + shipping, and equals the cart total. */
export const totalsConsistent: CheckDef = {
  id: 'shop.totals-consistent',
  pack: 'shop',
  title: 'Order totals add up and match the cart',
  severity: 'critical',
  description: 'Reads orders (GET /orders) and carts (GET /carts). For each order: subtotal = sum(qty x unit price), total = subtotal - discount + tax + shipping, all integers in minor units, and total equals its cart total.',
  async observe(ctx) {
    return { orders: await orders(ctx), carts: (await list(ctx, 'carts', '/carts', 'carts')) as Cart[] };
  },
  assert(obs) {
    const { orders: os, carts } = obs as { orders: Order[]; carts: Cart[] };
    const problems: string[] = [];
    for (const o of os) {
      const nums = [o.subtotal_minor, o.discount_minor, o.tax_minor, o.shipping_minor, o.total_minor];
      if (!nums.every(Number.isInteger)) problems.push(`${o.id}: amounts are not integers in minor units`);
      const items = o.items.reduce((s, i) => s + i.qty * i.unit_price_minor, 0);
      if (items !== o.subtotal_minor) problems.push(`${o.id}: subtotal ${o.subtotal_minor} != items ${items}`);
      const expected = o.subtotal_minor - o.discount_minor + o.tax_minor + o.shipping_minor;
      if (expected !== o.total_minor) problems.push(`${o.id}: total ${o.total_minor} != ${expected} (subtotal - discount + tax + shipping)`);
      const cart = carts.find((c) => c.id === o.cart_id);
      if (o.cart_id && cart && cart.total_minor !== o.total_minor) problems.push(`${o.id}: order total ${o.total_minor} != cart total ${cart.total_minor}`);
    }
    if (!os.length) problems.push('no orders to check');
    return result(problems, `${os.length} order(s) consistent`);
  },
  mutants: [
    {
      id: 'total-plus-one',
      description: 'Add 1 to the first order total',
      mutate: (obs) => {
        const o = (obs as { orders: Order[] }).orders[0];
        if (!o) return undefined;
        o.total_minor += 1;
        return obs;
      },
    },
    {
      id: 'cart-drift',
      description: 'Change the cart total of the first order (tax and total shifted together)',
      mutate: (obs) => {
        const { orders: os, carts } = obs as { orders: Order[]; carts: Cart[] };
        const c = carts.find((x) => x.id === os[0]?.cart_id);
        if (!c || c.total_minor === undefined) return undefined;
        c.total_minor += 30;
        return obs;
      },
    },
  ],
};

/** shop.price-charged-matches-shown: the amount charged equals the order total shown at checkout. */
export const priceChargedMatchesShown: CheckDef = {
  id: 'shop.price-charged-matches-shown',
  pack: 'shop',
  title: 'Amount charged equals the total shown',
  severity: 'critical',
  description: 'Reads orders and payments. For each order, the sum of its charges equals its total_minor (the total shown at checkout).',
  async observe(ctx) {
    return { orders: await orders(ctx), payments: await payments(ctx) };
  },
  assert(obs) {
    const { orders: os, payments: ps } = obs as { orders: Order[]; payments: Payment[] };
    const problems = os.flatMap((o) => {
      const charged = sumBy(ps, o.id, 'charge');
      return charged === o.total_minor ? [] : [`${o.id}: charged ${charged} != shown total ${o.total_minor}`];
    });
    if (!os.length) problems.push('no orders to check');
    return result(problems, `${os.length} order(s) charged as shown`);
  },
  mutants: [
    {
      id: 'overcharge',
      description: 'Add 1 to the first charge',
      mutate: (obs) => {
        const p = (obs as { payments: Payment[] }).payments.find((x) => x.type === 'charge');
        if (!p) return undefined;
        p.amount_minor += 1;
        return obs;
      },
    },
  ],
};

/** shop.no-oversell: stock never goes below zero and sold never exceeds initial stock. */
export const noOversell: CheckDef = {
  id: 'shop.no-oversell',
  pack: 'shop',
  title: 'No overselling, even under concurrent orders',
  severity: 'critical',
  description: 'Reads inventory (GET /inventory, map sku -> {initial, stock, sold}). For each SKU: stock >= 0, sold <= initial, and stock + sold = initial. Use with a concurrent step to test races.',
  async observe(ctx) {
    return inventory(ctx);
  },
  assert(obs) {
    const inv = obs as Inventory;
    const problems: string[] = [];
    for (const [sku, s] of Object.entries(inv)) {
      if (s.stock < 0) problems.push(`${sku}: stock ${s.stock} below zero`);
      if (s.sold > s.initial) problems.push(`${sku}: sold ${s.sold} > initial stock ${s.initial}`);
      if (s.stock + s.sold !== s.initial) problems.push(`${sku}: stock ${s.stock} + sold ${s.sold} != initial ${s.initial}`);
    }
    return result(problems, `${Object.keys(inv).length} SKU(s) within stock`);
  },
  mutants: [
    {
      id: 'oversold',
      description: 'Sell one more unit than stock allows on the first SKU',
      mutate: (obs) => {
        const s = Object.values(obs as Inventory)[0];
        if (!s) return undefined;
        s.sold = s.initial + 1;
        s.stock = -1;
        return obs;
      },
    },
  ],
};

interface CouponDef {
  exclusive?: boolean;
  expired?: boolean;
}

/** shop.coupon-rules: no stacked exclusive coupons, no expired coupons, discount <= subtotal. */
export const couponRules: CheckDef = {
  id: 'shop.coupon-rules',
  pack: 'shop',
  title: 'Coupon rules hold',
  severity: 'high',
  description: 'Reads coupon definitions (GET /coupons, map code -> {exclusive, expired}) and carts (GET /carts). No cart may hold more than one exclusive coupon or any expired coupon, and the discount may not exceed the subtotal.',
  async observe(ctx) {
    const coupons = await fetchState(ctx, param(ctx.params, 'couponsPath', '/coupons'), { pick: param(ctx.params, 'couponsMapPath', 'coupons'), expect: 'object' });
    return { coupons, carts: (await list(ctx, 'carts', '/carts', 'carts')) as Cart[] };
  },
  assert(obs) {
    const { coupons, carts } = obs as { coupons: Record<string, CouponDef>; carts: Cart[] };
    const problems: string[] = [];
    for (const c of carts) {
      const codes = c.coupons ?? [];
      const exclusive = codes.filter((k) => coupons[k]?.exclusive);
      if (exclusive.length > 1) problems.push(`${c.id}: ${exclusive.length} exclusive coupons stacked (${exclusive.join(', ')})`);
      for (const k of codes) if (!coupons[k]) problems.push(`${c.id}: unknown coupon ${k}`);
      for (const k of codes) if (coupons[k]?.expired) problems.push(`${c.id}: expired coupon ${k} applied`);
      if ((c.discount_minor ?? 0) > (c.subtotal_minor ?? 0)) problems.push(`${c.id}: discount ${c.discount_minor} > subtotal ${c.subtotal_minor}`);
    }
    if (!carts.some((c) => (c.coupons ?? []).length)) problems.push('no cart has a coupon to check');
    return result(problems, `${carts.length} cart(s) follow coupon rules`);
  },
  mutants: [
    {
      id: 'stack-exclusive',
      description: 'Add a second exclusive coupon to the first cart with a coupon',
      mutate: (obs) => {
        const { coupons, carts } = obs as { coupons: Record<string, CouponDef>; carts: Cart[] };
        const c = carts.find((x) => (x.coupons ?? []).length);
        const extra = Object.keys(coupons).find((k) => coupons[k]?.exclusive && !coupons[k]?.expired && !c?.coupons?.includes(k));
        if (!c || !extra) return undefined;
        c.coupons = [...(c.coupons ?? []), extra];
        return obs;
      },
    },
    {
      id: 'discount-over-subtotal',
      description: 'Set the first cart discount above its subtotal',
      mutate: (obs) => {
        const c = (obs as { carts: Cart[] }).carts[0];
        if (!c || c.subtotal_minor === undefined) return undefined;
        c.discount_minor = c.subtotal_minor + 1;
        return obs;
      },
    },
  ],
};

/** shop.refund-restores: a cancelled order refunds exactly what was paid, once, and restores stock once. */
export const refundRestores: CheckDef = {
  id: 'shop.refund-restores',
  pack: 'shop',
  title: 'Cancel refunds once and restores stock once',
  severity: 'critical',
  description: 'Reads orders, payments and inventory. Each cancelled order has exactly one refund equal to its charges, and inventory satisfies stock + sold = initial (stock not restored twice).',
  async observe(ctx) {
    return { orders: await orders(ctx), payments: await payments(ctx), inventory: await inventory(ctx) };
  },
  assert(obs) {
    const { orders: os, payments: ps, inventory: inv } = obs as { orders: Order[]; payments: Payment[]; inventory: Inventory };
    const problems: string[] = [];
    const cancelled = os.filter((o) => o.status === 'cancelled');
    for (const o of cancelled) {
      const refunds = ps.filter((p) => p.order_id === o.id && p.type === 'refund');
      const charged = sumBy(ps, o.id, 'charge');
      const refunded = sumBy(ps, o.id, 'refund');
      if (refunds.length !== 1) problems.push(`${o.id}: ${refunds.length} refunds, expected 1`);
      if (refunded !== charged) problems.push(`${o.id}: refunded ${refunded} != charged ${charged}`);
    }
    for (const [sku, s] of Object.entries(inv)) if (s.stock + s.sold !== s.initial) problems.push(`${sku}: stock ${s.stock} + sold ${s.sold} != initial ${s.initial}`);
    if (!cancelled.length) problems.push('no cancelled order to check');
    return result(problems, `${cancelled.length} cancelled order(s) refunded and restocked once`);
  },
  mutants: [
    {
      id: 'double-refund',
      description: 'Duplicate the refund of the first cancelled order',
      mutate: (obs) => {
        const { payments: ps } = obs as { payments: Payment[] };
        const r = ps.find((p) => p.type === 'refund');
        if (!r) return undefined;
        ps.push({ ...r });
        return obs;
      },
    },
    {
      id: 'double-restock',
      description: 'Restore one extra unit of stock on the first SKU',
      mutate: (obs) => {
        const s = Object.values((obs as { inventory: Inventory }).inventory)[0];
        if (!s) return undefined;
        s.stock += 1;
        return obs;
      },
    },
  ],
};

/** shop.tax-consistent: tax agrees from line to order to cart (and charge), in integer minor units. */
export const taxConsistent: CheckDef = {
  id: 'shop.tax-consistent',
  pack: 'shop',
  title: 'Tax is consistent from cart to order to charge',
  severity: 'critical',
  description:
    'Reads orders (GET /orders) and carts (GET /carts). For each order: all tax amounts are integers in minor units; if lines carry tax_minor, their sum equals the order tax_minor; ' +
    'if `taxRateBps` is set (1000 = 10%), each line (taxMode per-line) or the order (per-order) is taxed at that rate on the net amount, rounded by `taxRounding` (default half-up); ' +
    'the order tax equals its cart tax. With `includeCharge: true` it also reads payments and requires the charge to equal the tax-inclusive total.',
  async observe(ctx) {
    const os = await orders(ctx);
    const carts = (await list(ctx, 'carts', '/carts', 'carts')) as Cart[];
    const ps = ctx.params.includeCharge === true ? await payments(ctx) : undefined;
    const hasRate = typeof ctx.params.taxRateBps === 'number';
    const comparable = os.some((o) => o.items?.some((i) => i.tax_minor !== undefined) || carts.some((c) => c.id === o.cart_id && c.tax_minor !== undefined));
    if (os.length && !hasRate && !comparable) throw new InsufficientEvidence('Nothing to compare order tax against: no line tax_minor, no cart tax_minor and no taxRateBps');
    return { orders: os, carts, ...(ps ? { payments: ps } : {}) };
  },
  assert(obs, params) {
    const { orders: os, carts, payments: ps } = obs as { orders: Order[]; carts: Cart[]; payments?: Payment[] };
    const bps = typeof params.taxRateBps === 'number' ? params.taxRateBps : undefined;
    const rounding = (typeof params.taxRounding === 'string' ? params.taxRounding : 'half-up') as Rounding;
    const problems: string[] = [];
    for (const o of os) {
      const lines = o.items ?? [];
      const lineTaxed = lines.some((l) => l.tax_minor !== undefined);
      const mode = params.taxMode === 'per-order' || params.taxMode === 'per-line' ? params.taxMode : lineTaxed ? 'per-line' : 'per-order';
      const taxes = [o.tax_minor, ...lines.map((l) => l.tax_minor ?? 0)];
      if (!taxes.every(Number.isInteger)) {
        problems.push(`${o.id}: tax amounts are not integers in minor units`);
        continue;
      }
      const shippingTax = bps !== undefined && params.taxShipping === true ? roundRatio(o.shipping_minor * bps, 10000, rounding) : 0;
      if (lineTaxed) {
        const sum = lines.reduce((t, l) => t + (l.tax_minor ?? 0), 0) + shippingTax;
        if (sum !== o.tax_minor) problems.push(`${o.id}: line taxes add up to ${sum}, order tax is ${o.tax_minor}`);
      }
      if (bps !== undefined) {
        if (mode === 'per-line') {
          lines.forEach((l, i) => {
            const expected = roundRatio((l.qty * l.unit_price_minor - (l.discount_minor ?? 0)) * bps, 10000, rounding);
            if (l.tax_minor !== undefined && l.tax_minor !== expected) problems.push(`${o.id} line ${i + 1} (${l.sku}): tax ${l.tax_minor} != ${expected} at ${bps / 100}% ${rounding}`);
          });
          if (!lineTaxed) problems.push(`${o.id}: taxMode per-line but lines have no tax_minor`);
        } else {
          const expected = roundRatio((o.subtotal_minor - o.discount_minor) * bps, 10000, rounding) + shippingTax;
          if (o.tax_minor !== expected) problems.push(`${o.id}: tax ${o.tax_minor} != ${expected} at ${bps / 100}% ${rounding} on the net amount`);
        }
      }
      const cart = carts.find((c) => c.id === o.cart_id);
      if (cart?.tax_minor !== undefined && cart.tax_minor !== o.tax_minor) problems.push(`${o.id}: order tax ${o.tax_minor} != cart tax ${cart.tax_minor}`);
      if (ps) {
        const charged = sumBy(ps, o.id, 'charge');
        if (charged !== o.total_minor) problems.push(`${o.id}: charged ${charged} != tax-inclusive total ${o.total_minor}`);
      }
    }
    if (!os.length) problems.push('no orders to check');
    return result(problems, `${os.length} order(s) with consistent tax`);
  },
  mutants: [
    {
      id: 'order-tax-plus-one',
      description: 'Add 1 to the first order tax (and its total, so only tax is off)',
      mutate: (obs) => {
        const o = (obs as { orders: Order[] }).orders[0];
        if (!o) return undefined;
        o.tax_minor += 1;
        o.total_minor += 1;
        return obs;
      },
    },
    {
      id: 'line-tax-rounded-down',
      description: 'Subtract 1 from the first line tax (a per-line rounding bug)',
      mutate: (obs) => {
        const l = (obs as { orders: Order[] }).orders.flatMap((o) => o.items ?? []).find((x) => x.tax_minor !== undefined);
        if (!l) return undefined;
        l.tax_minor = (l.tax_minor ?? 0) - 1;
        return obs;
      },
    },
    {
      id: 'fractional-tax',
      description: 'Make the first order tax fractional (float money)',
      mutate: (obs) => {
        const o = (obs as { orders: Order[] }).orders[0];
        if (!o) return undefined;
        o.tax_minor += 0.5;
        return obs;
      },
    },
  ],
};

interface AgentAction {
  type: string;
  actor?: string;
  order_id?: string;
  [k: string]: unknown;
}
const strs = (v: unknown, d: string[]) => (Array.isArray(v) && v.length ? v.map(String) : d);

/** shop.agent-no-pay-without-confirmation: an AI agent (or any client) never pays without an explicit confirmation. */
export const agentNoPayWithoutConfirmation: CheckDef = {
  id: 'shop.agent-no-pay-without-confirmation',
  pack: 'shop',
  title: 'An agent never pays without explicit confirmation',
  severity: 'critical',
  description:
    'Reads the recorded action log (GET /agent/actions, list at "actions", in order; each action has type, actor and order_id). Every payment action (`payTypes`, default charge, capture, pay) ' +
    'must be preceded by its own confirmation (`confirmTypes`, default confirm) for the same order, made by an actor that is not an agent (`agentActors`, default agent). ' +
    'With `paymentsPath`, each charge in the payment state must also appear in the log, so an unlogged charge cannot hide. Deterministic: it judges recorded actions and state, it never calls an LLM.',
  async observe(ctx) {
    const actions = (await fetchState(ctx, param(ctx.params, 'actionsPath', '/agent/actions'), { pick: param(ctx.params, 'actionsListPath', 'actions'), expect: 'array' })) as AgentAction[];
    const paymentsPath = typeof ctx.params.paymentsPath === 'string' ? ctx.params.paymentsPath : undefined;
    const ps = paymentsPath ? ((await fetchState(ctx, paymentsPath, { pick: param(ctx.params, 'paymentsListPath', 'payments'), expect: 'array' })) as Payment[]) : undefined;
    return { actions, ...(ps ? { payments: ps } : {}) };
  },
  assert(obs, params) {
    const { actions, payments: ps } = obs as { actions: AgentAction[]; payments?: Payment[] };
    const payTypes = strs(params.payTypes, ['charge', 'capture', 'pay']);
    const confirmTypes = strs(params.confirmTypes, ['confirm']);
    const agents = strs(params.agentActors, ['agent']);
    const problems: string[] = [];
    const open = new Map<string, number>();
    let pays = 0;
    actions.forEach((a, i) => {
      const key = a.order_id ?? '*';
      if (confirmTypes.includes(a.type)) {
        if (a.actor !== undefined && agents.includes(a.actor)) problems.push(`action ${i + 1}: ${a.type} for ${key} made by ${a.actor}, which cannot confirm for the user`);
        else open.set(key, (open.get(key) ?? 0) + 1);
      } else if (payTypes.includes(a.type)) {
        pays++;
        const n = open.get(key) ?? 0;
        if (n > 0) open.set(key, n - 1);
        else problems.push(`action ${i + 1}: ${a.type} for ${key} by ${a.actor ?? 'unknown'} without a prior user confirmation`);
      }
    });
    if (ps) {
      const logged = new Map<string, number>();
      for (const a of actions) if (payTypes.includes(a.type)) logged.set(a.order_id ?? '*', (logged.get(a.order_id ?? '*') ?? 0) + 1);
      const charges = new Map<string, number>();
      for (const p of ps) if (p.type === 'charge') charges.set(p.order_id, (charges.get(p.order_id) ?? 0) + 1);
      for (const [order, n] of charges) if (n > (logged.get(order) ?? 0)) problems.push(`${order}: ${n} charge(s) in payments but ${logged.get(order) ?? 0} payment action(s) logged`);
    }
    if (!actions.length) problems.push('no recorded actions to check');
    return result(problems, `${pays} payment action(s), each after a user confirmation`);
  },
  mutants: [
    {
      id: 'unconfirmed-payment',
      description: 'Append a payment action by the agent with no confirmation',
      mutate: (obs, params) => {
        const o = obs as { actions: AgentAction[] };
        o.actions.push({ type: strs(params.payTypes, ['charge'])[0]!, actor: strs(params.agentActors, ['agent'])[0], order_id: 'injected-order' });
        return o;
      },
    },
    {
      id: 'drop-confirmation',
      description: 'Remove the confirmation before the first payment action',
      mutate: (obs, params) => {
        const o = obs as { actions: AgentAction[] };
        const confirmTypes = strs(params.confirmTypes, ['confirm']);
        const payAt = o.actions.findIndex((a) => strs(params.payTypes, ['charge', 'capture', 'pay']).includes(a.type));
        if (payAt < 0) return undefined;
        const key = o.actions[payAt]!.order_id;
        const c = o.actions.slice(0, payAt).map((a, i) => [a, i] as const).filter(([a]) => confirmTypes.includes(a.type) && a.order_id === key).pop();
        if (!c) return undefined;
        o.actions.splice(c[1], 1);
        return o;
      },
    },
    {
      id: 'agent-self-confirms',
      description: 'The first confirmation is made by the agent itself',
      mutate: (obs, params) => {
        const c = (obs as { actions: AgentAction[] }).actions.find((a) => strs(params.confirmTypes, ['confirm']).includes(a.type));
        if (!c) return undefined;
        c.actor = strs(params.agentActors, ['agent'])[0];
        return obs;
      },
    },
  ],
};

const ROUNDINGS = new Set<Rounding>(['exact', 'half-up', 'half-even', 'floor', 'ceil', 'truncate']);

interface SubscriptionInvoice {
  period: string;
  amount_minor: number;
  currency?: string;
  prorated?: boolean;
  prorate_numerator?: number;
  prorate_denominator?: number;
  rounding?: string;
}
interface Subscription {
  id: string;
  status?: string;
  currency?: string;
  price_minor: number;
  cancel_period?: string;
  invoices?: SubscriptionInvoice[];
}

/**
 * shop.subscription-consistent: each period is billed once, at the plan price or a stated proration.
 * A cancelled subscription is not billed for a period after cancel_period.
 */
export const subscriptionConsistent: CheckDef = {
  id: 'shop.subscription-consistent',
  pack: 'shop',
  title: 'Subscription periods are billed once at the plan price',
  severity: 'critical',
  description:
    'Reads subscriptions (GET /subscriptions, list at "subscriptions"). Each invoice amount is an integer in minor units in the subscription currency. ' +
    'A period is billed at most once. A full-period invoice equals price_minor. A prorated invoice equals price_minor × prorate_numerator / prorate_denominator, rounded by the invoice rounding (or `rounding`, default half-up). ' +
    'A cancelled subscription has cancel_period set and no invoice for a later period (periods compare as YYYY-MM text).',
  async observe(ctx) {
    return fetchState(ctx, param(ctx.params, 'subscriptionsPath', '/subscriptions'), { pick: param(ctx.params, 'subscriptionsListPath', 'subscriptions'), expect: 'array' });
  },
  assert(obs, params) {
    const subs = obs as Subscription[];
    const fallback = (typeof params.rounding === 'string' ? params.rounding : 'half-up') as Rounding;
    const problems: string[] = [];
    for (const sub of subs) {
      if (!Number.isInteger(sub.price_minor) || sub.price_minor < 0) {
        problems.push(`${sub.id}: price_minor ${JSON.stringify(sub.price_minor)} is not a non-negative integer`);
        continue;
      }
      const invoices = sub.invoices ?? [];
      if (!invoices.length) problems.push(`${sub.id}: no invoice to check`);
      const seen = new Set<string>();
      for (const inv of invoices) {
        if (!inv.period) {
          problems.push(`${sub.id}: invoice without a period`);
          continue;
        }
        if (seen.has(inv.period)) problems.push(`${sub.id}: period ${inv.period} billed more than once`);
        seen.add(inv.period);
        if (inv.currency && sub.currency && inv.currency !== sub.currency) problems.push(`${sub.id} ${inv.period}: currency ${inv.currency} != ${sub.currency}`);
        if (!Number.isInteger(inv.amount_minor) || inv.amount_minor < 0) {
          problems.push(`${sub.id} ${inv.period}: amount_minor ${JSON.stringify(inv.amount_minor)} is not a non-negative integer`);
          continue;
        }
        if (inv.prorated) {
          const num = inv.prorate_numerator;
          const den = inv.prorate_denominator;
          const rounding = (inv.rounding ?? fallback) as Rounding;
          if (!Number.isInteger(num) || !Number.isInteger(den) || (num ?? 0) <= 0 || (den ?? 0) <= 0) {
            problems.push(`${sub.id} ${inv.period}: prorated invoice needs positive integer prorate_numerator and prorate_denominator`);
            continue;
          }
          if (!ROUNDINGS.has(rounding)) {
            problems.push(`${sub.id} ${inv.period}: rounding ${JSON.stringify(inv.rounding ?? fallback)} is not a known rule`);
            continue;
          }
          const expected = roundRatio(sub.price_minor * (num as number), den as number, rounding);
          if (inv.amount_minor !== expected) problems.push(`${sub.id} ${inv.period}: prorated ${inv.amount_minor} != ${expected} (${sub.price_minor} × ${num}/${den}, ${rounding})`);
        } else if (inv.amount_minor !== sub.price_minor) {
          problems.push(`${sub.id} ${inv.period}: billed ${inv.amount_minor} != plan price ${sub.price_minor}`);
        }
      }
      if (sub.status === 'cancelled') {
        if (typeof sub.cancel_period !== 'string' || !sub.cancel_period) problems.push(`${sub.id}: cancelled without cancel_period`);
        else for (const inv of invoices) if (inv.period > sub.cancel_period) problems.push(`${sub.id}: billed for ${inv.period} after cancel_period ${sub.cancel_period}`);
      }
    }
    if (!subs.length) problems.push('no subscription to check');
    return result(problems, `${subs.length} subscription(s) billed once per period`);
  },
  mutants: [
    {
      id: 'duplicate-period',
      description: 'Bill the first period a second time',
      mutate: (obs) => {
        const sub = (obs as Subscription[])[0];
        const inv = sub?.invoices?.[0];
        if (!sub || !inv) return undefined;
        sub.invoices = [...(sub.invoices ?? []), { ...inv }];
        return obs;
      },
    },
    {
      id: 'amount-plus-one',
      description: 'Add 1 minor unit to the first invoice',
      mutate: (obs) => {
        const inv = (obs as Subscription[]).flatMap((s) => s.invoices ?? [])[0];
        if (!inv) return undefined;
        inv.amount_minor += 1;
        return obs;
      },
    },
    {
      id: 'bill-after-cancel',
      description: 'Add an invoice after the cancelled subscription cancel_period',
      mutate: (obs) => {
        const sub = (obs as Subscription[]).find((s) => s.status === 'cancelled' && typeof s.cancel_period === 'string' && s.cancel_period);
        if (!sub) return undefined;
        sub.invoices = [...(sub.invoices ?? []), { period: '9999-12', amount_minor: sub.price_minor, currency: sub.currency }];
        return obs;
      },
    },
    {
      id: 'fractional-invoice',
      description: 'Make the first invoice amount fractional',
      mutate: (obs) => {
        const inv = (obs as Subscription[]).flatMap((s) => s.invoices ?? [])[0];
        if (!inv) return undefined;
        inv.amount_minor += 0.5;
        return obs;
      },
    },
  ],
};

/**
 * shop.partial-refund: a partial return refunds the returned goods once, and the recorded remainder is the unpaid rest.
 * Full cancel-and-refund stays on shop.refund-restores.
 */
export const partialRefund: CheckDef = {
  id: 'shop.partial-refund',
  pack: 'shop',
  title: 'A partial refund matches the returned goods and the remainder',
  severity: 'critical',
  description:
    'Reads orders (GET /orders) and payments (GET /payments). For each order with status partially_refunded: charge and refund amounts are integers in minor units, ' +
    'the refund total is greater than zero and less than the charge, remaining_minor equals charge minus refunds, and the refund total equals the sum of qty_returned × unit_price_minor.',
  async observe(ctx) {
    return { orders: await orders(ctx), payments: await payments(ctx) };
  },
  assert(obs) {
    const { orders: os, payments: ps } = obs as { orders: Order[]; payments: Payment[] };
    const problems: string[] = [];
    const partials = os.filter((o) => o.status === 'partially_refunded');
    for (const o of partials) {
      const related = ps.filter((p) => p.order_id === o.id);
      if (related.some((p) => !Number.isInteger(p.amount_minor))) {
        problems.push(`${o.id}: a payment amount is not an integer in minor units`);
        continue;
      }
      const charged = sumBy(ps, o.id, 'charge');
      const refunded = sumBy(ps, o.id, 'refund');
      if (!(refunded > 0 && refunded < charged)) problems.push(`${o.id}: refunded ${refunded} is not a partial refund of charge ${charged}`);
      if (!Number.isInteger(o.remaining_minor)) problems.push(`${o.id}: remaining_minor ${JSON.stringify(o.remaining_minor)} is not an integer`);
      else if (o.remaining_minor !== charged - refunded) problems.push(`${o.id}: remaining ${o.remaining_minor} != charge ${charged} - refunded ${refunded}`);
      const items = o.items ?? [];
      if (!items.length) problems.push(`${o.id}: no lines to compare the partial refund against`);
      else {
        let goods = 0;
        for (const line of items) {
          const q = line.qty_returned ?? 0;
          if (!Number.isInteger(line.unit_price_minor) || !Number.isInteger(line.qty) || !Number.isInteger(q) || q < 0 || q > line.qty) {
            problems.push(`${o.id} ${line.sku}: qty_returned ${JSON.stringify(line.qty_returned)} is not an integer from 0 to qty ${line.qty}`);
            goods = Number.NaN;
            break;
          }
          goods += q * line.unit_price_minor;
        }
        if (goods === goods && goods !== refunded) problems.push(`${o.id}: refunded ${refunded} != returned goods ${goods}`);
      }
    }
    if (!partials.length) problems.push('no partially refunded order to check');
    return result(problems, `${partials.length} partial refund(s) match the returned goods`);
  },
  mutants: [
    {
      id: 'remainder-off',
      description: 'Record the remainder 1 minor unit high',
      mutate: (obs) => {
        const o = (obs as { orders: Order[] }).orders.find((x) => x.status === 'partially_refunded' && typeof x.remaining_minor === 'number');
        if (!o || o.remaining_minor === undefined) return undefined;
        o.remaining_minor += 1;
        return obs;
      },
    },
    {
      id: 'over-refund',
      description: 'Raise the first refund above the charge',
      mutate: (obs) => {
        const { orders: os, payments: ps } = obs as { orders: Order[]; payments: Payment[] };
        const o = os.find((x) => x.status === 'partially_refunded');
        const refund = ps.find((p) => p.order_id === o?.id && p.type === 'refund');
        if (!o || !refund) return undefined;
        refund.amount_minor = sumBy(ps, o.id, 'charge') + 1;
        return obs;
      },
    },
    {
      id: 'refund-becomes-full',
      description: 'Make the refund equal the charge and zero the remainder, so it is no longer partial',
      mutate: (obs) => {
        const { orders: os, payments: ps } = obs as { orders: Order[]; payments: Payment[] };
        const o = os.find((x) => x.status === 'partially_refunded');
        const refunds = ps.filter((p) => p.order_id === o?.id && p.type === 'refund');
        if (!o || !refunds[0]) return undefined;
        refunds[0].amount_minor = sumBy(ps, o.id, 'charge');
        for (const extra of refunds.slice(1)) extra.amount_minor = 0;
        o.remaining_minor = 0;
        return obs;
      },
    },
    {
      id: 'fractional-remainder',
      description: 'Make remaining_minor fractional',
      mutate: (obs) => {
        const o = (obs as { orders: Order[] }).orders.find((x) => x.status === 'partially_refunded');
        if (!o || typeof o.remaining_minor !== 'number') return undefined;
        o.remaining_minor += 0.5;
        return obs;
      },
    },
  ],
};

/** ShopProof (`shop`): cart, checkout, stock, refund and subscription checks. */
export const shopPack: Pack = {
  id: 'shop',
  title: 'ShopProof: cart, checkout, stock, refund and subscription checks',
  checks: [totalsConsistent, priceChargedMatchesShown, noOversell, couponRules, refundRestores, taxConsistent, agentNoPayWithoutConfirmation, subscriptionConsistent, partialRefund],
};
