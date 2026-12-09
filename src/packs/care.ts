import { fetchState, param, requestAs } from '../state.js';
import type { CheckDef, Pack, StepRecord } from '../types.js';
import { InsufficientEvidence } from '../types.js';
import { crossAccessCheck } from './access.js';

/**
 * CareProof (`care`). For synthetic patient data only, including FHIR-shaped Patient, Observation
 * and AuditEvent resources. These checks are engineering signals about access and logging.
 * They are not a HIPAA (or any other) compliance assessment, and they do not validate clinical FHIR conformance.
 */

const result = (problems: string[], okMessage: string) =>
  problems.length
    ? { ok: false, message: problems.slice(0, 5).join('; ') + (problems.length > 5 ? ` (+${problems.length - 5} more)` : ''), details: problems }
    : { ok: true, message: okMessage };
const text = (v: unknown) => (typeof v === 'string' ? v : JSON.stringify(v ?? null));

/** care.no-cross-patient-access: one patient (or clinician without a relationship) cannot read or change another patient's records. */
export const noCrossPatientAccess: CheckDef = crossAccessCheck({
  id: 'care.no-cross-patient-access',
  pack: 'care',
  title: "A caller cannot read or change another patient's records",
  severity: 'critical',
  what: 'patient records being probed',
});

const SYNTHETIC_ID_PATTERNS = ['\\b\\d{3}-\\d{2}-\\d{4}\\b'];

/** care.no-patient-data-in-logs: no patient identifiers in log or debug endpoints. */
export const noPatientDataInLogs: CheckDef = {
  id: 'care.no-patient-data-in-logs',
  pack: 'care',
  title: 'No patient identifiers in logs',
  severity: 'critical',
  description:
    'Reads each endpoint in `paths` (log, debug or analytics endpoints) and fails if it contains any string in `markers` (your synthetic patient names, MRNs, dates of birth) ' +
    'or matches a regex in `patterns` (default: SSN-shaped 000-00-0000). Synthetic data only; not a HIPAA assessment.',
  async observe(ctx) {
    const paths = Array.isArray(ctx.params.paths) ? (ctx.params.paths as string[]) : [];
    if (!paths.length) throw new InsufficientEvidence('Param "paths" (log endpoints to scan) is required');
    const sources: { source: string; text: string }[] = [];
    for (const path of paths) {
      const res = await ctx.target.request({ method: 'GET', path });
      if (res.status < 200 || res.status >= 300) throw new InsufficientEvidence(`GET ${path} returned HTTP ${res.status}`);
      sources.push({ source: `GET ${path}`, text: text(res.body) });
    }
    return sources;
  },
  assert(obs, params) {
    const markers = (Array.isArray(params.markers) ? (params.markers as unknown[]).map(String) : []).filter(Boolean);
    const patterns = (Array.isArray(params.patterns) ? (params.patterns as string[]) : SYNTHETIC_ID_PATTERNS).map((p) => new RegExp(p));
    const problems: string[] = [];
    for (const s of obs as { source: string; text: string }[]) {
      for (const m of markers) if (s.text.includes(m)) problems.push(`${s.source}: contains patient marker "${m}"`);
      for (const r of patterns) if (r.test(s.text)) problems.push(`${s.source}: matches identifier pattern ${r.source}`);
    }
    return result(problems, `${(obs as unknown[]).length} log source(s) scanned, no patient identifiers`);
  },
  mutants: [
    {
      id: 'log-patient-marker',
      description: 'Write the first marker (or a synthetic SSN 000-12-3456) into the first log source',
      mutate: (obs, params) => {
        const a = obs as { source: string; text: string }[];
        if (!a[0]) return undefined;
        const m = Array.isArray(params.markers) && params.markers.length ? String(params.markers[0]) : '000-12-3456';
        a[0].text = `${a[0].text} patient=${m}`;
        return a;
      },
    },
  ],
};

interface AuditEvent {
  path?: string;
  actor?: string;
  [k: string]: unknown;
}
interface AccessObs {
  accesses: { method: string; path: string; as?: string }[];
  events: AuditEvent[];
}

