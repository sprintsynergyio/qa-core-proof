# Changelog

## 0.4.0 (2026-12-07)

- ShopProof: `shop.subscription-consistent` (one bill per period, at the plan price or a stated proration, and no bill after cancel) and `shop.partial-refund` (returned goods and the recorded remainder).
- FinProof: `fin.fx-rounding` (integer rate, ISO 4217 exponents, stated rounding) and `fin.chargeback-consistent` (unique dispute ids, open and lost within the capture, a won dispute not still outstanding).
- InsProof (`--pack ins`): `ins.premium-consistent`, `ins.claim-consistent`, `ins.payout-matches-claim`. Recorded amounts only. Not an insurance regulatory assessment.
- CareProof is no longer experimental. `care.fhir-bundle-scoped` checks that a FHIR Patient search stays inside the caller's records. `care.access-audited` can read a FHIR AuditEvent Bundle through `state:` mapping. Synthetic patients only. Not a HIPAA assessment and not a clinical FHIR conformance check.
- Docs: quick start, what each check proves, a worked scenario per pack, and the 2026-12-07 demo gate (4 clean PASS runs, 25 of 25 planted bugs caught by the expected check).
- Tests for a failed reset, CLI `--runs`, unknown `--pack`, `--allow-refused`, `--no-faults`, fault-injection errors and redaction.

Not a compliance assessment (PCI DSS, HIPAA, DORA, the EU AI Act or similar). A PASS means the checked problems were not seen in N runs.

## 0.3.0 (2026-11-30)

- State joins (`join:` in a `state:` mapping): combine data from several GETs (for example products plus order lines, or orders plus payments) without an adapter endpoint. Modes `many`, `one`, `sum` and `count`, with `unwind`, `where` and composite keys. Ambiguous or incomplete joins make the check REFUSED.
- State mapping field option `negate: true` flips the sign of a number after `minor:` conversion, for apps that report discounts as negative amounts (Spree 6). A non-number is REFUSED.

## 0.2.0 (2026-11-30)

- State field mapping (`state:` in proof.yaml): per state source, pick, rename fields and values, wrap/unwrap lists, list-to-map and map-to-list, split one record into several (debit and credit legs), and decimal-to-minor-unit conversion with a stated rounding rule (exact, half-up, half-even, floor, ceil, truncate) and ISO 4217 currency exponents. Lets checks read apps with other field names without a shim.
- State mapping `items:` maps each item of a nested list (for example a payment's `refunds`).
- Fix: `fin.refund-within-capture` passed when refund or payment amounts were missing or not integers (an unmapped field read as NaN). It now fails with a pointer to `state:` mapping.
- Fix: a `state:` mapping keyed with `{{vars}}` (e.g. `/payments/{{pid}}`) was never applied, because check params arrive already resolved. Keys are now resolved before matching.
- Identities (`identities:` and `as:` on steps): named callers with their own headers, for multi-user and agent scenarios.
- Exec steps (`exec:`): run a local command, such as an AI agent that drives the app, as a scenario step. Runs in the proof.yaml directory with `PROOF_BASE_URL` and `PROOF_RUN`; its JSON output can be saved to variables.
- FinProof: `fin.no-cross-account-access` (critical).
- ShopProof: `shop.tax-consistent` (critical) and `shop.agent-no-pay-without-confirmation` (critical). `shop.coupon-rules` now takes `couponsMapPath` like other path params.
- CareProof (`--pack care`), experimental: `care.no-cross-patient-access`, `care.no-patient-data-in-logs`, `care.access-audited`. Synthetic data only; not a HIPAA assessment.
- Every new check ships mutants and must detect them to PASS. Schema errors inside `oneOf` fields now name the actual problem.
- Dev: `npm test` builds first, so a fresh clone passes; a test keeps the version and the README Action pin in step.

Not a compliance assessment (PCI DSS, HIPAA, DORA, the EU AI Act or similar). A PASS means the checked problems were not seen in N runs.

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
