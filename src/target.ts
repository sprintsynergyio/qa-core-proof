import type { HttpResponse, RequestSpec, Target, TargetSpec } from './types.js';
import { applyEnv } from './util.js';

export type FetchLike = (url: string, init: { method: string; headers: Record<string, string>; body?: string; signal?: AbortSignal }) => Promise<{
  status: number;
  text(): Promise<string>;
}>;

/** HTTP target. Header values may use ${ENV}; they are resolved at request time and never stored. */
export class HttpTarget implements Target {
  constructor(
    private readonly spec: TargetSpec,
    private readonly fetchImpl: FetchLike = fetch as unknown as FetchLike,
    private readonly env: NodeJS.ProcessEnv = process.env,
  ) {}

  async request(req: RequestSpec): Promise<HttpResponse> {
    const headers: Record<string, string> = {};
    for (const [k, v] of Object.entries({ ...(this.spec.headers ?? {}), ...(req.headers ?? {}) })) headers[k] = applyEnv(v, this.env);
    let body: string | undefined;
    if (req.body !== undefined) {
      body = typeof req.body === 'string' ? req.body : JSON.stringify(req.body);
      if (!Object.keys(headers).some((h) => h.toLowerCase() === 'content-type')) headers['content-type'] = 'application/json';
    }
    const res = await this.fetchImpl(this.spec.baseUrl + req.path, {
      method: req.method,
      headers,
      body,
      signal: AbortSignal.timeout(this.spec.timeoutMs ?? 10000),
    });
    const text = await res.text();
    let parsed: unknown = text;
    if (text) {
      try {
        parsed = JSON.parse(text);
      } catch {
        parsed = text;
      }
    } else parsed = null;
    return { status: res.status, body: parsed };
  }
}