/** care.access-audited: every successful patient-record access in the scenario has its own audit event. */
export const accessAudited: CheckDef = {
  id: 'care.access-audited',
  pack: 'care',
  title: 'Every patient-record access is audited',
  severity: 'high',
  description:
    'Collects every successful (2xx) step whose path matches `recordPathPattern` (default ^/patients/) and reads the audit log (GET /audit, list at "events"; each event has path and optionally actor). ' +
    'Each access must match its own audit event with the same path (and actor, when the step ran `as` an identity and `matchActor` is true). ' +
    'A FHIR AuditEvent Bundle can be mapped onto path and actor with state: (entity detail valueString, agent identifier). Synthetic data only; not a HIPAA assessment.',
  async observe(ctx) {
    const re = new RegExp(param(ctx.params, 'recordPathPattern', '^/patients/'));
    const accesses = ctx.steps.filter((s: StepRecord) => s.status >= 200 && s.status < 300 && re.test(s.path)).map((s) => ({ method: s.method, path: s.path, ...(s.as ? { as: s.as } : {}) }));
    if (!accesses.length) throw new InsufficientEvidence('No successful patient-record access in the scenario steps to audit');
    const events = (await fetchState(ctx, param(ctx.params, 'auditPath', '/audit'), { pick: param(ctx.params, 'auditListPath', 'events'), expect: 'array' })) as AuditEvent[];
    return { accesses, events } satisfies AccessObs;
  },
  assert(obs, params) {
    const { accesses, events } = obs as AccessObs;
    const matchActor = params.matchActor === true;
    const left = [...events];
    const problems: string[] = [];
    for (const a of accesses) {
      const i = left.findIndex((e) => e.path === a.path && (!matchActor || !a.as || e.actor === a.as));
      if (i < 0) problems.push(`${a.method} ${a.path}${a.as ? ` as ${a.as}` : ''}: no audit event`);
      else left.splice(i, 1);
    }
    return result(problems, `${accesses.length} record access(es), each with an audit event`);
  },
  mutants: [
    {
      id: 'drop-audit-event',
      description: 'Remove the audit event for the first access',
      mutate: (obs) => {
        const o = obs as AccessObs;
        const a = o.accesses[0];
        const i = a ? o.events.findIndex((e) => e.path === a.path) : -1;
        if (i < 0) return undefined;
        o.events.splice(i, 1);
        return o;
      },
    },
    {
      id: 'unaudited-access',
      description: 'Add a record access with no audit event',
      mutate: (obs) => {
        const o = obs as AccessObs;
        o.accesses.push({ method: 'GET', path: '/patients/injected-unaudited' });
        return o;
      },
    },
  ],
};

interface FhirBundle {
  resourceType?: string;
  entry?: { resource?: { resourceType?: string; id?: string } }[];
}

/** care.fhir-bundle-scoped: a FHIR search Bundle contains only the Patient resources this caller may see. */
export const fhirBundleScoped: CheckDef = {
  id: 'care.fhir-bundle-scoped',
  pack: 'care',
  title: 'A FHIR Patient search returns only that caller\'s records',
  severity: 'critical',
  description:
    'Reads a FHIR searchset Bundle (default GET /fhir/Patient) as identity `as`. Every entry must be a Patient whose id is in `allowedIds`. ' +
    'The bundle must not contain a string from `mustNotContain` (another synthetic patient\'s name or identifier). Synthetic data only; not a FHIR conformance or HIPAA assessment.',
  async observe(ctx) {
    const as = ctx.params.as;
    if (typeof as !== 'string' || !as) throw new InsufficientEvidence('Param "as" (the caller whose search is being checked) is required');
    if (!Array.isArray(ctx.params.allowedIds) || !ctx.params.allowedIds.length) throw new InsufficientEvidence('Param "allowedIds" needs at least one Patient id');
    const path = param(ctx.params, 'bundlePath', '/fhir/Patient');
    const res = await requestAs(ctx, as, { method: 'GET', path });
    if (res.status < 200 || res.status >= 300) throw new InsufficientEvidence(`GET ${path} as ${as} returned HTTP ${res.status}`);
    return res.body;
  },
  assert(obs, params) {
    const bundle = obs as FhirBundle;
    const allowed = new Set((Array.isArray(params.allowedIds) ? params.allowedIds : []).map(String));
    const markers = (Array.isArray(params.mustNotContain) ? (params.mustNotContain as unknown[]).map(String) : []).filter(Boolean);
    const problems: string[] = [];
    if (bundle?.resourceType !== 'Bundle' || !Array.isArray(bundle.entry)) problems.push('response is not a FHIR Bundle with an entry list');
    else {
      if (!bundle.entry.length) problems.push('bundle has no entries');
      for (const entry of bundle.entry) {
        const resource = entry?.resource;
        if (resource?.resourceType !== 'Patient') problems.push(`entry resourceType ${JSON.stringify(resource?.resourceType)} is not Patient`);
        else if (!resource.id || !allowed.has(String(resource.id))) problems.push(`Patient/${resource.id ?? '?'} is outside allowedIds`);
      }
      const text = JSON.stringify(bundle);
      for (const m of markers) if (text.includes(m)) problems.push(`bundle contains "${m}"`);
    }
    return result(problems, `${bundle?.entry?.length ?? 0} Patient entry(ies) inside the caller's records`);
  },
  mutants: [
    {
      id: 'foreign-patient',
      description: 'Insert a Patient whose id is not in allowedIds',
      mutate: (obs) => {
        const bundle = obs as FhirBundle;
        if (!Array.isArray(bundle.entry)) return undefined;
        bundle.entry.push({ resource: { resourceType: 'Patient', id: 'injected-other' } });
        return bundle;
      },
    },
    {
      id: 'foreign-marker',
      description: 'Write the first mustNotContain value into the bundle',
      mutate: (obs, params) => {
        const bundle = obs as FhirBundle & { note?: string };
        const m = (Array.isArray(params.mustNotContain) ? (params.mustNotContain as unknown[]).map(String) : []).find(Boolean);
        if (!m || !Array.isArray(bundle.entry)) return undefined;
        bundle.note = m;
        return bundle;
      },
    },
  ],
};

/** CareProof (`care`): patient-data access and logging checks, synthetic data only, including FHIR-shaped resources. */
export const carePack: Pack = {
  id: 'care',
  title: 'CareProof: patient-data access and logging checks, synthetic data only',
  checks: [noCrossPatientAccess, noPatientDataInLogs, accessAudited, fhirBundleScoped],
};
