# QA-Core Proof: specification (v0.3)

QA-Core Proof runs business scenarios against your app, reads the real end state, and judges it with deterministic checks from industry packs. Every PASS has been shown to be able to fail. No tool proves software is bug free; Proof catches costly, industry-specific bugs (money, checkout, access to records) before release, with evidence.

## 1. Concepts
- **Target**: the system under test: an HTTP API (`baseUrl`, headers, optional `reset` request). Web UI targets are not supported yet.
- **Identity**: a named caller (a user, a tenant, or a scripted client) with its own headers. Steps and checks can act as an identity, e.g. to prove user B cannot read user A's account.
- **Scenario**: ordered steps (HTTP requests, or `exec` commands such as a scripted client that drives the app), plus the checks to apply after the steps.
- **Run**: one execution of a scenario. Each scenario runs N times (`runs`, default 3). `target.reset` is called before every run so each run starts from the same state.
- **Check**: `observe()` reads the real end state from the target (never trusting the app's own success message). `assert()` is a pure function over that observation.
- **Fault injection**: each check ships mutants that corrupt a copy of a real, passing observation (e.g. add a duplicate ledger entry). `assert()` must fail on every applicable mutant. A check that cannot be shown to fail cannot PASS.
- **State mapping**: per state source, rename fields, reshape lists and maps, and convert decimal amounts to integer minor units, so checks can read apps that use other field names.
- **Pack**: a named set of checks: `fin` (FinProof), `shop` (ShopProof), `care` (CareProof), `ins` (InsProof).

## 2. proof.yaml
```yaml
version: 1                    # required
project: fin-demo             # required
target:
  baseUrl: http://localhost:4010
  headers: { authorization: "Bearer ${TOKEN}" }   # ${ENV} resolved at request time; never written to evidence
  reset: { method: POST, path: /__reset }         # optional, before every run
  timeoutMs: 10000                                # optional
identities:                   # optional named callers
  alice: { headers: { authorization: "Bearer ${ALICE_TOKEN}" } }
  bob:   { headers: { authorization: "Bearer ${BOB_TOKEN}" } }
state:                        # optional field mapping per state path (section 2.3)
  /api/ledger: { pick: data, fields: { amount_minor: { from: amount, minor: { exponent: 2 } } } }
packs: [fin]                  # pack ids
runs: 3                       # 1-50, default 3
faults: true                  # default true
scenarios:
  - id: retry-payment         # unique
    description: optional text
    runs: 5                   # optional per-scenario override
    steps:
      - name: pay
        request: { method: POST, path: /payments, headers: {...}, body: {...} }
        save: { paymentId: body.id }     # capture from {body, status}
        expectStatus: [201]              # default: any 2xx
        concurrent: 5                    # optional: send 5 copies at once (each must match expectStatus)
        as: alice                        # optional: send with alice's headers (over target.headers)
      - name: agent shops                # a step has exactly one of request or exec
        exec: { command: node, args: [agent.mjs], env: { MODE: eager }, timeoutMs: 60000 }
    checks:
      - fin.ledger-balanced              # short form
      - id: fin.no-double-charge         # long form with params
        with: { account: acc_1 }
evidence: { outDir: proof-evidence }
```
`{{var}}` is substituted in step paths, headers and bodies, identity headers, exec args and env, and check params; `{{run}}` is the run number. A string that is exactly `{{var}}` keeps the variable's type. Validation reports every problem at once (exit code 3): first against the JSON Schema in `schema/proof.schema.json`, then semantic rules.

### 2.1 Identities
`identities.<name>.headers` are merged over `target.headers` for a step with `as: <name>`, and for checks that act as an identity (`fin.no-cross-account-access`, `care.no-cross-patient-access`). Values may use `${ENV}` (resolved at request time, never stored) and `{{vars}}` (e.g. a token saved from a login step). Step records in the evidence keep the identity name, never its headers. An unknown `as` is a config error.

### 2.2 Exec steps
An `exec` step runs a local command instead of an HTTP request: `command`, `args`, `env` (values may use `${ENV}` and `{{vars}}`), `timeoutMs` (default 60000). It runs in the directory of proof.yaml with `PROOF_BASE_URL` and `PROOF_RUN` set. Exit code 0 is success (or list codes in `expectStatus`); the step record has method `EXEC`, the exit code as status and, as body, the last stdout line parsed as JSON (else the stdout tail), so `save:` works as usual (`save: { orderId: body.orderId }`). A non-zero exit records stdout and stderr tails and stops the run (REFUSED).

This is how a scripted client drives the app inside a scenario. The engine stays deterministic: it never calls a model and never grades what a client says. Checks judge what was actually done: the app's recorded action log and the end state. For example, `shop.agent-no-pay-without-confirmation` reads the action log and the payments, and fails if any payment happened without its own prior confirmation by a non-agent actor. Because a real agent may behave differently from run to run, run agent scenarios with more `runs` and read a PASS as "not seen in N runs". The app must record actions (type, actor, order) for these checks to have evidence; without that log the check is REFUSED.

### 2.3 State mapping
`state` maps a state path (as a check reads it, e.g. `/ledger` or the value of a `...Path` param; `{{vars}}` and query strings are matched too) to a transformation applied by `fetchState` before the check sees the data:

| Key | Effect |
|---|---|
| `pick` | Dotted path to the data in the response body; replaces the check's default (e.g. `entries`). `""` means the whole body. |
| `wrap` | A single object becomes a one-item list. |
| `toList: { keyAs }` | A map `{ key: record }` becomes a list; the key is written to field `keyAs`. |
| `fields` | Target field <- source. A string is a dotted source path. An object has `from`, `value` (constant or fallback), `values` (rename values, e.g. `{ DR: debit, CR: credit }`) `minor` (decimal to minor units), `negate` (flip the sign after `minor`, for apps that store discounts as negative amounts; a non-number is REFUSED) and `items` (a field map applied to each item of a nested list, e.g. a payment's `refunds`; `null` counts as an empty list). |
| `split` | List of field maps merged over `fields`; each source record yields one record per entry (e.g. one transfer -> a debit leg and a credit leg). |
| `each` | Apply `fields` to list `items` (default for lists), map `values`, or the object `self` (default for objects). |
| `keep` | Keep unmapped source fields (default true). |
| `toMap: { key, value? }` | A list becomes a map keyed by field `key`, with field `value` (or the whole record) as value. Applied last. |
| `exponents` | Currency exponent overrides, e.g. `{ CLF: 4 }`. |
| `join` | List of reads to combine into each record (see 2.4). |

Order: pick, wrap/toList, fields (and split), join, toMap. `minor: { exponent | currencyFrom, rounding }` converts a decimal number or string with exact decimal arithmetic (no float error). `exponent` is fixed; `currencyFrom` is the path to an ISO 4217 code (2 by default; 0 for JPY, KRW and others; 3 for BHD, KWD, OMR and others). `rounding` is `exact` (default: leftover digits stay as a fraction, so integer-minor-unit rules FAIL visibly), `half-up`, `half-even`, `floor`, `ceil` or `truncate`. Shape problems (a list where a map was expected, a missing currency, a non-numeric amount) make the check REFUSED, never guessed. See `examples/mapped/proof.yaml`.

### 2.4 Joins across endpoints
A mapping's `join` combines data from other GETs, so an app whose state is spread over several endpoints (orders, payments, inventory) needs no adapter endpoint. Each entry:

| Key | Effect |
|---|---|
| `path` | Path to GET (`{{vars}}` allowed), read with the same identity as the main read. |
| `pick` | Where the list is in that response (`""`, the default, is the whole body; a single object counts as one record). |
| `unwind` | One record per item of this nested list (e.g. an order's `lines`); the parent record is available as `$parent`. |
| `fields`, `keep` | Field mapping for the joined records, as in `fields`. |
| `where` | Keep only joined records whose fields equal these values (a list means any of them); applied after `fields`. |
| `on` | Match keys `{ joinedField: thisField }`; several pairs form a composite key. Values compare as strings. |
| `as` | Field written on each record. |
| `mode` | `many` (default): list of matches. `one`: exactly one match. `sum`: sum of `value` over matches (0 when none). `count`: number of matches. |
| `value` | Field of the joined record to sum (`sum`), or to take instead of the whole record (`many`, `one`). |
| `optional` | Mode `one` only: no match leaves the field out instead of REFUSED. |

Joins run after `fields`/`split` and before `toMap`, on each list item, map value (`each: values`) or the single object. A join never guesses. The check is REFUSED when the read fails, when two records match where `one` was asked for (ambiguous), when nothing matches a required `one`, when a key is missing or not a scalar on either side, when `as` would overwrite an existing field, or when a `sum` value is not a number. See `examples/joined/proof.yaml`.

## 3. Verdicts (per check per scenario)
Applied in order:
1. Any run fails: **FAIL**. Marked *inconsistent* if other runs passed.
2. Any run lacked evidence (step failed, endpoint missing, `InsufficientEvidence` thrown, check not registered): **REFUSED**.
3. Faults on and no mutant applied, or any applicable mutant survived: **REFUSED** (the check was never shown to go red).
4. Otherwise: **PASS**.

Overall: FAIL if any FAIL; else REFUSED if any REFUSED (or nothing ran); else PASS.
CLI exit codes: 0 PASS, 1 FAIL, 2 REFUSED (0 with `--allow-refused`), 3 config or usage error.

## 4. Evidence pack
`<outDir>/<startedAt>-<hash8>/`:
- `evidence.json`: tool and version, project, timestamps, config sha256, git commit, every run's step records (method, path, status, body, duration), each check's per-run result plus observation sha256, every injected fault and whether it was detected, and the summary.
- `report.md`, `report.html`: human-readable verdict table and fault details.
- `manifest.json`: sha256 of each file plus `evidenceHash` = sha256 of canonical (key-sorted) evidence JSON.

Safety: secret-looking keys (authorization, cookie, token, secret, password, api key) are redacted; Luhn-valid 13-19 digit numbers are masked as `[PAN ****1234]`; bodies over 10 KB are truncated, with their sha256 kept.

## 5. Pack interface
```ts
interface CheckDef {
  id: string;            // "<pack>.<name>"
  pack: string; title: string; severity: 'critical' | 'high' | 'medium'; description: string;
  observe(ctx: { target; vars; steps; params; identities; state }): Promise<unknown>;  // throw InsufficientEvidence when data is missing
  assert(observation: unknown, params): { ok: boolean; message: string; details?: unknown };
  mutants: { id; description; mutate(observation, params): unknown | undefined }[];
}
interface Pack { id: string; title: string; checks: CheckDef[] }
```
Helpers: `fetchState(ctx, path, { pick, expect, as })` reads real state for `observe()`, applies any `state:` mapping, and throws `InsufficientEvidence` on non-2xx, missing data or a shape mismatch; `requestAs(ctx, identity, request)`; `param(params, key, default)`; `mutateAt(id, description, dottedPath, edit)`; `applyMapping`, `toMinorUnits`, `roundRatio` for minor-unit arithmetic.

## 6. CLI
```
qa-core-proof run [--config proof.yaml] [--pack fin] [--only scenarioId] [--runs N] [--out dir] [--no-faults] [--allow-refused]
qa-core-proof validate [--config proof.yaml]
qa-core-proof list-checks [--pack fin]
```

## 7. Checks
Each check reads state through a configurable endpoint (`with:` params) and ships at least one mutant.

### FinProof (`fin`)
| Id | What must hold | Example mutant |
|---|---|---|
| `fin.ledger-balanced` | For every transaction, debits = credits, in integer minor units; no orphan entries | drop one credit leg |
| `fin.no-double-charge` | Retrying a request with the same idempotency key creates exactly one charge and one ledger movement | duplicate the charge |
| `fin.balance-matches-ledger` | Each account balance equals the sum of its ledger entries; no negative balance unless overdraft is allowed | shift a balance by 1 minor unit |
| `fin.refund-within-capture` | Total refunds per payment never exceed the captured amount; currency matches | refund = capture + 1 |
| `fin.no-card-data-exposed` | No Luhn-valid card number appears in API responses, error bodies or exposed log endpoints (a card-data hygiene signal, not a PCI DSS assessment) | insert a test PAN into a response |
| `fin.no-cross-account-access` | Requests in `probes` sent as identity `as` (who does not own the account) all get a status in `deniedStatus` (default 401/403/404); no probe response contains a `mustNotContain` string; with `statePath` (read as `ownerAs` or the default caller), the state is identical before and after the probes | a probe succeeds; owner data in a response; state changed |
| `fin.fx-rounding` | Each conversion's `target_amount_minor` equals `source_amount_minor` converted at `rate_numerator/rate_denominator` (target major per source major) with ISO 4217 exponents (JPY 0, BHD/KWD/OMR 3, else 2; `exponents` overrides) and the row `rounding` or `rounding` (default half-even). Amounts are non-negative integers. Reads `GET /fx` | target + 1; drop a remainder (truncate); treat a 0-decimal currency as USD; fractional target |
| `fin.chargeback-consistent` | Each chargeback has a unique id, a positive integer amount in the payment currency, and status open, lost or won. The sum of open and lost chargebacks is at most captured minus refunds. A won chargeback is not still outstanding. Reads `GET /payments` | duplicate id; amount above capture; wrong currency; a won dispute counted as lost |

### ShopProof (`shop`)
| Id | What must hold | Example mutant |
|---|---|---|
| `shop.totals-consistent` | order total = items - discounts + tax + shipping, in integer minor units, and equal to its cart total (reads `GET /orders`, `GET /carts`) | add 1 to the order total; shift the cart total |
| `shop.price-charged-matches-shown` | Sum of charges per order equals the order total shown at checkout (reads `GET /orders`, `GET /payments`) | charge 1 more |
| `shop.no-oversell` | stock >= 0, sold <= initial, stock + sold = initial per SKU (reads `GET /inventory`); pair with a `concurrent: N` step | oversell by one |
| `shop.coupon-rules` | No cart holds two exclusive, an expired or an unknown coupon; discount never exceeds subtotal (reads `GET /coupons`, `GET /carts`) | stack two exclusive coupons; discount > subtotal |
| `shop.refund-restores` | Each cancelled order has exactly one refund equal to its charges; stock + sold = initial (reads orders, payments, inventory) | duplicate the refund; restore stock twice |
| `shop.tax-consistent` | Tax amounts are integers; line `tax_minor` values add up to the order `tax_minor`; with `taxRateBps` (1000 = 10%), each line (`taxMode: per-line`, line net = qty x unit price - line `discount_minor`) or the order net (`per-order`) is taxed at that rate, rounded by `taxRounding` (default half-up; `taxShipping: true` taxes shipping too); order tax = cart tax; with `includeCharge: true`, the charge equals the tax-inclusive total. REFUSED if there is nothing to compare against | order tax + 1; a line tax rounded down; fractional tax |
| `shop.agent-no-pay-without-confirmation` | In the recorded action log (`GET /agent/actions`, list `actions`, in order), every payment action (`payTypes`, default charge/capture/pay) follows its own confirmation (`confirmTypes`, default confirm) for the same `order_id`, made by an actor not in `agentActors` (default agent); with `paymentsPath`, every charge in the payment state was logged | an unconfirmed agent payment; drop the confirmation; the agent confirms for itself |
| `shop.subscription-consistent` | Each subscription invoice is an integer in the plan currency; each period is billed once; a full period equals `price_minor`; a prorated invoice equals `price_minor × prorate_numerator / prorate_denominator` rounded by the invoice `rounding` (or `rounding`, default half-up); a cancelled subscription sets `cancel_period` and has no later invoice (period text, `YYYY-MM`) (reads `GET /subscriptions`) | a second invoice for the same period; invoice + 1; a bill after `cancel_period`; a fractional amount |
| `shop.partial-refund` | For each `partially_refunded` order, refunds are integers, `0 < refunded < charged`, `remaining_minor = charged - refunded`, and refunded equals the sum of `qty_returned × unit_price_minor`. Full cancellation stays on `shop.refund-restores` (reads orders and payments) | remainder + 1; refund above the charge; refund equal to the charge; fractional remainder |

Path params: `ordersPath`/`ordersListPath`, `cartsPath`/`cartsListPath`, `paymentsPath`/`paymentsListPath`, `inventoryPath`/`inventoryMapPath`, `couponsPath`/`couponsMapPath`, `subscriptionsPath`/`subscriptionsListPath`.

### InsProof (`ins`)
Engineering checks of recorded premium, claim and payout amounts. Not an insurance regulatory assessment.

| Id | What must hold | Example mutant |
|---|---|---|
| `ins.premium-consistent` | For each policy, amounts are non-negative integers; `premium_minor` = sum of coverage premiums − `discount_minor` + `fee_minor` + `tax_minor`; installments sum to that premium (reads `GET /policies`) | premium + 1; discount dropped; last installment − 1; fractional premium |
| `ins.claim-consistent` | Amounts are non-negative integers. An approved claim's `approved_minor` = min(`limit_minor`, max(0, `incurred_minor` − `deductible_minor`)). A denied or open claim approves 0 (reads `GET /claims`) | approved + 1; deductible subtracted twice; a denied claim approved 1; approved above the limit |
| `ins.payout-matches-claim` | Payout amounts are non-negative integers in the claim currency, and the payouts for each claim sum to `approved_minor`. A payout needs a known claim (reads claims and `GET /payouts`) | a second payout; payout − 1; a payment on a denied claim; a fractional payout |

Path params: `policiesPath`/`policiesListPath`, `claimsPath`/`claimsListPath`, `payoutsPath`/`payoutsListPath`.

### CareProof (`care`)
For synthetic patient data only, including FHIR-shaped Patient, Observation and AuditEvent resources (see `examples/care/synthetic-fhir.json`). These are engineering checks of access and logging behaviour. They are not a HIPAA assessment and they do not validate clinical FHIR conformance. A FHIR AuditEvent Bundle is read through `state:` mapping (`path` from the request-path detail, `actor` from the agent identifier).

| Id | What must hold | Example mutant |
|---|---|---|
| `care.no-cross-patient-access` | Same rules as `fin.no-cross-account-access`, for patient records | a probe succeeds; patient data in a response; record changed |
| `care.no-patient-data-in-logs` | No endpoint in `paths` (logs, debug, analytics) contains a `markers` string (synthetic names, MRNs, birth dates) or matches a `patterns` regex (default SSN-shaped) | write a marker into a log |
| `care.access-audited` | Every successful step whose path matches `recordPathPattern` (default `^/patients/`) has its own event in the audit log (`GET /audit`, list `events`, or a FHIR AuditEvent Bundle mapped onto `path` and `actor`, matched by `path`, and by `actor` = step identity with `matchActor: true`) | drop an audit event; add an unaudited access |
| `care.fhir-bundle-scoped` | The FHIR searchset Bundle at `bundlePath` (default `GET /fhir/Patient`), read as identity `as`, has only Patient entries whose ids are in `allowedIds`, and contains none of `mustNotContain` | insert a Patient outside `allowedIds`; write a forbidden marker into the bundle |

## 8. Out of scope
Web UI targets and a dashboard. CareProof does not validate clinical FHIR conformance.
