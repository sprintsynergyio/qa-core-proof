import { describe, expect, it } from 'vitest';
import { parseConfig } from '../src/config.js';
import { injectFaults } from '../src/faults.js';
import { accessAudited, carePack, noPatientDataInLogs } from '../src/packs/care.js';
import { runProof } from '../src/runner.js';
import type { HttpResponse, RequestSpec, Target } from '../src/types.js';

type Bug = 'none' | 'idor' | 'log-phi' | 'no-audit';
/** Synthetic clinic: patients p1 (user u1) and p2 (user u2). */
class Clinic implements Target {
  audit: { path: string; actor?: string }[] = [];
  logs: string[] = [];
  constructor(private readonly bug: Bug = 'none') {}
  async request(req: RequestSpec): Promise<HttpResponse> {
    const user = req.headers?.['x-user'];
    if (req.path === '/reset') return (this.audit = []), (this.logs = []), { status: 204, body: null };
    if (req.path === '/audit') return { status: 200, body: { events: this.audit } };
    if (req.path === '/logs') return { status: 200, body: { lines: this.logs } };
    const m = /^\/patients\/(p\d)$/.exec(req.path);
    if (m) {
      const owner = m[1] === 'p1' ? 'u1' : 'u2';
      if (owner !== user && this.bug !== 'idor') return { status: 403, body: { error: 'forbidden' } };
      if (this.bug !== 'no-audit') this.audit.push({ path: req.path, actor: user });
      this.logs.push(this.bug === 'log-phi' ? `read ${m[1]} Jane Synthetic` : `read record`);
      return { status: 200, body: { id: m[1], name: m[1] === 'p1' ? 'Jane Synthetic' : 'John Synthetic' } };
    }
    return { status: 404, body: null };
  }
}
const YAML = `
version: 1
project: clinic
target: { baseUrl: http://localhost:9, reset: { method: POST, path: /reset } }
identities:
  u1: { headers: { x-user: u1 } }
  u2: { headers: { x-user: u2 } }
packs: [care]
runs: 2
scenarios:
  - id: records
    steps:
      - { name: u1 reads own record, as: u1, request: { method: GET, path: /patients/p1 } }
    checks:
      - id: care.no-cross-patient-access
        with: { as: u2, probes: [{ method: GET, path: /patients/p1 }], mustNotContain: [Jane Synthetic] }
      - id: care.no-patient-data-in-logs
        with: { paths: [/logs], markers: [Jane Synthetic] }
      - { id: care.access-audited, with: { matchActor: true } }
`;
const verdicts = async (bug: Bug) =>
  Object.fromEntries((await runProof({ config: parseConfig(YAML), target: new Clinic(bug), packs: [carePack] })).scenarios[0]!.checks.map((c) => [c.checkId, c.verdict]));

describe('CareProof (experimental)', () => {
  it('PASS on the clean clinic, with every fault detected', async () => {
    expect(await verdicts('none')).toEqual({ 'care.no-cross-patient-access': 'PASS', 'care.no-patient-data-in-logs': 'PASS', 'care.access-audited': 'PASS' });
  });
  it('each planted bug fails exactly its check', async () => {
    expect(await verdicts('idor')).toMatchObject({ 'care.no-cross-patient-access': 'FAIL', 'care.access-audited': 'PASS' });
    expect(await verdicts('log-phi')).toMatchObject({ 'care.no-patient-data-in-logs': 'FAIL', 'care.no-cross-patient-access': 'PASS' });
    expect(await verdicts('no-audit')).toMatchObject({ 'care.access-audited': 'FAIL', 'care.no-patient-data-in-logs': 'PASS' });
  });
  it('mutants are killed on hand-made observations', () => {
    const logs = [{ source: 'GET /logs', text: 'ok' }];
    expect(injectFaults(noPatientDataInLogs, logs, {}).every((f) => f.applicable && f.killed)).toBe(true);
    expect(noPatientDataInLogs.assert([{ source: 'GET /logs', text: 'ssn 000-12-3456' }], {}).ok).toBe(false);
    const audit = { accesses: [{ method: 'GET', path: '/patients/p1' }], events: [{ path: '/patients/p1' }] };
    expect(injectFaults(accessAudited, audit, {}).every((f) => f.applicable && f.killed)).toBe(true);
  });
});
