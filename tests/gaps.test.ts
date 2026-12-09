import { createServer, type Server } from 'node:http';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { main } from '../src/cli.js';
import { parseConfig } from '../src/config.js';
import { injectFaults, mutateAt } from '../src/faults.js';
import { runProof } from '../src/runner.js';
import { HttpTarget } from '../src/target.js';
import type { HttpResponse, RequestSpec, Target } from '../src/types.js';
import { findPans, maskPans, redact } from '../src/util.js';
import { decideVerdict } from '../src/verdict.js';
import { BASE_YAML, nonNegative, testPack } from './helpers.js';

describe('mutateAt and fault errors', () => {
  const edit = mutateAt('bump', 'Add 1', 'a.b', (n) => (n as number) + 1);
  it('edits a dotted path and skips a missing one', () => {
    expect(edit.mutate({ a: { b: 1 } }, {})).toEqual({ a: { b: 2 } });
    expect(edit.mutate({ a: {} }, {})).toBeUndefined();
    expect(edit.mutate(null, {})).toBeUndefined();
    expect(mutateAt('root', 'no path', '', () => 1).mutate({ a: 1 }, {})).toBeUndefined();
  });
  it('records a mutant that throws, and a throw from assert, as a killed fault', () => {
    const boom = { ...nonNegative, mutants: [{ id: 'boom', description: 'throws', mutate: () => { throw new Error('nope'); } }] };
    const thrown = injectFaults(boom, { accounts: { a: 1 } }, {});
    expect(thrown[0]).toMatchObject({ applicable: false, killed: false });
    expect(thrown[0]!.message).toContain('Mutant error: nope');
    const asserts = {
      ...nonNegative,
      assert: () => { throw new Error('bad assert'); },
      mutants: [{ id: 'keep', description: 'same', mutate: (o: unknown) => o }],
    };
    expect(injectFaults(asserts, { accounts: { a: 1 } }, {})[0]).toMatchObject({ applicable: true, killed: true });
  });
});

describe('redaction edges', () => {
  it('redacts nested secret keys and leaves a non-Luhn digit run alone', () => {
    expect(redact({ api_key: 'k', nested: [{ cookie: 'c' }] })).toEqual({ api_key: '[REDACTED]', nested: [{ cookie: '[REDACTED]' }] });
    expect(maskPans('id 1234567890123')).toBe('id 1234567890123');
    expect(findPans('4111-1111-1111-1111')).toEqual(['4111111111111111']);
    expect(redact(true)).toBe(true);
  });
});

describe('HttpTarget bodies', () => {
  it('keeps non-JSON text and turns an empty body into null', async () => {
    const text = new HttpTarget({ baseUrl: 'http://x' }, async () => ({ status: 200, text: async () => 'plain' }));
    expect(await text.request({ method: 'GET', path: '/t' })).toEqual({ status: 200, body: 'plain' });
    const empty = new HttpTarget({ baseUrl: 'http://x' }, async () => ({ status: 204, text: async () => '' }));
    expect(await empty.request({ method: 'GET', path: '/t' })).toEqual({ status: 204, body: null });
  });
});

describe('config edges', () => {
  it('rejects a step with both request and exec, and an unknown identity', () => {
    const both = BASE_YAML.replace(
      'request: { method: POST, path: /transfer, body: { from: a, to: b, amount: 150 } }',
      'request: { method: POST, path: /transfer }\n        exec: { command: node }',
    );
    expect(() => parseConfig(both)).toThrow(/exactly one of request or exec/);
    const who = BASE_YAML.replace('name: transfer too much', 'name: transfer too much\n        as: nobody');
    expect(() => parseConfig(who)).toThrow(/unknown identity "nobody"/);
  });
});

describe('verdict with no runs', () => {
  it('REFUSES when nothing ran', () => {
    expect(decideVerdict([], [], true)).toMatchObject({ verdict: 'REFUSED', reason: 'No runs were executed.' });
  });
});

