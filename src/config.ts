import { readFile } from 'node:fs/promises';
import { parse } from 'yaml';
import type { StateMapping } from './mapping.js';
import type { ExecSpec, IdentitySpec, ProofConfig, RequestSpec } from './types.js';
import { validateSchema } from './schema.js';

export class ConfigError extends Error {
  constructor(public readonly problems: string[]) {
    super(`Invalid proof config:\n- ${problems.join('\n- ')}`);
    this.name = 'ConfigError';
  }
}

const METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'];
const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

function checkRequest(r: unknown, where: string, problems: string[]): void {
  if (!isObj(r)) return void problems.push(`${where}: must be an object with method and path`);
  if (typeof r.method !== 'string' || !METHODS.includes(r.method.toUpperCase())) {
    problems.push(`${where}.method: must be one of ${METHODS.join(', ')}`);
  }
  if (typeof r.path !== 'string' || !r.path.startsWith('/')) problems.push(`${where}.path: must start with "/"`);
  if (r.headers !== undefined && !isObj(r.headers)) problems.push(`${where}.headers: must be a map`);
}

/** Validate a parsed proof.yaml and fill defaults. Throws ConfigError listing every problem. */
export function validateConfig(raw: unknown, knownChecks?: Set<string>): ProofConfig {
  const p: string[] = [];
  if (!isObj(raw)) throw new ConfigError(['config must be a YAML map']);
  const schemaProblems = validateSchema(raw);
  if (schemaProblems.length) throw new ConfigError(schemaProblems);
  if (raw.version !== 1) p.push('version: must be 1');
  if (typeof raw.project !== 'string' || !raw.project) p.push('project: required string');
  const target = raw.target;
  if (!isObj(target)) p.push('target: required map');
  else {
    if (typeof target.baseUrl !== 'string' || !/^https?:\/\//.test(target.baseUrl)) {
      p.push('target.baseUrl: must start with http:// or https://');
    }
    if (target.headers !== undefined && !isObj(target.headers)) p.push('target.headers: must be a map');
    if (target.reset !== undefined) checkRequest(target.reset, 'target.reset', p);
    if (target.timeoutMs !== undefined && (typeof target.timeoutMs !== 'number' || target.timeoutMs <= 0)) {
      p.push('target.timeoutMs: must be a positive number');
    }
  }
  const packs = raw.packs ?? [];
  if (!Array.isArray(packs) || packs.some((x) => typeof x !== 'string')) p.push('packs: must be a list of pack ids');
  const runs = raw.runs ?? 3;
  if (!Number.isInteger(runs) || (runs as number) < 1 || (runs as number) > 50) p.push('runs: integer 1-50');
  const faults = raw.faults ?? true;
  if (typeof faults !== 'boolean') p.push('faults: must be true or false');
  const scenarios = raw.scenarios;
  const ids = new Set<string>();
  if (!Array.isArray(scenarios) || scenarios.length === 0) p.push('scenarios: at least one scenario');
  else {
    scenarios.forEach((s, i) => {
      const w = `scenarios[${i}]`;
      if (!isObj(s)) return void p.push(`${w}: must be a map`);
      if (typeof s.id !== 'string' || !s.id) p.push(`${w}.id: required`);
      else if (ids.has(s.id)) p.push(`${w}.id: duplicate "${s.id}"`);
      else ids.add(s.id);
      if (s.runs !== undefined && (!Number.isInteger(s.runs) || (s.runs as number) < 1)) p.push(`${w}.runs: integer >= 1`);
      if (!Array.isArray(s.steps)) p.push(`${w}.steps: required list (may be empty)`);
      else
        s.steps.forEach((st, j) => {
          const sw = `${w}.steps[${j}]`;
          if (!isObj(st)) return void p.push(`${sw}: must be a map`);
          if (typeof st.name !== 'string' || !st.name) p.push(`${sw}.name: required`);
          if ((st.request === undefined) === (st.exec === undefined)) p.push(`${sw}: needs exactly one of request or exec`);
          if (st.request !== undefined) checkRequest(st.request, `${sw}.request`, p);
          if (st.as !== undefined && !(isObj(raw.identities) && typeof st.as === 'string' && st.as in raw.identities)) p.push(`${sw}.as: unknown identity "${String(st.as)}"`);
          if (st.exec !== undefined && st.as !== undefined) p.push(`${sw}: "as" applies to HTTP requests, not exec`);
          if (st.save !== undefined && !isObj(st.save)) p.push(`${sw}.save: must be a map of name: path`);
          if (st.concurrent !== undefined && (!Number.isInteger(st.concurrent) || (st.concurrent as number) < 2)) p.push(`${sw}.concurrent: integer >= 2`);
          if (st.expectStatus !== undefined && (!Array.isArray(st.expectStatus) || st.expectStatus.some((x) => !Number.isInteger(x)))) {
            p.push(`${sw}.expectStatus: list of status codes`);
          }
        });
      if (!Array.isArray(s.checks) || s.checks.length === 0) p.push(`${w}.checks: at least one check`);
      else
        s.checks.forEach((c, j) => {
          const cw = `${w}.checks[${j}]`;
          const id = typeof c === 'string' ? c : isObj(c) ? c.id : undefined;
          if (typeof id !== 'string' || !id) p.push(`${cw}.id: required`);
          else if (knownChecks && !knownChecks.has(id)) p.push(`${cw}.id: unknown check "${id}"`);
          if (isObj(c) && c.with !== undefined && !isObj(c.with)) p.push(`${cw}.with: must be a map`);
        });
    });
  }
  const evidence = raw.evidence ?? {};
  if (!isObj(evidence)) p.push('evidence: must be a map');
  if (p.length) throw new ConfigError(p);

  const t = target as Record<string, unknown>;
  const normReq = (r: Record<string, unknown>): RequestSpec => ({ ...(r as unknown as RequestSpec), method: String(r.method).toUpperCase() as RequestSpec['method'] });
  return {
    version: 1,
    project: raw.project as string,
    target: {
      baseUrl: (t.baseUrl as string).replace(/\/$/, ''),
      headers: (t.headers as Record<string, string>) ?? {},
      reset: t.reset ? normReq(t.reset as Record<string, unknown>) : undefined,
      timeoutMs: (t.timeoutMs as number) ?? 10000,
    },
    packs: packs as string[],
    runs: runs as number,
    faults: faults as boolean,
    identities: (raw.identities as Record<string, IdentitySpec> | undefined) ?? {},
    state: (raw.state as Record<string, StateMapping> | undefined) ?? {},
    evidence: { outDir: ((evidence as Record<string, unknown>).outDir as string) ?? 'proof-evidence' },
    scenarios: (scenarios as Record<string, unknown>[]).map((s) => ({
      id: s.id as string,
      description: s.description as string | undefined,
      runs: s.runs as number | undefined,
      steps: (s.steps as Record<string, unknown>[]).map((st) => ({
        name: st.name as string,
        ...(st.request ? { request: normReq(st.request as Record<string, unknown>) } : {}),
        ...(st.exec ? { exec: st.exec as ExecSpec } : {}),
        ...(st.as ? { as: st.as as string } : {}),
        save: st.save as Record<string, string> | undefined,
        expectStatus: st.expectStatus as number[] | undefined,
        concurrent: st.concurrent as number | undefined,
      })),
      checks: (s.checks as unknown[]).map((c) =>
        typeof c === 'string' ? { id: c } : { id: (c as Record<string, unknown>).id as string, with: (c as Record<string, unknown>).with as Record<string, unknown> | undefined },
      ),
    })),
  };
}

export function parseConfig(text: string, knownChecks?: Set<string>): ProofConfig {
  let raw: unknown;
  try {
    raw = parse(text);
  } catch (e) {
    throw new ConfigError([`YAML parse error: ${(e as Error).message}`]);
  }
  return validateConfig(raw, knownChecks);
}

export async function loadConfig(path: string, knownChecks?: Set<string>): Promise<{ config: ProofConfig; text: string }> {
  const text = await readFile(path, 'utf8');
  return { config: parseConfig(text, knownChecks), text };
}
