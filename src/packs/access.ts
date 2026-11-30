import { fetchState, requestAs } from '../state.js';
import type { CheckDef, HttpMethod, Severity } from '../types.js';
import { InsufficientEvidence } from '../types.js';
import { applyVars, canonicalJson } from '../util.js';

interface Probe {
  method: HttpMethod;
  path: string;
  body?: unknown;
}
interface ProbeResult extends Probe {
  status: number;
  body: unknown;
}
export interface AccessObservation {
  as: string;
  probes: ProbeResult[];
  before?: unknown;
  after?: unknown;
}

const text = (v: unknown) => (typeof v === 'string' ? v : JSON.stringify(v ?? null));
const list = (v: unknown): string[] => (Array.isArray(v) ? v.map(String) : []);

/**
 * Build a "caller X cannot read or change Y's records" check. observe() reads the protected state
 * (optional), sends each probe as the `as` identity, then reads the state again. assert() requires
 * every probe to be denied, no probe response to contain the owner's data, and the state to be unchanged.
 */
export function crossAccessCheck(o: { id: string; pack: string; title: string; severity: Severity; what: string }): CheckDef {
  return {
    id: o.id,
    pack: o.pack,
    title: o.title,
    severity: o.severity,
    description:
      `Sends each request in \`probes\` (method, path, body; {{vars}} allowed) as identity \`as\`, which must not own the ${o.what}. ` +
      'Every probe must get a status in `deniedStatus` (default 401, 403, 404), no probe response may contain a string from `mustNotContain`, ' +
      'and if `statePath` is set, that state (read as `ownerAs`, or the default caller) must be identical before and after the probes.',
    async observe(ctx) {
      const as = ctx.params.as;
      if (typeof as !== 'string' || !as) throw new InsufficientEvidence('Param "as" (the identity that must be denied) is required');
      const probes = ctx.params.probes;
      if (!Array.isArray(probes) || !probes.length) throw new InsufficientEvidence('Param "probes" needs at least one request');
      const statePath = typeof ctx.params.statePath === 'string' ? ctx.params.statePath : undefined;
      const ownerAs = typeof ctx.params.ownerAs === 'string' ? ctx.params.ownerAs : undefined;
      const read = () => (statePath ? fetchState(ctx, statePath, { pick: typeof ctx.params.statePick === 'string' ? ctx.params.statePick : undefined, as: ownerAs }) : Promise.resolve(undefined));
      const before = await read();
      const results: ProbeResult[] = [];
      for (const p of probes as Probe[]) {
        if (!p || typeof p.path !== 'string') throw new InsufficientEvidence('Each probe needs method and path');
        const method = String(p.method ?? 'GET').toUpperCase() as HttpMethod;
        const res = await requestAs(ctx, as, { method, path: p.path, body: p.body });
        results.push({ method, path: applyVars(p.path, ctx.vars), status: res.status, body: res.body });
      }
      const after = await read();
      return { as, probes: results, ...(statePath ? { before, after } : {}) } satisfies AccessObservation;
    },
    assert(obs, params) {
      const { as, probes, before, after } = obs as AccessObservation;
      const denied = Array.isArray(params.deniedStatus) ? (params.deniedStatus as number[]) : [401, 403, 404];
      const markers = list(params.mustNotContain).filter(Boolean);
      const problems: string[] = [];
      for (const p of probes) {
        if (!denied.includes(p.status)) problems.push(`${as}: ${p.method} ${p.path} -> HTTP ${p.status}, expected ${denied.join('/')}`);
        const body = text(p.body);
        for (const m of markers) if (body.includes(m)) problems.push(`${as}: ${p.method} ${p.path} response contains "${m}"`);
      }
      if ('before' in (obs as object) && canonicalJson(before ?? null) !== canonicalJson(after ?? null)) problems.push(`${as}: protected state changed during the probes`);
      return problems.length
        ? { ok: false, message: problems.slice(0, 5).join('; ') + (problems.length > 5 ? ` (+${problems.length - 5} more)` : ''), details: problems }
        : { ok: true, message: `${probes.length} request(s) as ${as} denied${markers.length ? ', no owner data returned' : ''}${'before' in (obs as object) ? ', state unchanged' : ''}` };
    },
    mutants: [
      {
        id: 'access-granted',
        description: 'The first probe succeeds (HTTP 200) instead of being denied',
        mutate: (obs) => {
          const a = obs as AccessObservation;
          if (!a.probes[0]) return undefined;
          a.probes[0].status = 200;
          return a;
        },
      },
      {
        id: 'owner-data-returned',
        description: 'The first probe response contains the first mustNotContain value',
        mutate: (obs, params) => {
          const a = obs as AccessObservation;
          const m = list(params.mustNotContain).find(Boolean);
          if (!a.probes[0] || !m) return undefined;
          a.probes[0].body = `${text(a.probes[0].body)} ${m}`;
          return a;
        },
      },
      {
        id: 'state-changed',
        description: 'The protected state differs after the probes',
        mutate: (obs) => {
          const a = obs as AccessObservation;
          if (!('before' in a)) return undefined;
          a.after = { changed: true, previous: a.after ?? null };
          return a;
        },
      },
    ],
  };
}
