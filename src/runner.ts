import { execFile, execFileSync } from 'node:child_process';
import { injectFaults } from './faults.js';
import { identityHeaders } from './state.js';
import type { CheckDef, CheckResult, HttpResponse, Pack, ProofConfig, ProofResult, RunCheckResult, ScenarioResult, ScenarioRun, StepRecord, StepSpec, Target } from './types.js';
import { InsufficientEvidence } from './types.js';
import { applyEnv, applyVars, canonicalJson, getPath, sha256 } from './util.js';
import { decideVerdict, summarize } from './verdict.js';
import { TOOL_NAME, TOOL_VERSION } from './version.js';

export interface RunOptions {
  config: ProofConfig;
  target: Target;
  packs: Pack[];
  configText?: string;
  /** Only run these scenario ids (CLI --only). */
  onlyScenarios?: string[];
  /** Only run checks from these pack ids (CLI --pack). */
  onlyPacks?: string[];
  now?: () => Date;
  log?: (line: string) => void;
  /** Working directory for exec steps (the CLI passes the proof.yaml directory). Default: process.cwd(). */
  configDir?: string;
}

export function checkIndex(packs: Pack[]): Map<string, CheckDef> {
  const m = new Map<string, CheckDef>();
  for (const p of packs) for (const c of p.checks) m.set(c.id, c);
  return m;
}

async function runExec(step: StepSpec, vars: Record<string, unknown>, baseUrl: string, cwd?: string): Promise<HttpResponse> {
  const ex = applyVars(step.exec!, vars);
  const env: NodeJS.ProcessEnv = { ...process.env, PROOF_BASE_URL: baseUrl, PROOF_RUN: String(vars.run ?? '') };
  for (const [k, v] of Object.entries(ex.env ?? {})) env[k] = applyEnv(v, process.env);
  return new Promise((resolve) => {
    execFile(ex.command, ex.args ?? [], { env, cwd, timeout: ex.timeoutMs ?? 60000, maxBuffer: 4 * 1024 * 1024 }, (err, stdout, stderr) => {
      const code = err ? (typeof (err as { code?: unknown }).code === 'number' ? ((err as { code: number }).code) : 124) : 0;
      const out = String(stdout).trim();
      let body: unknown;
      try {
        body = JSON.parse(out.split('\n').pop() ?? '');
      } catch {
        body = { stdout: out.slice(-4000) };
      }
      if (code !== 0) body = { exitCode: code, stdout: out.slice(-4000), stderr: String(stderr).slice(-4000) };
      resolve({ status: code, body });
    });
  });
}

async function runSteps(
  scenario: ProofConfig['scenarios'][number],
  target: Target,
  vars: Record<string, unknown>,
  config: Pick<ProofConfig, 'identities' | 'target'>,
  cwd?: string,
): Promise<StepRecord[]> {
  const records: StepRecord[] = [];
  for (const step of scenario.steps) {
    const copies = step.concurrent ?? 1;
    let method = 'EXEC';
    let path = step.exec?.command ?? '';
    let send: () => Promise<HttpResponse>;
    if (step.exec) send = () => runExec(step, vars, config.target.baseUrl, cwd);
    else {
      const r = step.request!;
      let idHeaders: Record<string, string> = {};
      try {
        idHeaders = identityHeaders({ identities: config.identities, vars }, step.as);
      } catch (e) {
        throw new StepError(`Step "${step.name}": ${(e as Error).message}`, records);
      }
      const req = { ...r, path: applyVars(r.path, vars), body: applyVars(r.body, vars), headers: { ...(applyVars(r.headers, vars) ?? {}), ...idHeaders } };
      method = req.method;
      path = req.path;
      send = () => target.request(req);
    }
    const t0 = Date.now();
    const responses = await Promise.all(Array.from({ length: copies }, send));
    const durationMs = Date.now() - t0;
    responses.forEach((res, i) =>
      records.push({ name: copies > 1 ? `${step.name}#${i + 1}` : step.name, ...(step.as ? { as: step.as } : {}), method, path, status: res.status, body: res.body, durationMs }),
    );
    const isOk = (status: number) => (step.expectStatus ? step.expectStatus.includes(status) : step.exec ? status === 0 : status >= 200 && status < 300);
    const bad = responses.find((r) => !isOk(r.status));
    if (bad) throw new StepError(`Step "${step.name}" ${step.exec ? 'exited with code' : 'returned HTTP'} ${bad.status}, expected ${step.expectStatus?.join('/') ?? (step.exec ? '0' : '2xx')}.`, records);
    const first = responses.find((r) => (step.exec ? r.status === 0 : r.status >= 200 && r.status < 300)) ?? responses[0]!;
    for (const [name, p] of Object.entries(step.save ?? {})) {
      const v = getPath({ body: first.body, status: first.status }, p);
      if (v === undefined) throw new StepError(`Step "${step.name}": could not save "${name}" from "${p}".`, records);
      vars[name] = v;
    }
  }
  return records;
}

