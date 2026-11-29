import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { ProofResult } from './types.js';
import { canonicalJson, redact, sha256 } from './util.js';

export interface EvidencePack {
  dir: string;
  files: { name: string; sha256: string }[];
  evidenceHash: string;
}

const MAX_BODY = 10_000;

function trimBodies(result: ProofResult): ProofResult {
  const copy = JSON.parse(JSON.stringify(result)) as ProofResult;
  for (const s of copy.scenarios)
    for (const r of s.runs)
      for (const st of r.steps) {
        const text = typeof st.body === 'string' ? st.body : JSON.stringify(st.body);
        if (text && text.length > MAX_BODY) st.body = `${text.slice(0, MAX_BODY)}... [truncated, ${text.length} chars, sha256 ${sha256(text)}]`;
      }
  return copy;
}

export function renderMarkdown(r: ProofResult, evidenceHash: string): string {
  const lines = [
    `# QA-Core Proof report: ${r.project}`,
    '',
    `**Verdict: ${r.summary.verdict}** (PASS ${r.summary.pass}, FAIL ${r.summary.fail}, REFUSED ${r.summary.refused})`,
    '',
    `- Tool: ${r.tool.name} ${r.tool.version}`,
    `- Started: ${r.startedAt}, finished: ${r.finishedAt}`,
    `- Runs per scenario: ${r.runsPerScenario}; fault injection: ${r.faultsEnabled ? 'on' : 'off'}`,
    `- Packs: ${r.packs.join(', ') || '(none)'}`,
    `- Config sha256: \`${r.configHash}\``,
    `- Git commit: ${r.gitSha ? `\`${r.gitSha}\`` : 'n/a'}`,
    `- Evidence sha256: \`${evidenceHash}\``,
    '',
  ];
  for (const s of r.scenarios) {
    lines.push(`## Scenario: ${s.id}`, '');
    if (s.description) lines.push(s.description, '');
    lines.push('| Verdict | Check | Severity | Reason |', '|---|---|---|---|');
    for (const c of s.checks) lines.push(`| ${c.verdict} | ${c.checkId} | ${c.severity} | ${c.reason.replace(/\|/g, '\\|')} |`);
    lines.push('');
    for (const c of s.checks) {
      if (!c.faults.length) continue;
      lines.push(`<details><summary>Faults injected for ${c.checkId}</summary>`, '');
      for (const f of c.faults) lines.push(`- ${f.applicable ? (f.killed ? 'detected' : 'NOT detected') : 'n/a'}: ${f.mutantId}: ${f.description}`);
      lines.push('', '</details>', '');
    }
  }
  lines.push('PASS means every run passed and every injected fault was detected. REFUSED means there was not enough evidence, or the check could not be shown to fail. No tool proves software is bug free.');
  return lines.join('\n') + '\n';
}

const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);

export function renderHtml(r: ProofResult, evidenceHash: string): string {
  const color = { PASS: '#1a7f37', FAIL: '#cf222e', REFUSED: '#9a6700' } as const;
  const rows = r.scenarios
    .flatMap((s) => s.checks.map((c) => `<tr><td style="color:${color[c.verdict]};font-weight:600">${c.verdict}</td><td>${esc(s.id)}</td><td>${esc(c.checkId)}</td><td>${c.severity}</td><td>${esc(c.reason)}</td></tr>`))
    .join('\n');
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>QA-Core Proof: ${esc(r.project)}</title>
<style>body{font-family:system-ui,sans-serif;max-width:1100px;margin:2rem auto;padding:0 1rem}table{border-collapse:collapse;width:100%}td,th{border:1px solid #ddd;padding:.4rem;text-align:left;vertical-align:top}code{font-size:.85em}</style></head>
<body><h1>QA-Core Proof: ${esc(r.project)}</h1>
<p><strong style="color:${color[r.summary.verdict]}">Verdict: ${r.summary.verdict}</strong> &middot; PASS ${r.summary.pass} &middot; FAIL ${r.summary.fail} &middot; REFUSED ${r.summary.refused}</p>
<p>Runs per scenario: ${r.runsPerScenario} &middot; Fault injection: ${r.faultsEnabled ? 'on' : 'off'} &middot; ${esc(r.tool.name)} ${esc(r.tool.version)}<br>
Config sha256 <code>${r.configHash}</code><br>Evidence sha256 <code>${evidenceHash}</code></p>
<table><thead><tr><th>Verdict</th><th>Scenario</th><th>Check</th><th>Severity</th><th>Reason</th></tr></thead><tbody>
${rows}
</tbody></table>
<p>Full details, every run and every injected fault are in evidence.json. No tool proves software is bug free.</p></body></html>
`;
}

/** Write evidence.json, report.md, report.html and manifest.json (sha256 of every file). */
export async function writeEvidence(result: ProofResult, outDir: string): Promise<EvidencePack> {
  const safe = redact(trimBodies(result)) as ProofResult;
  const stamp = result.startedAt.replace(/[:.]/g, '-');
  const evidenceJson = JSON.stringify(safe, null, 2) + '\n';
  const evidenceHash = sha256(canonicalJson(safe));
  const dir = join(outDir, `${stamp}-${evidenceHash.slice(0, 8)}`);
  await mkdir(dir, { recursive: true });
  const contents: Record<string, string> = {
    'evidence.json': evidenceJson,
    'report.md': renderMarkdown(safe, evidenceHash),
    'report.html': renderHtml(safe, evidenceHash),
  };
  const files: EvidencePack['files'] = [];
  for (const [name, text] of Object.entries(contents)) {
    await writeFile(join(dir, name), text);
    files.push({ name, sha256: sha256(text) });
  }
  const manifest = { tool: result.tool, evidenceHash, files };
  await writeFile(join(dir, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
  return { dir, files, evidenceHash };
}
