import { describe, expect, it } from 'vitest';
import { parseConfig } from '../src/config.js';
import { finPack, noCrossAccountAccess } from '../src/packs/fin.js';
import { runProof } from '../src/runner.js';
import { injectFaults } from '../src/faults.js';
import type { HttpResponse, RequestSpec, Target } from '../src/types.js';

/** Two users; x-user header picks the caller. BUG idor: no owner check. */
class TwoUserBank implements Target {
  owners: Record<string, string> = { acc_a: 'alice', acc_b: 'bob' };
  balances: Record<string, number> = { acc_a: 1000, acc_b: 500 };
  seen: (string | undefined)[] = [];
  constructor(private readonly bug = false) {}
  async request(req: RequestSpec): Promise<HttpResponse> {
    const user = req.headers?.['x-user'];
    this.seen.push(user);
    if (req.path === '/reset') return (this.balances = { acc_a: 1000, acc_b: 500 }), { status: 204, body: null };
    if (req.method === 'GET' && req.path === '/balances') return { status: 200, body: { accounts: { ...this.balances } } };
    const m = /^\/accounts\/(\w+)$/.exec(req.path);
    if (req.method === 'GET' && m) {
      if (!this.bug && this.owners[m[1]!] !== user) return { status: 404, body: { error: 'not found' } };
      return { status: 200, body: { id: m[1], owner: this.owners[m[1]!], balance_minor: this.balances[m[1]!] } };
    }
    if (req.method === 'POST' && req.path === '/transfers') {
      const { from, to, amount_minor } = req.body as { from: string; to: string; amount_minor: number };
      if (!this.bug && this.owners[from] !== user) return { status: 403, body: { error: 'forbidden' } };
      this.balances[from]! -= amount_minor;
      this.balances[to]! += amount_minor;
      return { status: 201, body: { ok: true } };
    }
    return { status: 404, body: null };
  }
}

const YAML = `
version: 1
project: idor
target: { baseUrl: http://localhost:9, reset: { method: POST, path: /reset } }
identities:
  alice: { headers: { x-user: alice } }
  bob: { headers: { x-user: bob } }
runs: 2
scenarios:
  - id: idor
    steps:
      - { name: alice reads own account, as: alice, request: { method: GET, path: /accounts/acc_a }, save: { acct: body.id } }
    checks:
      - id: fin.no-cross-account-access
        with:
          as: bob
          probes:
            - { method: GET, path: "/accounts/{{acct}}" }
            - { method: POST, path: /transfers, body: { from: "{{acct}}", to: acc_b, amount_minor: 100 } }
          mustNotContain: ["\\"owner\\":\\"alice\\""]
          statePath: /balances
          statePick: accounts
`;
const run = (bank: TwoUserBank) => runProof({ config: parseConfig(YAML), target: bank, packs: [finPack] });

describe('fin.no-cross-account-access', () => {
  it('PASS when the other user is denied, with all faults detected', async () => {
    const bank = new TwoUserBank();
    const c = (await run(bank)).scenarios[0]!.checks[0]!;
    expect(c.verdict).toBe('PASS');
    expect(c.faults.map((f) => [f.mutantId, f.applicable && f.killed])).toEqual([
      ['access-granted', true],
      ['owner-data-returned', true],
      ['state-changed', true],
    ]);
    expect(bank.seen).toContain('alice');
    expect(bank.seen).toContain('bob');
  });
  it('FAIL on an IDOR bug: read, write and state change are all reported', async () => {
    const c = (await run(new TwoUserBank(true))).scenarios[0]!.checks[0]!;
    expect(c.verdict).toBe('FAIL');
    expect(c.reason).toContain('bob: GET /accounts/acc_a -> HTTP 200');
    const details = c.runs[0]!.details as string[];
    expect(details.some((d) => d.includes('POST /transfers -> HTTP 201'))).toBe(true);
    expect(details.some((d) => d.includes('protected state changed'))).toBe(true);
    expect(details.some((d) => d.includes('response contains'))).toBe(true);
  });
  it('REFUSED without probes; unknown identity is a config error', async () => {
    const obs = { as: 'bob', probes: [{ method: 'GET', path: '/x', status: 404, body: null }] };
    expect(injectFaults(noCrossAccountAccess, obs, {}).filter((f) => f.applicable).every((f) => f.killed)).toBe(true);
    expect(() => parseConfig(YAML.replace('as: alice,', 'as: carol,'))).toThrow(/unknown identity "carol"/);
  });
});
