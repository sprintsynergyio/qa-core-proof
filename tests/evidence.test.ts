import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parseConfig } from '../src/config.js';
import { writeEvidence } from '../src/evidence.js';
import { runProof } from '../src/runner.js';
import { canonicalJson, findPans, maskPans, redact, sha256 } from '../src/util.js';
import { BASE_YAML, FakeBank, testPack } from './helpers.js';

describe('evidence pack', () => {
  it('writes files whose hashes match the manifest', async () => {
    const res = await runProof({ config: parseConfig(BASE_YAML), target: new FakeBank('overdraft'), packs: [testPack] });
    const dir = await mkdtemp(join(tmpdir(), 'proof-'));
    const ev = await writeEvidence(res, dir);
    const manifest = JSON.parse(await readFile(join(ev.dir, 'manifest.json'), 'utf8'));
    expect(manifest.files.map((f: { name: string }) => f.name).sort()).toEqual(['evidence.json', 'report.html', 'report.md']);
    for (const f of manifest.files) expect(sha256(await readFile(join(ev.dir, f.name), 'utf8'))).toBe(f.sha256);
    const evidence = JSON.parse(await readFile(join(ev.dir, 'evidence.json'), 'utf8'));
    expect(sha256(canonicalJson(evidence))).toBe(ev.evidenceHash);
    const md = await readFile(join(ev.dir, 'report.md'), 'utf8');
    expect(md).toContain('**Verdict: FAIL**');
    expect(md).toContain(ev.evidenceHash);
  });

  it('masks card numbers and redacts secrets', () => {
    expect(findPans('card 4111 1111 1111 1111 and 1234567890123')).toEqual(['4111111111111111']);
    expect(maskPans('pan=4111111111111111')).toBe('pan=[PAN ****1111]');
    expect(redact({ headers: { Authorization: 'Bearer x', ok: 'y' }, pan: 4111111111111111 })).toEqual({
      headers: { Authorization: '[REDACTED]', ok: 'y' },
      pan: '[PAN ****1111]',
    });
  });
});
