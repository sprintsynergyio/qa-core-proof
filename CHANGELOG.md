# Changelog

## 0.1.1 (2026-11-30)

- Fix: the CLI printed nothing and did nothing when run through the npm bin (`npx qa-core-proof`, `node_modules/.bin`, global install). It now runs whether started directly or through the bin symlink. Added a regression test.
- Docs: README updated for the public release; the Action example is pinned to a tag; npm keywords added.

## 0.1.0 (2026-11-29)

First release of QA-Core Proof by SprintSynergy.

- Engine: `proof.yaml` config with JSON Schema validation, repeated runs with reset, concurrent steps, `--only`, state-fetch helpers.
- Fault injection: every check must be shown to fail on a planted fault, or the verdict is REFUSED.
- Verdicts: PASS, FAIL (flagged inconsistent when only some runs fail) and REFUSED, with exit codes 0, 1, 2 and 3.
- Evidence pack: `evidence.json`, `report.md`, `report.html` and a sha256 `manifest.json`, with secrets redacted and card numbers masked.
- FinProof pack (`--pack fin`): ledger balanced, no double charge, balance matches ledger, refund within capture, no card data exposed.
- ShopProof pack (`--pack shop`): totals consistent, price charged matches shown, no oversell, coupon rules, refund restores.
- GitHub Action (`action.yml`) with evidence artifact upload and job summary.

Not a compliance assessment (PCI DSS, DORA or similar). A PASS means the checked problems were not seen in N runs.
