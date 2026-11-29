import { fetchState, param } from '../state.js';
import type { CheckContext, CheckDef, Pack } from '../types.js';

interface Order {
  id: string;
  cart_id?: string;
  status?: string;
  items: { sku: string; qty: number; unit_price_minor: number }[];
  subtotal_minor: number;
  discount_minor: number;
  tax_minor: number;
  shipping_minor: number;
  total_minor: number;
}
interface Cart {
  id: string;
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

/** ShopProof (`shop`): 5 checks for cart, checkout, stock and refunds. */
export const shopPack: Pack = {
  id: 'shop',
  title: 'ShopProof: cart, checkout, stock and refund checks',
  checks: [totalsConsistent, priceChargedMatchesShown, noOversell, couponRules, refundRestores],
};
