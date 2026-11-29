#!/usr/bin/env node
import { realpathSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { ConfigError, loadConfig } from './config.js';
import { writeEvidence } from './evidence.js';
import { BUILTIN_PACKS, resolvePacks } from './packs/index.js';
import { runProof } from './runner.js';
import { HttpTarget } from './target.js';
import { TOOL_NAME, TOOL_VERSION } from './version.js';

export const EXIT = { PASS: 0, FAIL: 1, REFUSED: 2, CONFIG: 3 } as const;

const HELP = `${TOOL_NAME} ${TOOL_VERSION}

Usage:
  ${TOOL_NAME} run [--config proof.yaml] [--pack fin] [--only scenarioId] [--runs N] [--out dir] [--no-faults] [--allow-refused]
  ${TOOL_NAME} validate [--config proof.yaml]
  ${TOOL_NAME} list-checks [--pack fin]
  ${TOOL_NAME} --version | --help

Exit codes: 0 PASS, 1 FAIL, 2 REFUSED (0 with --allow-refused), 3 config or usage error.`;

export async function main(argv: string[], out: (s: string) => void = (s) => process.stdout.write(s + '\n')): Promise<number> {
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        config: { type: 'string', short: 'c', default: 'proof.yaml' },
        pack: { type: 'string', multiple: true },
        only: { type: 'string', multiple: true },
        runs: { type: 'string' },
        out: { type: 'string' },
        'no-faults': { type: 'boolean', default: false },
        'allow-refused': { type: 'boolean', default: false },
        version: { type: 'boolean', short: 'v' },
        help: { type: 'boolean', short: 'h' },
      },
    });
  } catch (e) {
    out(`Error: ${(e as Error).message}\n\n${HELP}`);
    return EXIT.CONFIG;
  }
  const { values, positionals } = parsed;
  if (values.version) return out(TOOL_VERSION), EXIT.PASS;
  const cmd = positionals[0];
  if (values.help || !cmd) return out(HELP), cmd || values.help ? EXIT.PASS : EXIT.CONFIG;

  if (cmd === 'list-checks') {
    const packs = values.pack?.length ? resolvePacks(values.pack) : BUILTIN_PACKS;
    for (const p of packs) {
      out(`${p.id}: ${p.title}`);
      for (const c of p.checks) out(`  ${c.id} [${c.severity}] ${c.title}`);
      if (!p.checks.length) out('  (no checks yet)');
    }
    return EXIT.PASS;
  }
  if (cmd !== 'run' && cmd !== 'validate') return out(`Unknown command "${cmd}".\n\n${HELP}`), EXIT.CONFIG;

  try {
    const { config, text } = await loadConfig(values.config!);
    if (cmd === 'validate') return out(`OK: ${config.scenarios.length} scenario(s), packs: ${config.packs.join(', ') || '(none)'}`), EXIT.PASS;
    if (values.runs !== undefined) {
      const n = Number(values.runs);
      if (!Number.isInteger(n) || n < 1 || n > 50) throw new ConfigError(['--runs must be an integer 1-50']);
      config.runs = n;
      for (const s of config.scenarios) s.runs = undefined;
    }
    if (values['no-faults']) config.faults = false;
    const packIds = values.pack?.length ? values.pack : config.packs;
    const packs = resolvePacks(packIds);
    const result = await runProof({ config, configText: text, target: new HttpTarget(config.target), packs, onlyPacks: values.pack?.length ? values.pack : undefined, onlyScenarios: values.only?.length ? values.only : undefined, log: out, configDir: dirname(resolve(values.config!)) });
    const ev = await writeEvidence(result, values.out ?? config.evidence.outDir);
    const s = result.summary;
    out(`\nVerdict: ${s.verdict} (PASS ${s.pass}, FAIL ${s.fail}, REFUSED ${s.refused})`);
    out(`Evidence: ${ev.dir} (sha256 ${ev.evidenceHash})`);
    if (s.verdict === 'FAIL') return EXIT.FAIL;
    if (s.verdict === 'REFUSED') return values['allow-refused'] ? EXIT.PASS : EXIT.REFUSED;
    return EXIT.PASS;
  } catch (e) {
    out(`Error: ${(e as Error).message}`);
    return EXIT.CONFIG;
  }
}

// Run when executed directly or through the npm bin symlink (npx, node_modules/.bin, global install).
function isMainModule(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return realpathSync(entry) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}
if (isMainModule()) main(process.argv.slice(2)).then((code) => process.exit(code));
