import type { StateMapping } from './mapping.js';

export type Verdict = 'PASS' | 'FAIL' | 'REFUSED';
export type HttpMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
export type Severity = 'critical' | 'high' | 'medium';

export interface RequestSpec {
  method: HttpMethod;
  path: string;
  body?: unknown;
  headers?: Record<string, string>;
}

export interface StepSpec {
  name: string;
  /** Required unless `exec` is set. */
  request?: RequestSpec;
  /** Variables to capture from the response, e.g. { orderId: "body.id" }. */
  save?: Record<string, string>;
  /** Allowed status codes. Default: any 2xx. */
  expectStatus?: number[];
  /** Send this request N times at once (e.g. to test overselling). Each response must match expectStatus. */
  concurrent?: number;
  /** Send as this identity (headers from `identities`), e.g. a second user or an AI agent. */
  as?: string;
  /** Run a local command instead of an HTTP request (e.g. an AI agent or scripted client that drives the app). */
  exec?: ExecSpec;
}

export interface ExecSpec {
  command: string;
  args?: string[];
  /** Extra environment. Values may use ${ENV} and {{vars}}. PROOF_BASE_URL and PROOF_RUN are always set. */
  env?: Record<string, string>;
  timeoutMs?: number;
}

export interface IdentitySpec {
  /** Headers sent for this identity. Values may use ${ENV} and {{vars}}; never written to evidence. */
  headers: Record<string, string>;
  description?: string;
}

export interface CheckRef {
  id: string;
  with?: Record<string, unknown>;
}

export interface ScenarioSpec {
  id: string;
  description?: string;
  runs?: number;
  steps: StepSpec[];
  checks: CheckRef[];
}

export interface TargetSpec {
  baseUrl: string;
  headers?: Record<string, string>;
  /** Called before every repetition so each run starts from the same state. */
  reset?: RequestSpec;
  timeoutMs?: number;
}

export interface ProofConfig {
  version: 1;
  project: string;
  target: TargetSpec;
  packs: string[];
  runs: number;
  faults: boolean;
  scenarios: ScenarioSpec[];
  evidence: { outDir: string };
  /** Named callers (users, tenants, AI agents) that steps and checks can act as. */
  identities?: Record<string, IdentitySpec>;
  /** Field mapping per state source path, so checks can read apps with other field names or decimal amounts. */
  state?: Record<string, StateMapping>;
}

export interface HttpResponse {
  status: number;
  body: unknown;
}

export interface Target {
  request(req: RequestSpec): Promise<HttpResponse>;
}

export interface StepRecord {
  name: string;
  /** Identity the step ran as, if any. */
  as?: string;
  method: string;
  path: string;
  status: number;
  body: unknown;
  durationMs: number;
}

export interface CheckContext {
  target: Target;
  vars: Record<string, unknown>;
  steps: StepRecord[];
  params: Record<string, unknown>;
  /** Identities from proof.yaml (header templates, resolved at request time). */
  identities?: Record<string, IdentitySpec>;
  /** State field mappings from proof.yaml. */
  state?: Record<string, StateMapping>;
}

export interface AssertOutcome {
  ok: boolean;
  message: string;
  details?: unknown;
}

export interface Mutant {
  id: string;
  description: string;
  /** Return a mutated copy of the observation, or undefined if the mutant does not apply. */
  mutate(observation: unknown, params: Record<string, unknown>): unknown | undefined;
}

/** A check reads the real end state (observe) and judges it with a pure function (assert). */
export interface CheckDef {
  id: string;
  pack: string;
  title: string;
  severity: Severity;
  description: string;
  observe(ctx: CheckContext): Promise<unknown>;
  assert(observation: unknown, params: Record<string, unknown>): AssertOutcome;
  /** Faults injected into the observation; each must make assert() fail. */
  mutants: Mutant[];
}

export interface Pack {
  id: string;
  title: string;
  checks: CheckDef[];
}

/** Throw from observe() when the evidence needed to judge is missing. Leads to REFUSED. */
export class InsufficientEvidence extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'InsufficientEvidence';
  }
}

export interface RunCheckResult {
  run: number;
  status: 'pass' | 'fail' | 'refused';
  message: string;
  observationHash?: string;
  details?: unknown;
}

export interface FaultResult {
  mutantId: string;
  description: string;
  applicable: boolean;
  killed: boolean;
  message: string;
}

export interface CheckResult {
  scenarioId: string;
  checkId: string;
  title: string;
  severity: Severity;
  verdict: Verdict;
  reason: string;
  consistent: boolean;
  runs: RunCheckResult[];
  faults: FaultResult[];
}

export interface ScenarioRun {
  run: number;
  steps: StepRecord[];
  error?: string;
}

export interface ScenarioResult {
  id: string;
  description?: string;
  runs: ScenarioRun[];
  checks: CheckResult[];
}

export interface ProofSummary {
  pass: number;
  fail: number;
  refused: number;
  verdict: Verdict;
}

export interface ProofResult {
  tool: { name: string; version: string };
  project: string;
  startedAt: string;
  finishedAt: string;
  configHash: string;
  gitSha?: string;
  packs: string[];
  runsPerScenario: number;
  faultsEnabled: boolean;
  scenarios: ScenarioResult[];
  summary: ProofSummary;
}
