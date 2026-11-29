import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { parseConfig } from '../src/config.js';
import { runProof } from '../src/runner.js';
import { validateSchema } from '../src/schema.js';
import { fetchState } from '../src/state.js';
import { InsufficientEvidence } from '../src/types.js';
import { BASE_YAML, FakeBank, testPack } from './helpers.js';

describe('JSON Schema', () => {
  it('accepts the base config and the example', () => {
    expect(validateSchema(parse(BASE_YAML))).toEqual([]);
  });
  it('rejects unknown fields and bad concurrency', () => {
    const p = validateSchema(parse(BASE_YAML.replace('runs: 3', 'runs: 3\ntypo: 1').replace('expectStatus: [201, 422]', 'expectStatus: [201, 422]\n        concurrent: 1')));
    expect(p.join('\n')).toContain('$.typo: unknown field');
    expect(p.join('\n')).toContain('concurrent: must be >= 2');
  });
});

describe('fetchState', () => {
  const ctx = (bank: FakeBank) => ({ target: bank, vars: { acct: 'a' }, steps: [], params: {} });
  it('returns picked data', async () => {
    expect(await fetchState(ctx(new FakeBank()), '/accounts', { pick: 'accounts', expect: 'object' })).toEqual({ a: 100, b: 0 });
  });
  it('refuses on non-2xx, missing data or wrong type', async () => {
    await expect(fetchState(ctx(new FakeBank()), '/ledger')).rejects.toBeInstanceOf(InsufficientEvidence);
    await expect(fetchState(ctx(new FakeBank()), '/accounts', { pick: 'nope' })).rejects.toThrow(/no data/);
    await expect(fetchState(ctx(new FakeBank()), '/accounts', { pick: 'accounts', expect: 'array' })).rejects.toThrow(/expected a list/);
  });
});

describe('runner: concurrency and --only', () => {
  it('sends concurrent copies and records each', async () => {
    const yaml = BASE_YAML.replace('amount: 150 } }', 'amount: 30 } }\n        concurrent: 5');
    const bank = new FakeBank();
    const res = await runProof({ config: parseConfig(yaml), target: bank, packs: [testPack] });
    const steps = res.scenarios[0]!.runs[0]!.steps;
    expect(steps.map((s) => s.name)).toEqual(['transfer too much#1', 'transfer too much#2', 'transfer too much#3', 'transfer too much#4', 'transfer too much#5']);
    expect(steps.filter((s) => s.status === 201)).toHaveLength(3);
    expect(res.summary.verdict).toBe('PASS');
  });
  it('--only runs the named scenario and rejects unknown ids', async () => {
    const yaml = BASE_YAML + `  - id: second\n    steps: []\n    checks: [test.non-negative]\n`;
    const res = await runProof({ config: parseConfig(yaml), target: new FakeBank(), packs: [testPack], onlyScenarios: ['second'] });
    expect(res.scenarios.map((s) => s.id)).toEqual(['second']);
    await expect(runProof({ config: parseConfig(yaml), target: new FakeBank(), packs: [testPack], onlyScenarios: ['nope'] })).rejects.toThrow(/Unknown scenario/);
  });
});
