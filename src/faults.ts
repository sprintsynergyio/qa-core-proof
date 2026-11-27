import type { AssertOutcome, CheckDef, FaultResult, Mutant } from './types.js';
import { deepClone, getPath } from './util.js';

/**
 * Fault injection: apply each mutant to a copy of a real observation and re-run the
 * pure assert(). A mutant is "killed" when assert() now fails. A check whose faults
 * are not all killed cannot be trusted to go red, so its PASS becomes REFUSED.
 */
export function injectFaults(check: CheckDef, observation: unknown, params: Record<string, unknown>): FaultResult[] {
  return check.mutants.map((m) => {
    let mutated: unknown;
    try {
      mutated = m.mutate(deepClone(observation), params);
    } catch (e) {
      return { mutantId: m.id, description: m.description, applicable: false, killed: false, message: `Mutant error: ${(e as Error).message}` };
    }
    if (mutated === undefined) return { mutantId: m.id, description: m.description, applicable: false, killed: false, message: 'Not applicable to this observation.' };
    let outcome: AssertOutcome;
    try {
      outcome = check.assert(mutated, params);
    } catch (e) {
      outcome = { ok: false, message: `assert threw: ${(e as Error).message}` };
    }
    return {
      mutantId: m.id,
      description: m.description,
      applicable: true,
      killed: !outcome.ok,
      message: outcome.ok ? 'Fault NOT detected: check still passed.' : `Detected: ${outcome.message}`,
    };
  });
}

/** Helper for packs: build a mutant that edits the value at a dotted path. */
export function mutateAt(id: string, description: string, path: string, edit: (current: unknown) => unknown): Mutant {
  return {
    id,
    description,
    mutate(observation) {
      const parts = path.split('.').filter(Boolean);
      const last = parts.pop();
      if (last === undefined) return undefined;
      const parent = parts.length ? getPath(observation, parts.join('.')) : observation;
      if (!parent || typeof parent !== 'object' || !(last in (parent as Record<string, unknown>))) return undefined;
      (parent as Record<string, unknown>)[last] = edit((parent as Record<string, unknown>)[last]);
      return observation;
    },
  };
}
