import { describe, expect, it } from 'vitest';
import { HttpTarget } from '../src/target.js';
import { main } from '../src/cli.js';

describe('HttpTarget', () => {
  it('resolves ${ENV} headers, sends JSON, parses JSON', async () => {
    let seen: { url: string; headers: Record<string, string>; body?: string } | undefined;
    const t = new HttpTarget(
      { baseUrl: 'http://x', headers: { authorization: 'Bearer ${TOKEN}' } },
      async (url, init) => ((seen = { url, headers: init.headers, body: init.body }), { status: 201, text: async () => '{"id":1}' }),
      { TOKEN: 'abc' },
    );
    const r = await t.request({ method: 'POST', path: '/t', body: { a: 1 } });
    expect(r).toEqual({ status: 201, body: { id: 1 } });
    expect(seen?.url).toBe('http://x/t');
    expect(seen?.headers.authorization).toBe('Bearer abc');
    expect(seen?.headers['content-type']).toBe('application/json');
  });
  it('fails clearly on a missing env var', async () => {
    const t = new HttpTarget({ baseUrl: 'http://x', headers: { a: '${NOPE}' } }, async () => ({ status: 200, text: async () => '' }), {});
    await expect(t.request({ method: 'GET', path: '/' })).rejects.toThrow(/NOPE is not set/);
  });
});

describe('cli', () => {
  it('prints version, help and lists packs', async () => {
    const lines: string[] = [];
    expect(await main(['--version'], (s) => lines.push(s))).toBe(0);
    expect(await main(['list-checks'], (s) => lines.push(s))).toBe(0);
    expect(lines.join('\n')).toContain('fin: FinProof');
    expect(await main(['bogus'], (s) => lines.push(s))).toBe(3);
    expect(await main(['validate', '--config', '/nonexistent.yaml'], (s) => lines.push(s))).toBe(3);
  });
});
