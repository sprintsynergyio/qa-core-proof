import { execFileSync } from 'node:child_process';
import { mkdtempSync, symlinkSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { TOOL_VERSION } from '../src/version.js';

// Regression: 0.1.0 printed nothing when run through the npm bin symlink (npx qa-core-proof).
describe('CLI through a bin symlink', () => {
  it.skipIf(process.platform === 'win32')('prints the version via a symlink like node_modules/.bin', () => {
    const dir = mkdtempSync(join(tmpdir(), 'qcp-bin-'));
    try {
      const link = join(dir, 'qa-core-proof');
      symlinkSync(resolve('dist/cli.js'), link);
      const out = execFileSync(process.execPath, [link, '--version'], { encoding: 'utf8' });
      expect(out).toContain(TOOL_VERSION);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