class ResetFails implements Target {
  async request(req: RequestSpec): Promise<HttpResponse> {
    if (req.path === '/reset') return { status: 500, body: { error: 'down' } };
    return { status: 200, body: { accounts: { a: 1 } } };
  }
}

describe('runner when reset fails', () => {
  it('REFUSES the check instead of judging a run that did not start', async () => {
    const res = await runProof({ config: parseConfig(BASE_YAML.replace('runs: 3', 'runs: 1')), target: new ResetFails(), packs: [testPack] });
    expect(res.scenarios[0]!.checks[0]).toMatchObject({ verdict: 'REFUSED' });
    expect(res.scenarios[0]!.runs[0]!.error).toContain('Reset returned HTTP 500');
  });
});

describe('CLI flags', () => {
  let server: Server;
  let base = '';
  const ledger = [
    { txId: 't1', account: 'a', direction: 'debit', amount_minor: 500 },
    { txId: 't1', account: 'b', direction: 'credit', amount_minor: 500 },
  ];
  beforeAll(async () => {
    server = createServer((req, res) => {
      const send = (status: number, body: unknown) => {
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(body === undefined ? '' : JSON.stringify(body));
      };
      if (req.method === 'POST' && req.url === '/__reset') return send(204, undefined);
      if (req.method === 'POST' && req.url === '/transfers') return send(201, { id: 't1' });
      if (req.method === 'GET' && req.url === '/ledger') return send(200, { entries: ledger });
      send(404, { error: 'missing' });
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(() => new Promise<void>((r) => server.close(() => r())));

  async function config(extra = ''): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), 'proof-gap-'));
    const file = join(dir, 'proof.yaml');
    await writeFile(
      file,
      `version: 1
project: gap
target: { baseUrl: ${base}, reset: { method: POST, path: /__reset } }
packs: [fin]
runs: 1
scenarios:
  - id: one
    steps:
      - { name: transfer, request: { method: POST, path: /transfers, body: { from: a, to: b, amount_minor: 500 } } }
    checks: [fin.ledger-balanced]
${extra}`,
    );
    return file;
  }

  it('rejects a bad --runs, an unknown pack, and treats REFUSED as success only with --allow-refused', async () => {
    const lines: string[] = [];
    const file = await config();
    expect(await main(['run', '--config', file, '--runs', '0'], (s) => lines.push(s))).toBe(3);
    expect(lines.join('\n')).toContain('--runs must be an integer 1-50');
    expect(await main(['run', '--config', file, '--pack', 'nope'], (s) => lines.push(s))).toBe(3);
    expect(lines.join('\n')).toContain('Unknown pack "nope"');
    const missing = await config().then(async (f) => {
      const text = (await readFile(f, 'utf8')).replace('fin.ledger-balanced', 'fin.no-such-check');
      await writeFile(f, text);
      return f;
    });
    expect(await main(['run', '--config', missing], (s) => lines.push(s))).toBe(2);
    expect(await main(['run', '--config', missing, '--allow-refused'], (s) => lines.push(s))).toBe(0);
  });

  it('PASS with --no-faults and writes the verdict into report.html', async () => {
    const lines: string[] = [];
    const dir = await mkdtemp(join(tmpdir(), 'proof-gap-out-'));
    const file = await config();
    const code = await main(['run', '--config', file, '--out', dir, '--no-faults'], (s) => lines.push(s));
    expect(code).toBe(0);
    expect(lines.join('\n')).toContain('Verdict: PASS');
    const evidenceDir = /Evidence: (\S+)/.exec(lines.join('\n'))![1]!;
    const html = await readFile(join(evidenceDir, 'report.html'), 'utf8');
    expect(html).toContain('PASS');
    const evidence = JSON.parse(await readFile(join(evidenceDir, 'evidence.json'), 'utf8'));
    expect(evidence.scenarios[0].checks[0].reason).toContain('fault injection off');
  });
});
