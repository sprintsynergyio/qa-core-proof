# qa-core-proof

**Prove your fintech or shop app did not break money or checkout.** QA-Core Proof runs business scenarios against your app N times, reads the real end state, judges it with deterministic checks, and proves every check can fail. The result is PASS, FAIL or REFUSED, with a hashed evidence pack.

> v0.3.0. Built by SprintSynergy, an AI-based QA automation company: AI testing agents plus our QA team.

[![Follow on X](https://img.shields.io/badge/X-@sprintsynergyhq-000000)](https://x.com/sprintsynergyhq)

Daily notes on Playwright testing and AI-written test suites: [@sprintsynergyhq](https://x.com/sprintsynergyhq)

## Quick start
```bash
git clone https://github.com/sprintsynergyio/qa-core-proof && cd qa-core-proof
npm ci && npm run build
node examples/smoke/server.mjs &                       # tiny demo bank on :4099
node dist/cli.js run --config examples/smoke/proof.yaml
```
Or run the published package without cloning (Node 22.6+):
```bash
npx qa-core-proof@0.3.0 validate --config proof.yaml
npx qa-core-proof@0.3.0 run --config proof.yaml
```
Full demo apps with planted bugs (fin-demo, shop-demo, and care-demo, which is experimental) are in [sprintsynergyio/qa-proof-demos](https://github.com/sprintsynergyio/qa-proof-demos). Examples: `examples/fin/proof.yaml`, `examples/shop/proof.yaml`.

## CLI
```
qa-core-proof run [--config proof.yaml] [--pack fin] [--only scenarioId] [--runs N] [--out dir] [--no-faults] [--allow-refused]
qa-core-proof validate [--config proof.yaml]
qa-core-proof list-checks [--pack fin]
```
Pack ids for `--pack`: `fin`, `shop`, `care` (experimental). Exit codes: 0 PASS, 1 FAIL, 2 REFUSED (0 with `--allow-refused`), 3 config or usage error. Requires Node 22.6+.

## Verdicts
- **PASS**: every run passed and every injected fault was detected.
- **FAIL**: the real end state broke a rule in at least one run (flagged inconsistent if other runs passed).
- **REFUSED**: not enough evidence (failed step, missing endpoint), or a check could not be shown to fail. Proof never guesses.

## Packs
- **FinProof (`fin`)**: `fin.ledger-balanced`, `fin.no-double-charge`, `fin.balance-matches-ledger`, `fin.refund-within-capture`, `fin.no-card-data-exposed`, `fin.no-cross-account-access`.
- **ShopProof (`shop`)**: `shop.totals-consistent`, `shop.price-charged-matches-shown`, `shop.no-oversell`, `shop.coupon-rules`, `shop.refund-restores`, `shop.tax-consistent`, `shop.agent-no-pay-without-confirmation`.
- **CareProof (`care`), experimental**: `care.no-cross-patient-access`, `care.no-patient-data-in-logs`, `care.access-audited`. Synthetic patient data only.

## Testing what an AI agent did
A scenario step can run a command (`exec:`) instead of an HTTP request, for example an AI shopping agent that drives your app. Proof does not call an LLM or grade what the agent says. It judges what was actually done, from your app's action log and end state: `shop.agent-no-pay-without-confirmation` fails if any payment happened before the shopper confirmed it. See SPEC.md section 2.2.

## Apps with other field names
Checks expect fields like `amount_minor` in integer minor units. If your API uses other names or decimal amounts, map them in proof.yaml under `state:` instead of writing a shim: rename fields, reshape lists and maps, split a transfer into debit and credit legs, convert decimals to minor units with a stated rounding rule and currency exponent, and join data from several endpoints (for example inventory from products plus order lines). Ambiguous joins are REFUSED, never guessed. See `examples/mapped/proof.yaml`, `examples/joined/proof.yaml` and SPEC.md sections 2.3 and 2.4.

See [SPEC.md](SPEC.md) for the proof.yaml schema, verdict rules, evidence format and what each check reads.

## GitHub Action
```yaml
- uses: actions/checkout@v4
- run: npm start &            # start your app (or point proof.yaml at a test environment)
- uses: sprintsynergyio/qa-core-proof@v0.3.0
  with:
    config: proof.yaml        # default
    pack: fin                 # optional
    runs: '5'                 # optional override
    allow-refused: 'false'    # default
```
The Action builds the engine, runs it, uploads the evidence pack as an artifact (`proof-evidence`), writes the verdict to the job summary, and fails the job on FAIL or REFUSED. Outputs: `verdict`, `evidence-dir`. It sets up Node 22 for its own run.

## Honest limits
- No tool proves software is bug free. Proof catches costly, industry-specific bugs in the scenarios you write.
- Not a compliance assessment: `fin.no-card-data-exposed` is a card-data hygiene signal, not PCI DSS, and CareProof is not a HIPAA assessment. Nothing here certifies PCI DSS, DORA, HIPAA, the EU AI Act or similar.
- Agent checks judge the actions your app records. If an action is not logged, Proof cannot see it; agents can also behave differently from run to run, so a PASS means "not seen in N runs".
- Races: the demo apps widen their race windows on purpose, so they show up every run. Real races may only show up on some runs; use `concurrent:` steps and more `runs`, and treat a PASS as "not seen in N runs".
- Checks read state through your API. If that API lies, so will the evidence.

MIT License, Copyright (c) 2026 SprintSynergy.
