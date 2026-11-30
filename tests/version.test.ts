import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { TOOL_VERSION } from '../src/version.js';

describe('version', () => {
  it('TOOL_VERSION matches package.json, and the README pins the Action to it', () => {
    const pkg = JSON.parse(readFileSync('package.json', 'utf8')) as { version: string };
    expect(TOOL_VERSION).toBe(pkg.version);
    expect(readFileSync('README.md', 'utf8')).toContain(`sprintsynergyio/qa-core-proof@v${pkg.version}`);
  });
});
