import { describe, expect, it } from 'vitest';
import { ConfigError, parseConfig } from '../src/config.js';
import { BASE_YAML } from './helpers.js';

describe('config', () => {
  it('parses and fills defaults', () => {
    const c = parseConfig(BASE_YAML);
    expect(c.runs).toBe(3);
    expect(c.faults).toBe(true);
    expect(c.evidence.outDir).toBe('proof-evidence');
    expect(c.scenarios[0]!.checks[0]).toEqual({ id: 'test.non-negative' });
    expect(c.target.reset?.method).toBe('POST');
  });

  it('lists every problem at once', () => {
    try {
      parseConfig('version: 2\ntarget: { baseUrl: ftp://x }\nruns: 0\nscenarios: [{ id: s, steps: [{ request: { method: FOO, path: x } }], checks: [] }]');
      throw new Error('should fail');
    } catch (e) {
      expect(e).toBeInstanceOf(ConfigError);
      const p = (e as ConfigError).problems.join('\n');
      for (const s of ['version', 'project', 'baseUrl', 'runs', 'steps[0].name', 'method', 'path', 'checks']) expect(p).toContain(s);
    }
  });

  it('rejects unknown checks when a check list is given', () => {
    expect(() => parseConfig(BASE_YAML, new Set(['other.check']))).toThrow(/unknown check/);
  });

  it('rejects duplicate scenario ids and bad YAML', () => {
    const dup = BASE_YAML + `  - id: overdraw\n    steps: []\n    checks: [test.non-negative]\n`;
    expect(() => parseConfig(dup)).toThrow(/duplicate/);
    expect(() => parseConfig('a: [')).toThrow(/YAML parse error/);
  });
});
