import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { main } from '../src/cli.js';

/** Tiny in-process bank: POST /transfers writes debit + credit legs; BUG skips the credit leg. */
let bug = false;
let ledger: { txId: string; account: string; direction: string; amount_minor: number }[] = [];
let n = 0;
let server: Server;
let baseUrl = '';

beforeAll(async () => {
  server = createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      const send = (status: number, body: unknown) => {
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(body === undefined ? '' : JSON.stringify(body));
      };
      if (req.method === 'POST' && req.url === '/__reset') return (ledger = [], (n = 0), send(204, undefined));
      if (req.method === 'POST' && req.url === '/transfers') {
        const { from, to, amount_minor } = JSON.parse(raw || '{}');
        const txId = `tx${++n}`;
        ledger.push({ txId, account: from, direction: 'debit', amount_minor });
        if (!bug) ledger.push({ txId, account: to, direction: 'credit', amount_minor });
        return send(201, { id: txId });
      }
      if (req.method === 'GET' && req.url === '/ledger') return send(200, { entries: ledger });
      send(404, { error: 'not found' });
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => new Promise<void>((r) => server.close(() => r())));

async function runCli(): Promise<{ code: number; out: string; dir: string }> {
  const dir = await mkdtemp(join(tmpdir(), 'proof-e2e-'));
  const config = join(dir, 'proof.yaml');
  await writeFile(
    config,
    `version: 1
project: e2e-bank
target: { baseUrl: ${baseUrl}, reset: { method: POST, path: /__reset } }
packs: [fin]
runs: 2
scenarios:
  - id: transfers
    steps:
      - name: transfer
        request: { method: POST, path: /transfers, body: { from: acc_1, to: acc_2, amount_minor: 1250 } }
        concurrent: 3
    checks: [fin.ledger-balanced]
  - id: unused
    steps: []
    checks: [fin.ledger-balanced]
`,
  );
  const lines: string[] = [];
  const code = await main(['run', '--config', config, '--out', join(dir, 'ev'), '--only', 'transfers'], (s) => lines.push(s));
  return { code, out: lines.join('\n'), dir };
}

describe('e2e: CLI against a real HTTP app', () => {
  it('PASS on the correct app, with evidence written', async () => {
    bug = false;
    const { code, out } = await runCli();
    expect(out).toContain('Verdict: PASS (PASS 1, FAIL 0, REFUSED 0)');
    expect(out).not.toContain('unused');
    expect(code).toBe(0);
    const dir = /Evidence: (\S+)/.exec(out)![1]!;
    const evidence = JSON.parse(await readFile(join(dir, 'evidence.json'), 'utf8'));
    expect(evidence.scenarios[0].runs[0].steps).toHaveLength(3);
    expect(evidence.scenarios[0].checks[0].faults.every((f: { killed: boolean }) => f.killed)).toBe(true);
  });

  it('FAIL with exit code 1 when the planted bug drops the credit leg', async () => {
    bug = true;
    const { code, out } = await runCli();
    expect(code).toBe(1);
    expect(out).toContain('Verdict: FAIL');
    expect(out).toMatch(/tx1: debits 1250 != credits 0/);
  });
});
