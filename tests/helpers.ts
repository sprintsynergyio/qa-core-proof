import type { CheckDef, HttpResponse, Pack, RequestSpec, Target } from '../src/types.js';
import { InsufficientEvidence } from '../src/types.js';
import { mutateAt } from '../src/faults.js';

/** In-memory bank: POST /transfer moves money; GET /accounts returns balances. */
export class FakeBank implements Target {
  accounts: Record<string, number> = { a: 100, b: 0 };
  calls: RequestSpec[] = [];
  constructor(private readonly bug: 'none' | 'overdraft' | 'flaky' = 'none') {}
  private n = 0;
  async request(req: RequestSpec): Promise<HttpResponse> {
    this.calls.push(req);
    if (req.method === 'POST' && req.path === '/reset') {
      this.accounts = { a: 100, b: 0 };
      return { status: 204, body: null };
    }
    if (req.method === 'POST' && req.path === '/transfer') {
      const { from, to, amount } = req.body as { from: string; to: string; amount: number };
      this.n++;
      const allowOverdraft = this.bug === 'overdraft' || (this.bug === 'flaky' && this.n === 2);
      if (!allowOverdraft && (this.accounts[from] ?? 0) < amount) return { status: 422, body: { error: 'insufficient' } };
      this.accounts[from] = (this.accounts[from] ?? 0) - amount;
      this.accounts[to] = (this.accounts[to] ?? 0) + amount;
      return { status: 201, body: { id: `t${this.n}` } };
    }
    if (req.method === 'GET' && req.path === '/accounts') return { status: 200, body: { accounts: { ...this.accounts } } };
    return { status: 404, body: null };
  }
}

export const nonNegative: CheckDef = {
  id: 'test.non-negative',
  pack: 'test',
  title: 'No account goes negative',
  severity: 'critical',
  description: 'All balances >= 0 after the scenario.',
  async observe(ctx) {
    const r = await ctx.target.request({ method: 'GET', path: '/accounts' });
    if (r.status !== 200) throw new InsufficientEvidence(`GET /accounts returned ${r.status}`);
    return r.body;
  },
  assert(obs) {
    const accts = (obs as { accounts: Record<string, number> }).accounts;
    const bad = Object.entries(accts).filter(([, v]) => v < 0);
    return bad.length ? { ok: false, message: `Negative balance: ${bad.map(([k, v]) => `${k}=${v}`).join(', ')}` } : { ok: true, message: 'All balances >= 0' };
  },
  mutants: [mutateAt('negate-a', 'Make account a negative', 'accounts.a', () => -1)],
};

export const weakCheck: CheckDef = {
  ...nonNegative,
  id: 'test.weak',
  title: 'Weak check (always passes)',
  assert: () => ({ ok: true, message: 'always ok' }),
};

export const noEvidence: CheckDef = {
  ...nonNegative,
  id: 'test.no-evidence',
  title: 'Needs a missing endpoint',
  async observe(ctx) {
    const r = await ctx.target.request({ method: 'GET', path: '/ledger' });
    if (r.status !== 200) throw new InsufficientEvidence('No ledger endpoint');
    return r.body;
  },
};

export const testPack: Pack = { id: 'test', title: 'Test pack', checks: [nonNegative, weakCheck, noEvidence] };

export const BASE_YAML = `
version: 1
project: fake-bank
target:
  baseUrl: http://localhost:9
  reset: { method: POST, path: /reset }
packs: [test]
runs: 3
scenarios:
  - id: overdraw
    steps:
      - name: transfer too much
        request: { method: POST, path: /transfer, body: { from: a, to: b, amount: 150 } }
        expectStatus: [201, 422]
    checks:
      - test.non-negative
`;
