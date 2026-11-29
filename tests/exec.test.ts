import { describe, expect, it } from 'vitest';
import { parseConfig } from '../src/config.js';
import { runProof } from '../src/runner.js';
import { FakeBank, testPack } from './helpers.js';

const yaml = (script: string) => `
version: 1
project: exec
target: { baseUrl: http://127.0.0.1:9, reset: { method: POST, path: /reset } }
runs: 2
scenarios:
  - id: agent
    steps:
      - name: agent drives the app
        exec: { command: node, args: ["-e", ${JSON.stringify(script)}], env: { GREETING: "hi-{{run}}" } }
        save: { url: body.url, greet: body.greet }
      - { name: after agent, request: { method: POST, path: /transfer, body: { from: a, to: b, amount: 10 } } }
    checks: [test.non-negative]
`;

describe('exec steps', () => {
  it('runs a local command with PROOF_BASE_URL, PROOF_RUN and env, and saves from its JSON output', async () => {
    const res = await runProof({
      config: parseConfig(yaml('console.log(JSON.stringify({ url: process.env.PROOF_BASE_URL, run: process.env.PROOF_RUN, greet: process.env.GREETING }))')),
      target: new FakeBank(),
      packs: [testPack],
    });
    const s = res.scenarios[0]!;
    expect(s.checks[0]!.verdict).toBe('PASS');
    expect(s.runs[1]!.steps[0]).toMatchObject({ method: 'EXEC', path: 'node', status: 0, body: { url: 'http://127.0.0.1:9', run: '2', greet: 'hi-2' } });
  });
  it('a non-zero exit stops the scenario and the check is REFUSED', async () => {
    const res = await runProof({ config: parseConfig(yaml('process.stderr.write("boom"); process.exit(3)')), target: new FakeBank(), packs: [testPack] });
    const s = res.scenarios[0]!;
    expect(s.runs[0]!.error).toContain('exited with code 3');
    expect(s.runs[0]!.steps[0]!.body).toMatchObject({ exitCode: 3, stderr: 'boom' });
    expect(s.checks[0]!.verdict).toBe('REFUSED');
  });
  it('a step needs exactly one of request or exec', () => {
    expect(() => parseConfig(yaml('1').replace('exec: {', 'request: { method: GET, path: / }\n        exec: {'))).toThrow(/exactly one of request or exec/);
  });
});