class StepError extends Error {
  constructor(message: string, public readonly records: StepRecord[]) {
    super(message);
  }
}

function gitSha(): string | undefined {
  try {
    return execFileSync('git', ['rev-parse', 'HEAD'], { stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim() || undefined;
  } catch {
    return undefined;
  }
}

export async function runProof(opts: RunOptions): Promise<ProofResult> {
  const { config, target } = opts;
  const now = opts.now ?? (() => new Date());
  const log = opts.log ?? (() => {});
  const index = checkIndex(opts.packs);
  const startedAt = now().toISOString();
  const scenarios: ScenarioResult[] = [];
  if (opts.onlyScenarios) {
    const unknown = opts.onlyScenarios.filter((id) => !config.scenarios.some((s) => s.id === id));
    if (unknown.length) throw new Error(`Unknown scenario(s) for --only: ${unknown.join(', ')}`);
  }

  for (const scenario of config.scenarios) {
    if (opts.onlyScenarios && !opts.onlyScenarios.includes(scenario.id)) continue;
    const checks = scenario.checks
      .map((ref) => ({ ref, def: index.get(ref.id) }))
      .filter(({ def, ref }) => !opts.onlyPacks || (def ? opts.onlyPacks.includes(def.pack) : opts.onlyPacks.includes(ref.id.split('.')[0] ?? '')));
    if (checks.length === 0) continue;
    const n = scenario.runs ?? config.runs;
    const runs: ScenarioRun[] = [];
    const perCheck = new Map<number, { runs: RunCheckResult[]; firstPassObs?: unknown; firstPassParams?: Record<string, unknown>; hasObs: boolean }>();
    checks.forEach((_c, i) => perCheck.set(i, { runs: [], hasObs: false }));
    log(`scenario ${scenario.id}: ${n} run(s), ${checks.length} check(s)`);

    for (let run = 1; run <= n; run++) {
      const vars: Record<string, unknown> = { run };
      let steps: StepRecord[] = [];
      let error: string | undefined;
      try {
        if (config.target.reset) {
          const r = await target.request(config.target.reset);
          if (r.status < 200 || r.status >= 300) throw new StepError(`Reset returned HTTP ${r.status}.`, []);
        }
        steps = await runSteps(scenario, target, vars, config, opts.configDir);
      } catch (e) {
        error = (e as Error).message;
        if (e instanceof StepError) steps = e.records;
      }
      runs.push({ run, steps, error });

      for (const [i, { ref, def }] of checks.entries()) {
        const slot = perCheck.get(i)!;
        let params: Record<string, unknown> = ref.with ?? {};
        try {
          params = applyVars(params, vars);
        } catch {
          /* unknown variable in params: keep raw */
        }
        if (!def) {
          slot.runs.push({ run, status: 'refused', message: `Check "${ref.id}" is not registered.` });
          continue;
        }
        if (error) {
          slot.runs.push({ run, status: 'refused', message: `Scenario did not complete: ${error}` });
          continue;
        }
        try {
          const obs = await def.observe({ target, vars, steps, params, identities: config.identities, state: config.state });
          const outcome = def.assert(obs, params);
          const observationHash = sha256(canonicalJson(obs ?? null));
          slot.runs.push({ run, status: outcome.ok ? 'pass' : 'fail', message: outcome.message, observationHash, details: outcome.details });
          if (outcome.ok && !slot.hasObs) {
            slot.firstPassObs = obs;
            slot.firstPassParams = params;
            slot.hasObs = true;
          }
        } catch (e) {
          const msg = e instanceof InsufficientEvidence ? e.message : `observe/assert error: ${(e as Error).message}`;
          slot.runs.push({ run, status: 'refused', message: msg });
        }
      }
    }

    const results: CheckResult[] = checks.map(({ ref, def }, i) => {
      const slot = perCheck.get(i)!;
      const faults = def && config.faults && slot.hasObs ? injectFaults(def, slot.firstPassObs, slot.firstPassParams ?? ref.with ?? {}) : [];
      const v = decideVerdict(slot.runs, faults, config.faults);
      log(`  ${v.verdict.padEnd(7)} ${ref.id}  ${v.reason}`);
      return {
        scenarioId: scenario.id,
        checkId: ref.id,
        title: def?.title ?? ref.id,
        severity: def?.severity ?? 'high',
        verdict: v.verdict,
        reason: v.reason,
        consistent: v.consistent,
        runs: slot.runs,
        faults,
      };
    });
    scenarios.push({ id: scenario.id, description: scenario.description, runs, checks: results });
  }

  const all = scenarios.flatMap((s) => s.checks.map((c) => c.verdict));
  return {
    tool: { name: TOOL_NAME, version: TOOL_VERSION },
    project: config.project,
    startedAt,
    finishedAt: now().toISOString(),
    configHash: sha256(opts.configText ?? canonicalJson(config)),
    gitSha: gitSha(),
    packs: opts.onlyPacks ?? config.packs,
    runsPerScenario: config.runs,
    faultsEnabled: config.faults,
    scenarios,
    summary: summarize(all),
  };
}
