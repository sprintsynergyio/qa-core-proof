import { describe, expect, it } from 'vitest';
import type { FaultResult, RunCheckResult } from '../src/types.js';
import { decideVerdict, summarize } from '../src/verdict.js';

const r = (status: RunCheckResult['status'], run = 1): RunCheckResult => ({ run, status, message: status });
const f = (killed: boolean, applicable = true): FaultResult => ({ mutantId: 'm', description: '', applicable, killed, message: '' });

describe('verdict', () => {
  it('PASS only when all runs pass and all faults are detected', () => {
    expect(decideVerdict([r('pass'), r('pass', 2)], [f(true)], true).verdict).toBe('PASS');
  });
  it('FAIL beats everything and flags inconsistency', () => {
    const v = decideVerdict([r('pass'), r('fail', 2), r('refused', 3)], [f(true)], true);
    expect(v.verdict).toBe('FAIL');
    expect(v.consistent).toBe(false);
    expect(v.reason).toContain('inconsistent');
  });
  it('REFUSED on missing evidence', () => {
    expect(decideVerdict([r('pass'), r('refused', 2)], [f(true)], true).verdict).toBe('REFUSED');
  });
  it('REFUSED when a fault survives or none applies', () => {
    expect(decideVerdict([r('pass')], [f(true), f(false)], true).verdict).toBe('REFUSED');
    expect(decideVerdict([r('pass')], [f(false, false)], true).verdict).toBe('REFUSED');
    expect(decideVerdict([r('pass')], [], true).verdict).toBe('REFUSED');
  });
  it('PASS without faults when fault injection is off', () => {
    expect(decideVerdict([r('pass')], [], false).verdict).toBe('PASS');
  });
  it('summarizes', () => {
    expect(summarize(['PASS', 'REFUSED']).verdict).toBe('REFUSED');
    expect(summarize(['PASS', 'FAIL', 'REFUSED'])).toEqual({ pass: 1, fail: 1, refused: 1, verdict: 'FAIL' });
    expect(summarize([]).verdict).toBe('REFUSED');
  });
});
