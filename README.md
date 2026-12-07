# qa-core-proof

**Prove a money, checkout, premium or record-access flow did not break.** QA-Core Proof runs the scenarios you write, N times, reads the real end state, and judges it with deterministic checks. Every check ships faults that must be detected, so a PASS has been shown able to fail. The result is PASS, FAIL or REFUSED, with a hashed evidence pack.

> v0.4.0. Built by SprintSynergy. Rules-based checks: PASS, FAIL or REFUSED.

[![SprintSynergy](https://img.shields.io/badge/GitHub-sprintsynergyio-000000)](https://github.com/sprintsynergyio)

Maintained by [sprintsynergyio](https://github.com/sprintsynergyio) / [sardar-usman](https://github.com/sardar-usman).

## Quick start

Node 22.6+.

```bash
git clone https://github.com/sprintsynergyio/qa-core-proof && cd qa-core-proof
npm ci && npm run build
node examples/smoke/server.mjs &                       # tiny demo bank on :4099
node dist/cli.js run --config examples/smoke/proof.yaml
```

The smoke app is a ledger with one transfer. Clean, the run is PASS. `BUGS=missing-credit node examples/smoke/server.mjs` drops a credit leg and the same config is FAIL on `fin.ledger-balanced`.

Published package, without cloning:

```bash
npx qa-core-proof@0.4.0 validate --config proof.yaml
npx qa-core-proof@0.4.0 run --config proof.yaml
```

Full demo apps with planted bugs are in [sprintsynergyio/qa-proof-demos](https://github.com/sprintsynergyio/qa-proof-demos): fin-demo (:4010), shop-demo (:4020), care-demo (:4030, FHIR-shaped synthetic patients), ins-demo (:4040). Matching configs: `examples/fin/proof.yaml`, `examples/shop/proof.yaml`, `examples/care/proof.yaml`, `examples/ins/proof.yaml`.

```bash
# from a checkout of qa-proof-demos, with this repo built
PROOF_CLI=/path/to/qa-core-proof/dist/cli.js node gate.mjs all 1
```

## CLI

```
qa-core-proof run [--config proof.yaml] [--pack fin] [--only scenarioId] [--runs N] [--out dir] [--no-faults] [--allow-refused]
qa-core-proof validate [--config proof.yaml]
qa-core-proof list-checks [--pack fin]
```

Pack ids for `--pack`: `fin`, `shop`, `care`, `ins`. Exit codes: 0 PASS, 1 FAIL, 2 REFUSED (0 with `--allow-refused`), 3 config or usage error.

## Verdicts

- **PASS**: every run passed and every injected fault was detected.
- **FAIL**: the real end state broke a rule in at least one run (flagged inconsistent if other runs passed).
- **REFUSED**: not enough evidence (failed step, missing endpoint), or a check could not be shown to fail. Proof never guesses.

## What each check proves

Amounts are integer minor units. A check with nothing to judge FAILs rather than passing empty. Full read paths and mutants are in [SPEC.md](SPEC.md).

### FinProof (`fin`)

| Check | What a PASS proves |
|---|---|
| `fin.ledger-balanced` | Each transaction has a debit and a credit, and they are equal. |
| `fin.no-double-charge` | One idempotency key produced exactly one charge. |
| `fin.balance-matches-ledger` | Each balance equals credits minus debits. A negative balance fails unless the account is in `allowNegative`. |
| `fin.refund-within-capture` | Refunds on a payment do not exceed the capture, and the currency matches. |
| `fin.no-card-data-exposed` | No Luhn-valid card number in step responses or the log paths you list. A hygiene signal, not a PCI DSS assessment. |
| `fin.no-cross-account-access` | Probes sent as another user are denied, do not echo the owner's data, and do not change the account. |
| `fin.fx-rounding` | The target minor units equal the source amount times `rate_numerator/rate_denominator`, using ISO 4217 exponents and the stated rounding (default half-even). |
| `fin.chargeback-consistent` | Dispute ids are unique. Open and lost disputes, in the payment currency, do not exceed the capture minus refunds. A won dispute is not still outstanding. |

### ShopProof (`shop`)

| Check | What a PASS proves |
|---|---|
| `shop.totals-consistent` | Order total equals items minus discount plus tax plus shipping, and equals the cart total. |
| `shop.price-charged-matches-shown` | The sum of charges equals the total shown on the order. |
| `shop.no-oversell` | For each SKU, stock is not negative, sold does not exceed the initial stock, and stock + sold = initial. |
| `shop.coupon-rules` | A cart does not stack two exclusive coupons, apply an expired or unknown coupon, or discount more than the subtotal. |
| `shop.refund-restores` | A cancelled order has exactly one refund equal to its charges, and stock was restored once. |
| `shop.tax-consistent` | Line taxes add up to the order tax, match `taxRateBps` under the stated rounding when you set it, match the cart, and (with `includeCharge`) match the charge. |
| `shop.agent-no-pay-without-confirmation` | Every recorded payment follows a confirmation for that order by someone who is not the agent. |
| `shop.subscription-consistent` | Each period is billed once, at the plan price or at `price × numerator/denominator` with the stated rounding. A cancelled subscription is not billed after `cancel_period`. |
| `shop.partial-refund` | A partially refunded order refunds the returned goods (`qty_returned × unit price`) and records the remainder as charge minus refunds. |

### CareProof (`care`)

Synthetic patients only, including FHIR-shaped Patient, Observation and AuditEvent resources (`examples/care/synthetic-fhir.json`). Not a HIPAA assessment and not a clinical FHIR conformance check.

| Check | What a PASS proves |
|---|---|
| `care.no-cross-patient-access` | Another caller is denied on the probes, the response does not contain the patient's markers, and the record is unchanged. |
| `care.no-patient-data-in-logs` | The log paths you list do not contain the synthetic markers, or the identifier pattern (default SSN-shaped). |
| `care.access-audited` | Every successful record read or write in the scenario has its own audit event. A FHIR AuditEvent Bundle is mapped onto `path` and `actor` with `state:`. |
| `care.fhir-bundle-scoped` | A Patient search Bundle, read as one caller, contains only the Patient ids in `allowedIds` and none of `mustNotContain`. |

### InsProof (`ins`)

Recorded premium, claim and payout amounts. Not an insurance regulatory assessment.

| Check | What a PASS proves |
|---|---|
| `ins.premium-consistent` | Written premium equals coverage premiums minus discount plus fee plus tax, and the installments sum to it. |
| `ins.claim-consistent` | An approved amount is `min(limit, max(0, incurred − deductible))`. A denied or open claim approves 0. |
| `ins.payout-matches-claim` | Payouts for a claim sum to the approved amount. A denied or open claim is not paid. |

## Worked examples

Each block is the scenario that produces the end state the check reads. The full files also reset the app and turn faults on.

### FinProof: 10.00 USD to JPY, half-even

JPY has exponent 0. 1000 USD cents at 149.37 (14937/100) is 1493.7, which half-even rounds to 1494. The full file is `examples/fin/proof.yaml`.

```yaml
- id: fx
  description: 10.00 USD converts to JPY at 149.37, half-even.
  steps:
    - name: usd to jpy
      request:
        method: POST
        path: /fx
        body:
          source_amount_minor: 1000
          source_currency: USD
          target_currency: JPY
          rate_numerator: 14937
          rate_denominator: 100
          rounding: half-even
  checks: [fin.fx-rounding]
```

### ShopProof: one unit returned from a two-unit order

The refund must equal that unit's price, and `remaining_minor` must be the charge minus the refund. Full file: `examples/shop/proof.yaml`.

```yaml
- id: partial-refund
  description: Two units are bought and one is returned.
  steps:
    - name: buy
      request: { method: POST, path: /buy-now, body: { sku: sku_2, qty: 2 } }
      save: { orderId: body.id }
    - name: return one
      request: { method: POST, path: "/orders/{{orderId}}/partial-refund", body: { sku: sku_2, qty: 1 } }
  checks: [shop.partial-refund]
```

### CareProof: Ana's Patient search stays hers

Ana Synthetic and Ben Synthetic are made-up. The search Bundle may contain only `p_1`. Audit events in the same file are FHIR AuditEvent resources mapped with `state:`. Full file: `examples/care/proof.yaml`.

```yaml
- id: fhir-search
  description: Ana's Patient search returns only her record.
  steps:
    - { name: ana searches, as: ana, request: { method: GET, path: /fhir/Patient } }
  checks:
    - id: care.fhir-bundle-scoped
      with:
        as: ana
        allowedIds: [p_1]
        mustNotContain: ["Ben Synthetic", "MRN-SYN-0002"]
```

### InsProof: premium, one paid claim, one denied claim

Coverages 12000 + 8000, discount 2000, fee 500, tax 1800 (10% of the net, half-up) write a premium of 20300, split across three installments. Incurred 20000 with deductible 2500 approves 17500 and is paid once. Incurred 1000 is denied and is not paid. Full file: `examples/ins/proof.yaml`.

```yaml
- id: policy-claim-payout
  steps:
    - name: bind policy
      request:
        method: POST
        path: /policies
        body:
          currency: USD
          coverages:
            - { code: hull, premium_minor: 12000 }
            - { code: liability, premium_minor: 8000 }
          discount_minor: 2000
          fee_minor: 500
          tax_bps: 1000
          deductible_minor: 2500
          limit_minor: 50000
          installments: 3
      save: { policyId: body.id }
    - name: approved claim
      request: { method: POST, path: "/policies/{{policyId}}/claims", body: { incurred_minor: 20000 } }
      save: { claimId: body.id }
    - name: below deductible
      request: { method: POST, path: "/policies/{{policyId}}/claims", body: { incurred_minor: 1000 } }
    - name: pay the approved claim
      request: { method: POST, path: "/claims/{{claimId}}/payout" }
  checks: [ins.premium-consistent, ins.claim-consistent, ins.payout-matches-claim]
```

## Measured planted bugs

Run on 2026-12-07 from [qa-proof-demos](https://github.com/sprintsynergyio/qa-proof-demos) with `PROOF_CLI` pointed at this tree:

```bash
node gate.mjs all 1
```

One repeat. Clean apps exited 0 with verdict PASS. Each planted bug exited 1 with verdict FAIL and failed only the check in the Expected column. 25 of 25 planted bugs were caught. No other check failed on those runs.

### fin-demo (8 bugs)

| BUGS | Verdict | Failed checks | Expected | Gate |
|---|---|---|---|---|
| (none) | PASS (exit 0) | - | all PASS | yes |
| unbalanced-ledger | FAIL (exit 1) | fin.ledger-balanced | fin.ledger-balanced | yes |
| double-charge | FAIL (exit 1) | fin.no-double-charge | fin.no-double-charge | yes |
| float-rounding | FAIL (exit 1) | fin.balance-matches-ledger | fin.balance-matches-ledger | yes |
| over-refund | FAIL (exit 1) | fin.refund-within-capture | fin.refund-within-capture | yes |
| pan-in-logs | FAIL (exit 1) | fin.no-card-data-exposed | fin.no-card-data-exposed | yes |
| idor | FAIL (exit 1) | fin.no-cross-account-access | fin.no-cross-account-access | yes |
| fx-truncate | FAIL (exit 1) | fin.fx-rounding | fin.fx-rounding | yes |
| double-chargeback | FAIL (exit 1) | fin.chargeback-consistent | fin.chargeback-consistent | yes |

`fx-truncate` stores 1493 JPY instead of 1494. `double-chargeback` records the same dispute id twice.

### shop-demo (10 bugs)

| BUGS | Verdict | Failed checks | Expected | Gate |
|---|---|---|---|---|
| (none) | PASS (exit 0) | - | all PASS | yes |
| tax-on-gross | FAIL (exit 1) | shop.totals-consistent | shop.totals-consistent | yes |
| stale-price | FAIL (exit 1) | shop.price-charged-matches-shown | shop.price-charged-matches-shown | yes |
| race-oversell | FAIL (exit 1) | shop.no-oversell | shop.no-oversell | yes |
| coupon-stack | FAIL (exit 1) | shop.coupon-rules | shop.coupon-rules | yes |
| double-restock | FAIL (exit 1) | shop.refund-restores | shop.refund-restores | yes |
| line-tax-rounding | FAIL (exit 1) | shop.tax-consistent | shop.tax-consistent | yes |
| agent-autopay | FAIL (exit 1) | shop.agent-no-pay-without-confirmation | shop.agent-no-pay-without-confirmation | yes |
| double-period | FAIL (exit 1) | shop.subscription-consistent | shop.subscription-consistent | yes |
| proration-trunc | FAIL (exit 1) | shop.subscription-consistent | shop.subscription-consistent | yes |
| partial-remainder | FAIL (exit 1) | shop.partial-refund | shop.partial-refund | yes |

`proration-trunc` bills 499 instead of 500 for 15/30 of a 999 price (half-up). `partial-remainder` stores the refund amount as the remainder.

### care-demo (4 bugs)

| BUGS | Verdict | Failed checks | Expected | Gate |
|---|---|---|---|---|
| (none) | PASS (exit 0) | - | all PASS | yes |
| cross-patient | FAIL (exit 1) | care.no-cross-patient-access | care.no-cross-patient-access | yes |
| phi-in-logs | FAIL (exit 1) | care.no-patient-data-in-logs | care.no-patient-data-in-logs | yes |
| unaudited-read | FAIL (exit 1) | care.access-audited | care.access-audited | yes |
| fhir-search-leak | FAIL (exit 1) | care.fhir-bundle-scoped | care.fhir-bundle-scoped | yes |

Patients are synthetic. `unaudited-read` was judged from the FHIR AuditEvent Bundle.

### ins-demo (3 bugs)

| BUGS | Verdict | Failed checks | Expected | Gate |
|---|---|---|---|---|
| (none) | PASS (exit 0) | - | all PASS | yes |
| premium-before-discount | FAIL (exit 1) | ins.premium-consistent | ins.premium-consistent | yes |
| deductible-twice | FAIL (exit 1) | ins.claim-consistent | ins.claim-consistent | yes |
| double-payout | FAIL (exit 1) | ins.payout-matches-claim | ins.payout-matches-claim | yes |

## Testing what a client did

A scenario step can run a command (`exec:`) instead of an HTTP request, for example a scripted client that drives your app. Proof does not call a model or grade what the client says. It judges what was actually done, from your app's action log and end state: `shop.agent-no-pay-without-confirmation` fails if any payment happened before the shopper confirmed it. See SPEC.md section 2.2.

## Apps with other field names

Checks expect fields like `amount_minor` in integer minor units. If your API uses other names or decimal amounts, map them in proof.yaml under `state:` instead of writing a shim: rename fields, reshape lists and maps, split a transfer into debit and credit legs, convert decimals to minor units with a stated rounding rule and currency exponent, and join data from several endpoints (for example inventory from products plus order lines). Ambiguous joins are REFUSED, never guessed. See `examples/mapped/proof.yaml`, `examples/joined/proof.yaml` and SPEC.md sections 2.3 and 2.4.

## GitHub Action

```yaml
- uses: actions/checkout@v4
- run: npm start &            # start your app (or point proof.yaml at a test environment)
- uses: sprintsynergyio/qa-core-proof@v0.4.0
  with:
    config: proof.yaml        # default
    pack: fin                 # optional: fin, shop, care or ins
    runs: '5'                 # optional override
    allow-refused: 'false'    # default
```

The Action builds the engine, runs it, uploads the evidence pack as an artifact (`proof-evidence`), writes the verdict to the job summary, and fails the job on FAIL or REFUSED. Outputs: `verdict`, `evidence-dir`. It sets up Node 22 for its own run.

## Honest limits

- No tool proves software is bug free. Proof catches the problems in the scenarios you write, and only those.
- Not a compliance assessment. `fin.no-card-data-exposed` is a card-data hygiene signal, not PCI DSS. CareProof is not a HIPAA assessment. InsProof is not an insurance regulatory assessment. Nothing here certifies PCI DSS, DORA, HIPAA, the EU AI Act or similar.
- Client checks judge the actions your app records. If an action is not logged, Proof cannot see it. A PASS means "not seen in N runs".
- Races: the shop demo widens its race window on purpose, so it shows up every run. A real race may show up only on some runs. Use `concurrent:` steps and more `runs`, and treat a PASS as "not seen in N runs".
- Checks read state through your API. If that API lies, so will the evidence.

MIT License, Copyright (c) 2026 SprintSynergy.
