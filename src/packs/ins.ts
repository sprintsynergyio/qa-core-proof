import { fetchState, param } from '../state.js';
import type { CheckContext, CheckDef, Pack } from '../types.js';

/**
 * InsProof (`ins`). Premium, claim and payout figures in integer minor units.
 * These are engineering checks of the amounts your app records. They are not an insurance regulatory assessment.
 */

const result = (problems: string[], okMessage: string) =>
  problems.length
    ? { ok: false, message: problems.slice(0, 5).join('; ') + (problems.length > 5 ? ` (+${problems.length - 5} more)` : ''), details: problems }
    : { ok: true, message: okMessage };

const nonNegInt = (v: unknown) => Number.isInteger(v) && (v as number) >= 0;

interface Coverage {
  code?: string;
  premium_minor: number;
}
interface Installment {
  seq?: number;
  amount_minor: number;
}
interface Policy {
  id: string;
  currency?: string;
  coverages?: Coverage[];
  discount_minor?: number;
  fee_minor?: number;
  tax_minor?: number;
  premium_minor: number;
  installments?: Installment[];
}
interface Claim {
  id: string;
  policy_id?: string;
  currency?: string;
  status?: string;
  incurred_minor: number;
  deductible_minor: number;
  limit_minor: number;
  approved_minor: number;
}
interface Payout {
  id?: string;
  claim_id: string;
  amount_minor: number;
  currency?: string;
}

const policies = (ctx: CheckContext) =>
  fetchState(ctx, param(ctx.params, 'policiesPath', '/policies'), { pick: param(ctx.params, 'policiesListPath', 'policies'), expect: 'array' }) as Promise<Policy[]>;
const claims = (ctx: CheckContext) =>
  fetchState(ctx, param(ctx.params, 'claimsPath', '/claims'), { pick: param(ctx.params, 'claimsListPath', 'claims'), expect: 'array' }) as Promise<Claim[]>;
const payouts = (ctx: CheckContext) =>
  fetchState(ctx, param(ctx.params, 'payoutsPath', '/payouts'), { pick: param(ctx.params, 'payoutsListPath', 'payouts'), expect: 'array' }) as Promise<Payout[]>;

/** ins.premium-consistent: written premium equals coverages - discount + fee + tax, and installments add up to it. */
export const premiumConsistent: CheckDef = {
  id: 'ins.premium-consistent',
  pack: 'ins',
  title: 'Written premium equals its parts, and installments add up',
  severity: 'critical',
  description:
    'Reads policies (GET /policies, list at "policies"). For each policy, every amount is a non-negative integer in minor units, ' +
    'premium_minor equals the sum of coverage premiums minus discount_minor plus fee_minor plus tax_minor, and the installments sum to that premium.',
  async observe(ctx) {
    return policies(ctx);
  },
  assert(obs) {
    const list = obs as Policy[];
    const problems: string[] = [];
    for (const p of list) {
      const coverages = p.coverages ?? [];
      const discount = p.discount_minor ?? 0;
      const fee = p.fee_minor ?? 0;
      const tax = p.tax_minor ?? 0;
      const parts = [p.premium_minor, discount, fee, tax, ...coverages.map((c) => c.premium_minor), ...(p.installments ?? []).map((i) => i.amount_minor)];
      if (!parts.every(nonNegInt)) {
        problems.push(`${p.id}: an amount is not a non-negative integer in minor units`);
        continue;
      }
      if (!coverages.length) problems.push(`${p.id}: no coverage premium to add up`);
      const cover = coverages.reduce((s, c) => s + c.premium_minor, 0);
      const expected = cover - discount + fee + tax;
      if (p.premium_minor !== expected) problems.push(`${p.id}: premium ${p.premium_minor} != coverages ${cover} - discount ${discount} + fee ${fee} + tax ${tax}`);
      const installments = p.installments ?? [];
      if (!installments.length) problems.push(`${p.id}: no installment to check`);
      else {
        const sum = installments.reduce((s, i) => s + i.amount_minor, 0);
        if (sum !== p.premium_minor) problems.push(`${p.id}: installments ${sum} != premium ${p.premium_minor}`);
      }
    }
    if (!list.length) problems.push('no policy to check');
    return result(problems, `${list.length} policy premium(s) consistent`);
  },
  mutants: [
    {
      id: 'premium-plus-one',
      description: 'Add 1 minor unit to the first written premium',
      mutate: (obs) => {
        const p = (obs as Policy[])[0];
        if (!p || !Number.isInteger(p.premium_minor)) return undefined;
        p.premium_minor += 1;
        return obs;
      },
    },
    {
      id: 'ignore-discount',
      description: 'Drop the discount from the first policy that has one',
      mutate: (obs) => {
        const p = (obs as Policy[]).find((x) => (x.discount_minor ?? 0) > 0);
        if (!p) return undefined;
        p.discount_minor = 0;
        return obs;
      },
    },
    {
      id: 'short-installment',
      description: 'Reduce the last installment by 1',
      mutate: (obs) => {
        const inst = (obs as Policy[]).flatMap((p) => p.installments ?? []);
        const last = inst[inst.length - 1];
        if (!last || !Number.isInteger(last.amount_minor) || last.amount_minor < 1) return undefined;
        last.amount_minor -= 1;
        return obs;
      },
    },
    {
      id: 'fractional-premium',
      description: 'Make the first written premium fractional',
      mutate: (obs) => {
        const p = (obs as Policy[])[0];
        if (!p) return undefined;
        p.premium_minor += 0.5;
        return obs;
      },
    },
  ],
};

