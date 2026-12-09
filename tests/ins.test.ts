import { describe, expect, it } from 'vitest';
import { parseConfig } from '../src/config.js';
import { injectFaults } from '../src/faults.js';
import { claimConsistent, insPack, payoutMatchesClaim, premiumConsistent } from '../src/packs/ins.js';
import { runProof } from '../src/runner.js';
import type { CheckDef, HttpResponse, RequestSpec, Target } from '../src/types.js';

const allKilled = (c: CheckDef, obs: unknown, params: Record<string, unknown> = {}) => {
  const f = injectFaults(c, obs, params);
  expect(f.length).toBeGreaterThan(0);
  expect(f.every((x) => x.applicable && x.killed)).toBe(true);
};

const policy = {
  id: 'pol_1',
  currency: 'USD',
  coverages: [
    { code: 'hull', premium_minor: 12000 },
    { code: 'liability', premium_minor: 8000 },
  ],
  discount_minor: 2000,
  fee_minor: 500,
  tax_minor: 1800,
  premium_minor: 20300,
  installments: [
    { seq: 1, amount_minor: 6766 },
    { seq: 2, amount_minor: 6766 },
    { seq: 3, amount_minor: 6768 },
  ],
};
const approved = { id: 'clm_1', policy_id: 'pol_1', currency: 'USD', status: 'approved', incurred_minor: 20000, deductible_minor: 2500, limit_minor: 50000, approved_minor: 17500 };
const denied = { id: 'clm_2', policy_id: 'pol_1', currency: 'USD', status: 'denied', incurred_minor: 1000, deductible_minor: 2500, limit_minor: 50000, approved_minor: 0 };
const payout = { id: 'po_1', claim_id: 'clm_1', amount_minor: 17500, currency: 'USD' };

describe('InsProof', () => {
  it('premium-consistent', () => {
    expect(premiumConsistent.assert([policy], {}).ok).toBe(true);
    expect(premiumConsistent.assert([{ ...policy, premium_minor: 22300, installments: [{ seq: 1, amount_minor: 22300 }] }], {}).message).toContain('premium 22300 != coverages 20000 - discount 2000 + fee 500 + tax 1800');
    allKilled(premiumConsistent, [policy]);
  });
  it('claim-consistent', () => {
    expect(claimConsistent.assert([approved, denied], {}).ok).toBe(true);
    expect(claimConsistent.assert([{ ...approved, approved_minor: 15000 }, denied], {}).message).toContain('approved 15000 != 17500');
    expect(claimConsistent.assert([approved, { ...denied, approved_minor: 1 }], {}).message).toContain('status denied but approved 1');
    allKilled(claimConsistent, [approved, denied]);
  });
  it('payout-matches-claim', () => {
    const obs = { claims: [approved, denied], payouts: [payout] };
    expect(payoutMatchesClaim.assert(obs, {}).ok).toBe(true);
    expect(payoutMatchesClaim.assert({ ...obs, payouts: [payout, { ...payout, id: 'po_2' }] }, {}).message).toContain('paid 35000 != approved 17500');
    allKilled(payoutMatchesClaim, obs);
  });
});

type InsBug = 'none' | 'premium-before-discount' | 'deductible-twice' | 'double-payout';
class Book implements Target {
  constructor(private readonly bug: InsBug) {}
  async request(req: RequestSpec): Promise<HttpResponse> {
    if (req.method === 'POST') return { status: 204, body: null };
    if (req.path === '/policies') {
      const premium = this.bug === 'premium-before-discount' ? 22300 : 20300;
      const installments = this.bug === 'premium-before-discount' ? [{ seq: 1, amount_minor: 7433 }, { seq: 2, amount_minor: 7433 }, { seq: 3, amount_minor: 7434 }] : policy.installments;
      return { status: 200, body: { policies: [{ ...policy, premium_minor: premium, installments }] } };
    }
    if (req.path === '/claims') {
      const approvedMinor = this.bug === 'deductible-twice' ? 15000 : 17500;
      return { status: 200, body: { claims: [{ ...approved, approved_minor: approvedMinor }, denied] } };
    }
    if (req.path === '/payouts') {
      const amount = this.bug === 'deductible-twice' ? 15000 : 17500;
      const rows = [{ ...payout, amount_minor: amount }];
      if (this.bug === 'double-payout') rows.push({ ...payout, id: 'po_2', amount_minor: amount });
      return { status: 200, body: { payouts: rows } };
    }
    return { status: 404, body: null };
  }
}
const YAML = `
version: 1
project: ins-bugs
target: { baseUrl: http://localhost:9, reset: { method: POST, path: /reset } }
packs: [ins]
runs: 1
scenarios:
  - id: book
    steps: []
    checks: [ins.premium-consistent, ins.claim-consistent, ins.payout-matches-claim]
`;

describe('InsProof planted bugs', () => {
  const verdicts = async (bug: InsBug) =>
    Object.fromEntries((await runProof({ config: parseConfig(YAML), target: new Book(bug), packs: [insPack] })).scenarios.flatMap((s) => s.checks.map((c) => [c.checkId, c.verdict])));

  it('PASS on a consistent book, and each planted bug fails only its check', async () => {
    expect(await verdicts('none')).toEqual({ 'ins.premium-consistent': 'PASS', 'ins.claim-consistent': 'PASS', 'ins.payout-matches-claim': 'PASS' });
    expect(await verdicts('premium-before-discount')).toMatchObject({ 'ins.premium-consistent': 'FAIL', 'ins.claim-consistent': 'PASS', 'ins.payout-matches-claim': 'PASS' });
    expect(await verdicts('deductible-twice')).toMatchObject({ 'ins.claim-consistent': 'FAIL', 'ins.premium-consistent': 'PASS', 'ins.payout-matches-claim': 'PASS' });
    expect(await verdicts('double-payout')).toMatchObject({ 'ins.payout-matches-claim': 'FAIL', 'ins.premium-consistent': 'PASS', 'ins.claim-consistent': 'PASS' });
  });
});
