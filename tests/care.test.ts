import { describe, expect, it } from 'vitest';
import { parseConfig } from '../src/config.js';
import { injectFaults } from '../src/faults.js';
import { readFileSync } from 'node:fs';
import { applyMapping } from '../src/mapping.js';
import { accessAudited, carePack, fhirBundleScoped, noPatientDataInLogs } from '../src/packs/care.js';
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

describe('CareProof', () => {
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

const synthetic = JSON.parse(readFileSync('examples/care/synthetic-fhir.json', 'utf8')) as {
  patientSearch: { resourceType: string; entry: unknown[] };
  audit: { entry: unknown[] };
};
const fhirParams = { as: 'ana', allowedIds: ['p_1'], mustNotContain: ['Ben Synthetic'] };

describe('CareProof FHIR-shaped synthetic data', () => {
  it('a Patient search for ana contains only p_1, and every mutant is killed', () => {
    expect(fhirBundleScoped.assert(synthetic.patientSearch, fhirParams).ok).toBe(true);
    expect(fhirBundleScoped.assert(synthetic.patientSearch, fhirParams).message).toContain('1 Patient');
    const leaked = structuredClone(synthetic.patientSearch);
    leaked.entry.push({ resource: { resourceType: 'Patient', id: 'p_2', name: [{ text: 'Ben Synthetic' }] } });
    expect(fhirBundleScoped.assert(leaked, fhirParams).ok).toBe(false);
    expect(injectFaults(fhirBundleScoped, synthetic.patientSearch, fhirParams).every((f) => f.applicable && f.killed)).toBe(true);
  });
  it('maps a FHIR AuditEvent Bundle onto path and actor', () => {
    const mapped = applyMapping(synthetic.audit.entry, {
      fields: {
        path: { from: 'resource.entity.0.detail.0.valueString' },
        actor: { from: 'resource.agent.0.who.identifier.value' },
      },
    }) as { path: string; actor: string }[];
    expect(mapped.map((e) => ({ path: e.path, actor: e.actor }))).toEqual([
      { path: '/patients/p_1', actor: 'ana' },
      { path: '/patients/p_1/observations', actor: 'dr_lee' },
    ]);
  });
});

class FhirSearch implements Target {
  constructor(private readonly leak: boolean) {}
  async request(req: RequestSpec): Promise<HttpResponse> {
    if (req.path === '/reset') return { status: 204, body: null };
    if (req.path === '/fhir/Patient') {
      const ana = synthetic.patientSearch.entry[0];
      const ben = { resource: { resourceType: 'Patient', id: 'p_2', name: [{ text: 'Ben Synthetic' }] } };
      const entry = req.headers?.['x-user'] === 'ana' ? [ana, ...(this.leak ? [ben] : [])] : [];
      return { status: 200, body: { resourceType: 'Bundle', type: 'searchset', entry } };
    }
    return { status: 404, body: null };
  }
}
const FHIR_YAML = `
version: 1
project: fhir
target: { baseUrl: http://localhost:9, reset: { method: POST, path: /reset } }
identities:
  ana: { headers: { x-user: ana } }
packs: [care]
runs: 1
scenarios:
  - id: search
    steps: []
    checks:
      - id: care.fhir-bundle-scoped
        with: { as: ana, allowedIds: [p_1], mustNotContain: [Ben Synthetic] }
`;

describe('care.fhir-bundle-scoped planted bug', () => {
  it('PASS on ana\'s own Patient and FAIL when the search also returns Ben Synthetic', async () => {
    const run = (leak: boolean) => runProof({ config: parseConfig(FHIR_YAML), target: new FhirSearch(leak), packs: [carePack] });
    expect((await run(false)).summary.verdict).toBe('PASS');
    expect((await run(true)).scenarios[0]!.checks[0]!.verdict).toBe('FAIL');
  });
});