const payable = (c: Claim, deductibleTimes = 1) => Math.min(c.limit_minor, Math.max(0, c.incurred_minor - deductibleTimes * c.deductible_minor));

/** ins.claim-consistent: an approved amount is incurred minus deductible, once, and never above the limit. Denied and open claims approve nothing. */
export const claimConsistent: CheckDef = {
  id: 'ins.claim-consistent',
  pack: 'ins',
  title: 'Approved claim amount is incurred minus deductible, within the limit',
  severity: 'critical',
  description:
    'Reads claims (GET /claims, list at "claims"). Amounts are non-negative integers. ' +
    'An approved claim\'s approved_minor equals min(limit_minor, max(0, incurred_minor - deductible_minor)). A denied or open claim approves 0.',
  async observe(ctx) {
    return claims(ctx);
  },
  assert(obs) {
    const list = obs as Claim[];
    const problems: string[] = [];
    for (const c of list) {
      const nums = [c.incurred_minor, c.deductible_minor, c.limit_minor, c.approved_minor];
      if (!nums.every(nonNegInt)) {
        problems.push(`${c.id}: an amount is not a non-negative integer in minor units`);
        continue;
      }
      if (c.status === 'denied' || c.status === 'open') {
        if (c.approved_minor !== 0) problems.push(`${c.id}: status ${c.status} but approved ${c.approved_minor}`);
        continue;
      }
      if (c.status !== 'approved') {
        problems.push(`${c.id}: status ${JSON.stringify(c.status)} is not approved, denied or open`);
        continue;
      }
      const expected = payable(c);
      if (c.approved_minor !== expected) problems.push(`${c.id}: approved ${c.approved_minor} != ${expected} (min(limit ${c.limit_minor}, incurred ${c.incurred_minor} - deductible ${c.deductible_minor}))`);
    }
    if (!list.length) problems.push('no claim to check');
    return result(problems, `${list.length} claim(s) consistent`);
  },
  mutants: [
    {
      id: 'approved-plus-one',
      description: 'Add 1 minor unit to the first approved amount',
      mutate: (obs) => {
        const c = (obs as Claim[]).find((x) => x.status === 'approved');
        if (!c) return undefined;
        c.approved_minor += 1;
        return obs;
      },
    },
    {
      id: 'deductible-twice',
      description: 'Subtract the deductible twice on the first approved claim',
      mutate: (obs) => {
        const c = (obs as Claim[]).find((x) => x.status === 'approved' && x.deductible_minor > 0 && Number.isInteger(x.incurred_minor) && Number.isInteger(x.limit_minor));
        if (!c) return undefined;
        const next = payable(c, 2);
        if (next === c.approved_minor) return undefined;
        c.approved_minor = next;
        return obs;
      },
    },
    {
      id: 'denied-with-payout',
      description: 'Give a denied or open claim an approved amount of 1',
      mutate: (obs) => {
        const c = (obs as Claim[]).find((x) => x.status === 'denied' || x.status === 'open');
        if (!c) return undefined;
        c.approved_minor = 1;
        return obs;
      },
    },
    {
      id: 'over-limit',
      description: 'Set the first approved amount to the limit plus 1',
      mutate: (obs) => {
        const c = (obs as Claim[]).find((x) => x.status === 'approved' && Number.isInteger(x.limit_minor));
        if (!c) return undefined;
        c.approved_minor = c.limit_minor + 1;
        return obs;
      },
    },
  ],
};

