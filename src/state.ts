import type { CheckContext } from './types.js';
import { InsufficientEvidence } from './types.js';
import { applyVars, getPath } from './util.js';

export interface FetchStateOptions {
  /** Dotted path inside the response body to return, e.g. "entries". */
  pick?: string;
  /** Expected JSON type of the returned value. */
  expect?: 'array' | 'object';
}

/**
 * Read real end state for a check's observe(): GET `path` ({{vars}} allowed) and return
 * the body (or a picked part). Missing or unexpected data throws InsufficientEvidence,
 * so the check is REFUSED instead of guessed.
 */
export async function fetchState(ctx: CheckContext, path: string, opts: FetchStateOptions = {}): Promise<unknown> {
  const resolved = applyVars(path, ctx.vars);
  const res = await ctx.target.request({ method: 'GET', path: resolved });
  if (res.status < 200 || res.status >= 300) throw new InsufficientEvidence(`GET ${resolved} returned HTTP ${res.status}`);
  const value = opts.pick ? getPath(res.body, opts.pick) : res.body;
  if (value === undefined || value === null) throw new InsufficientEvidence(`GET ${resolved}: no data${opts.pick ? ` at "${opts.pick}"` : ''}`);
  if (opts.expect === 'array' && !Array.isArray(value)) throw new InsufficientEvidence(`GET ${resolved}: expected a list${opts.pick ? ` at "${opts.pick}"` : ''}`);
  if (opts.expect === 'object' && (typeof value !== 'object' || Array.isArray(value))) throw new InsufficientEvidence(`GET ${resolved}: expected an object`);
  return value;
}

/** Read a string param with a default. */
export function param(params: Record<string, unknown>, key: string, fallback: string): string {
  const v = params[key];
  return typeof v === 'string' && v ? v : fallback;
}
