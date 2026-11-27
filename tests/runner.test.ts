import { describe, expect, it } from 'vitest';
import { parseConfig } from '../src/config.js';
import { runProof } from '../src/runner.js';
import { BASE_YAML, FakeBank, testPack } from './helpers.js';

const run = (bank: FakeBank, yaml = BASE_YAML) => runProof({ config: parseConfig(yaml), target: bank, packs: [testPack] });

describe('runner', () => {
  it('PASS on a correct app: N runs, reset each run, fault detected', async () => {
    const bank = new FakeBank('none');
    const res = await run(bank);
    const c = res.scenarios[0]!.checks[0]!;
    expect(c.verdict).toBe('PASS');
    expect(c.runs).toHaveLength(3);
    expect(c.faults[0]!.killed).toBe(true);
    expect(bank.calls.filter((x) => x.path === '/reset')).toHaveLength(3);
    expect(res.summary.verdict).toBe('PASS');
  });

  it('FAIL on the planted overdraft bug, in all runs', async () => {
    const res = await run(new FakeBank('overdraft'));
    const c = res.scenarios[0]!.checks[0]!;
    expect(c.verdict).toBe('FAIL');
    expect(c.consistent).toBe(true);
    expect(c.reason).toContain('a=-50');
  });

  it('FAIL and inconsistent when the bug shows in only one run', async () => {
    const c = (await run(new FakeBank('flaky'))).scenarios[0]!.checks[0]!;
    expect(c.verdict).toBe('FAIL');
    expect(c.consistent).toBe(false);
    expect(c.runs.map((x) => x.status)).toEqual(['pass', 'fail', 'pass']);
  });

  it('REFUSED for a weak check, missing evidence, unknown check, or a broken step', async () => {
    const yaml = BASE_YAML.replace('      - test.non-negative', '      - test.weak\n      - test.no-evidence\n      - test.unknown');
    const checks = (await run(new FakeBank(), yaml)).scenarios[0]!.checks;
    expect(checks.map((c) => c.verdict)).toEqual(['REFUSED', 'REFUSED', 'REFUSED']);
    expect(checks[0]!.reason).toContain('not detected');
    expect(checks[1]!.reason).toContain('No ledger endpoint');
    expect(checks[2]!.reason).toContain('not registered');

    const broken = BASE_YAML.replace('expectStatus: [201, 422]', 'expectStatus: [201]');
    const c = (await run(new FakeBank(), broken)).scenarios[0]!.checks[0]!;
    expect(c.verdict).toBe('REFUSED');
    expect(c.reason).toContain('HTTP 422');
  });

  it('captures variables and substitutes them in later steps', async () => {
    const yaml = BASE_YAML.replace(
      "        expectStatus: [201, 422]",
      "        expectStatus: [201, 422]\n      - name: small transfer\n        request: { method: POST, path: /transfer, body: { from: a, to: b, amount: 10 } }\n        save: { tid: body.id }\n      - name: lookup\n        request: { method: GET, path: '/accounts?ref={{tid}}' }\n        expectStatus: [404]",
    );
    const bank = new FakeBank();
    await run(bank, yaml);
    expect(bank.calls.some((c) => c.path.startsWith('/accounts?ref=t'))).toBe(true);
  });

  it('--pack filter skips other packs', async () => {
    const res = await runProof({ config: parseConfig(BASE_YAML), target: new FakeBank(), packs: [testPack], onlyPacks: ['fin'] });
    expect(res.scenarios).toHaveLength(0);
    expect(res.summary.verdict).toBe('REFUSED');
  });
});