/** ins.payout-matches-claim: payouts for a claim sum to the approved amount, and a denied or open claim is not paid. */
export const payoutMatchesClaim: CheckDef = {
  id: 'ins.payout-matches-claim',
  pack: 'ins',
  title: 'Payouts sum to the approved claim amount',
  severity: 'critical',
  description:
    'Reads claims (GET /claims) and payouts (GET /payouts). Each payout amount is a non-negative integer, its currency matches the claim when both are set, ' +
    'and the payouts for a claim sum to that claim\'s approved_minor. A payout for an unknown claim fails.',
  async observe(ctx) {
    return { claims: await claims(ctx), payouts: await payouts(ctx) };
  },
  assert(obs) {
    const { claims: cs, payouts: ps } = obs as { claims: Claim[]; payouts: Payout[] };
    const problems: string[] = [];
    const byId = new Map(cs.map((c) => [c.id, c]));
    const sums = new Map<string, number>();
    for (const p of ps) {
      const claim = byId.get(p.claim_id);
      const label = p.id ?? p.claim_id;
      if (!claim) {
        problems.push(`${label}: no claim ${p.claim_id}`);
        continue;
      }
      if (!nonNegInt(p.amount_minor)) {
        problems.push(`${label}: amount_minor ${JSON.stringify(p.amount_minor)} is not a non-negative integer`);
        continue;
      }
      if (p.currency && claim.currency && p.currency !== claim.currency) problems.push(`${label}: payout in ${p.currency}, claim in ${claim.currency}`);
      sums.set(p.claim_id, (sums.get(p.claim_id) ?? 0) + p.amount_minor);
    }
    for (const c of cs) {
      if (!nonNegInt(c.approved_minor)) {
        problems.push(`${c.id}: approved_minor is not a non-negative integer`);
        continue;
      }
      const paid = sums.get(c.id) ?? 0;
      if (paid !== c.approved_minor) problems.push(`${c.id}: paid ${paid} != approved ${c.approved_minor}`);
    }
    if (!cs.length) problems.push('no claim to check');
    return result(problems, `${cs.length} claim(s) paid as approved`);
  },
  mutants: [
    {
      id: 'double-payout',
      description: 'Record the first payout a second time',
      mutate: (obs) => {
        const o = obs as { payouts: Payout[] };
        const p = o.payouts[0];
        if (!p) return undefined;
        o.payouts.push({ ...p, id: `${p.id ?? p.claim_id}-dup` });
        return obs;
      },
    },
    {
      id: 'short-payout',
      description: 'Pay 1 minor unit less on the first payout',
      mutate: (obs) => {
        const p = (obs as { payouts: Payout[] }).payouts.find((x) => x.amount_minor > 0);
        if (!p) return undefined;
        p.amount_minor -= 1;
        return obs;
      },
    },
    {
      id: 'pay-denied',
      description: 'Pay 1 minor unit on a denied or open claim',
      mutate: (obs) => {
        const o = obs as { claims: Claim[]; payouts: Payout[] };
        const c = o.claims.find((x) => x.status === 'denied' || x.status === 'open');
        if (!c) return undefined;
        o.payouts.push({ id: 'injected', claim_id: c.id, amount_minor: 1, currency: c.currency });
        return obs;
      },
    },
    {
      id: 'fractional-payout',
      description: 'Make the first payout fractional',
      mutate: (obs) => {
        const p = (obs as { payouts: Payout[] }).payouts[0];
        if (!p) return undefined;
        p.amount_minor += 0.5;
        return obs;
      },
    },
  ],
};

/** InsProof (`ins`): premium, claim and payout checks. Not an insurance regulatory assessment. */
export const insPack: Pack = {
  id: 'ins',
  title: 'InsProof: premium, claim and payout checks',
  checks: [premiumConsistent, claimConsistent, payoutMatchesClaim],
};
