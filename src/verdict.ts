import type { FaultResult, ProofSummary, RunCheckResult, Verdict } from './types.js';

/**
 * Verdict rules (in order):
 * 1. Any run FAIL                         -> FAIL (inconsistent if other runs passed).
 * 2. Any run REFUSED                      -> REFUSED (missing evidence; we never guess).
 * 3. Faults on, no applicable mutant      -> REFUSED (check was never shown to fail).
 * 4. Faults on, a mutant survived         -> REFUSED (check is too weak to trust).
 * 5. Otherwise                            -> PASS.
 */
export function decideVerdict(runs: RunCheckResult[], faults: FaultResult[], faultsEnabled: boolean): { verdict: Verdict; reason: string; consistent: boolean } {
  const failed = runs.filter((r) => r.status === 'fail');
  const refused = runs.filter((r) => r.status === 'refused');
  const passed = runs.filter((r) => r.status === 'pass');
  const consistent = failed.length === 0 || failed.length === runs.length;
  if (runs.length === 0) return { verdict: 'REFUSED', reason: 'No runs were executed.', consistent: true };
  if (failed.length) {
    const first = failed[0]!;
    const where = failed.length === runs.length ? `all ${runs.length} runs` : `${failed.length} of ${runs.length} runs (inconsistent)`;
    return { verdict: 'FAIL', reason: `Failed in ${where}: ${first.message}`, consistent };
  }
  if (refused.length) return { verdict: 'REFUSED', reason: `Not enough evidence in ${refused.length} of ${runs.length} runs: ${refused[0]!.message}`, consistent };
  if (faultsEnabled) {
    const applicable = faults.filter((f) => f.applicable);
    if (applicable.length === 0) return { verdict: 'REFUSED', reason: 'Fault injection: no fault applied, so the check was never shown to fail.', consistent };
    const survived = applicable.filter((f) => !f.killed);
    if (survived.length) {
      return { verdict: 'REFUSED', reason: `Fault injection: ${survived.length} of ${applicable.length} faults were not detected (${survived.map((f) => f.mutantId).join(', ')}).`, consistent };
    }
    return { verdict: 'PASS', reason: `Passed ${passed.length} of ${runs.length} runs; detected ${applicable.length} of ${applicable.length} injected faults.`, consistent };
  }
  return { verdict: 'PASS', reason: `Passed ${passed.length} of ${runs.length} runs (fault injection off).`, consistent };
}

export function summarize(verdicts: Verdict[]): ProofSummary {
  const pass = verdicts.filter((v) => v === 'PASS').length;
  const fail = verdicts.filter((v) => v === 'FAIL').length;
  const refused = verdicts.filter((v) => v === 'REFUSED').length;
  const verdict: Verdict = fail ? 'FAIL' : refused || verdicts.length === 0 ? 'REFUSED' : 'PASS';
  return { pass, fail, refused, verdict };
}
