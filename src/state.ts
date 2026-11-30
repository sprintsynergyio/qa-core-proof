import { applyMapping, prepareJoined } from './mapping.js';
import type { CheckContext, HttpResponse, RequestSpec } from './types.js';
import { InsufficientEvidence } from './types.js';
import { applyVars, getPath } from './util.js';

export interface FetchStateOptions {
  /** Dotted path inside the response body to return, e.g. "entries". A `state:` mapping's `pick` overrides it. */
  pick?: string;
  /** Expected JSON type of the returned value (checked after mapping). */
  expect?: 'array' | 'object';
  /** Read as this identity (see `identities` in proof.yaml). */
  as?: string;
}

/** Headers for a named identity, with {{vars}} applied. ${ENV} is resolved later by the target. */
export function identityHeaders(ctx: Pick<CheckContext, 'identities' | 'vars'>, name: string | undefined): Record<string, string> {
  if (!name) return {};
  const id = ctx.identities?.[name];
  if (!id) throw new InsufficientEvidence(`Unknown identity "${name}" (define it under identities:)`);
  return applyVars(id.headers, ctx.vars);
}

/** Send a request as a named identity (or the default caller when `as` is undefined). */
export async function requestAs(ctx: CheckContext, as: string | undefined, req: RequestSpec): Promise<HttpResponse> {
  const resolved = applyVars(req, ctx.vars);
  return ctx.target.request({ ...resolved, headers: { ...(resolved.headers ?? {}), ...identityHeaders(ctx, as) } });
}

/**
 * Find the `state:` mapping for a path. Keys match the path as written, the resolved path, or the
 * resolved path without its query string; keys with {{vars}} are resolved first (check params
 * arrive already resolved, so a key like `/payments/{{pid}}` must be resolved to match).
 */
function findMapping(ctx: CheckContext, path: string, resolved: string) {
  const state = ctx.state;
  if (!state) return undefined;
  const bare = resolved.split('?')[0]!;
  const direct = state[path] ?? state[resolved] ?? state[bare];
  if (direct) return direct;
  const keys = Object.keys(state).filter((k) => k.includes('{{'));
  const resolveKey = (key: string) => {
    try {
      return String(applyVars(key, ctx.vars));
    } catch {
      return undefined; // the key uses a variable this run has not set; it is not this path
    }
  };
  for (const target of [resolved, bare]) {
    const k = keys.find((key) => resolveKey(key) === target);
    if (k) return state[k];
  }
  return undefined;
}

/**
 * Read real end state for a check's observe(): GET `path` ({{vars}} allowed) and return
 * the body (or a picked part), after any `state:` field mapping for that path. Missing or
 * unexpected data throws InsufficientEvidence, so the check is REFUSED instead of guessed.
 */
export async function fetchState(ctx: CheckContext, path: string, opts: FetchStateOptions = {}): Promise<unknown> {
  const resolved = applyVars(path, ctx.vars);
  const mapping = findMapping(ctx, path, resolved);
  const res = await ctx.target.request({ method: 'GET', path: resolved, headers: opts.as ? identityHeaders(ctx, opts.as) : undefined });
  if (res.status < 200 || res.status >= 300) throw new InsufficientEvidence(`GET ${resolved} returned HTTP ${res.status}`);
  const pick = mapping?.pick !== undefined ? mapping.pick : opts.pick;
  let value = pick ? getPath(res.body, pick) : res.body;
  if (value === undefined || value === null) throw new InsufficientEvidence(`GET ${resolved}: no data${pick ? ` at "${pick}"` : ''}`);
  if (mapping) {
    const joined = [];
    for (const j of mapping.join ?? []) {
      const jp = applyVars(j.path, ctx.vars);
      const jr = await ctx.target.request({ method: 'GET', path: jp, headers: opts.as ? identityHeaders(ctx, opts.as) : undefined });
      if (jr.status < 200 || jr.status >= 300) throw new InsufficientEvidence(`state join: GET ${jp} returned HTTP ${jr.status}`);
      const jv = j.pick ? getPath(jr.body, j.pick) : jr.body;
      if (jv === undefined || jv === null) throw new InsufficientEvidence(`state join: GET ${jp}: no data${j.pick ? ` at "${j.pick}"` : ''}`);
      joined.push(prepareJoined(jv, j));
    }
    value = applyMapping(value, mapping, joined);
  }
  if (opts.expect === 'array' && !Array.isArray(value)) throw new InsufficientEvidence(`GET ${resolved}: expected a list${pick ? ` at "${pick}"` : ''}`);
  if (opts.expect === 'object' && (typeof value !== 'object' || Array.isArray(value))) throw new InsufficientEvidence(`GET ${resolved}: expected an object`);
  return value;
}

/** Read a string param with a default. */
export function param(params: Record<string, unknown>, key: string, fallback: string): string {
  const v = params[key];
  return typeof v === 'string' && v ? v : fallback;
}
