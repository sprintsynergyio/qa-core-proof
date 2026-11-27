# QA-Core Proof: specification (v0.1)

QA-Core Proof runs business scenarios against your app, reads the real end state, and judges it with deterministic checks from industry packs. Every PASS has been shown to be able to fail. No tool proves software is bug free; Proof catches costly, industry-specific bugs (money, checkout) before release, with evidence.

## 1. Concepts
- **Target**: the system under test. v0.1: HTTP API (`baseUrl`, headers, optional `reset` request). v0.2: web UI and AI-agent targets.
- **Scenario**: ordered HTTP steps (e.g. pay, then retry the same payment), plus the checks to apply after the steps.
- **Run**: one execution of a scenario. Each scenario runs N times (`runs`, default 3). `target.reset` is called before every run so each run starts from the same state.
- **Check**: `observe()` reads the real end state from the target (never trusting the app's own success message). `assert()` is a pure function over that observation.
- **Fault injection**: each check ships mutants that corrupt a copy of a real, passing observation (e.g. add a duplicate ledger entry). `assert()` must fail on every applicable mutant. A check that cannot be shown to fail cannot PASS.
- **Pack**: a named set of checks: `fin` (FinProof), `shop` (ShopProof).

## 2. proof.yaml
```yaml
version: 1                    # required
project: fin-demo             # required
target:
  baseUrl: http://localhost:4010
  headers: { authorization: "Bearer ${TOKEN}" }   # ${ENV} resolved at request time; never written to evidence
  reset: { method: POST, path: /__reset }         # optional, before every run
  timeoutMs: 10000                                # optional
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
    checks:
      - fin.ledger-balanced              # short form
      - id: fin.no-double-charge         # long form with params
        with: { account: acc_1 }
evidence: { outDir: proof-evidence }
```
`{{var}}` is substituted in step paths, headers and bodies; `{{run}}` is the run number. A string that is exactly `{{var}}` keeps the variable's type. Validation reports every problem at once (exit code 3): first against the JSON Schema in `schema/proof.schema.json`, then semantic rules.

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
  observe(ctx: { target; vars; steps; params }): Promise<unknown>;  // throw InsufficientEvidence when data is missing
  assert(observation: unknown, params): { ok: boolean; message: string; details?: unknown };
  mutants: { id; description; mutate(observation, params): unknown | undefined }[];
}
interface Pack { id: string; title: string; checks: CheckDef[] }
```
Helpers: `fetchState(ctx, path, { pick, expect })` reads real state for `observe()` and throws `InsufficientEvidence` on non-2xx or missing data; `param(params, key, default)`; `mutateAt(id, description, dottedPath, edit)`.

## 6. CLI
```
qa-core-proof run [--config proof.yaml] [--pack fin] [--only scenarioId] [--runs N] [--out dir] [--no-faults] [--allow-refused]
qa-core-proof validate [--config proof.yaml]
qa-core-proof list-checks [--pack fin]
```

## 7. v0.1 checks
Each check reads state through a configurable endpoint (`with:` params) and ships at least one mutant.

### FinProof (`fin`)
| Id | What must hold | Example mutant |
|---|---|---|
| `fin.ledger-balanced` | For every transaction, debits = credits, in integer minor units; no orphan entries | drop one credit leg |
| `fin.no-double-charge` | Retrying a request with the same idempotency key creates exactly one charge and one ledger movement | duplicate the charge |
| `fin.balance-matches-ledger` | Each account balance equals the sum of its ledger entries; no negative balance unless overdraft is allowed | shift a balance by 1 minor unit |
| `fin.refund-within-capture` | Total refunds per payment never exceed the captured amount; currency matches | refund = capture + 1 |
| `fin.no-card-data-exposed` | No Luhn-valid card number appears in API responses, error bodies or exposed log endpoints (a PCI hygiene signal, not PCI certification) | insert a test PAN into a response |

### ShopProof (`shop`)
| Id | What must hold | Example mutant |
|---|---|---|
| `shop.totals-consistent` | order total = items - discounts + tax + shipping, in integer minor units, and equal to its cart total (reads `GET /orders`, `GET /carts`) | add 1 to the order total; shift the cart total |
| `shop.price-charged-matches-shown` | Sum of charges per order equals the order total shown at checkout (reads `GET /orders`, `GET /payments`) | charge 1 more |
| `shop.no-oversell` | stock >= 0, sold <= initial, stock + sold = initial per SKU (reads `GET /inventory`); pair with a `concurrent: N` step | oversell by one |
| `shop.coupon-rules` | No cart holds two exclusive, an expired or an unknown coupon; discount never exceeds subtotal (reads `GET /coupons`, `GET /carts`) | stack two exclusive coupons; discount > subtotal |
| `shop.refund-restores` | Each cancelled order has exactly one refund equal to its charges; stock + sold = initial (reads orders, payments, inventory) | duplicate the refund; restore stock twice |

## 8. Out of scope for v0.1
AI-agent targets, web UI targets, CareProof, and the dashboard (v0.2+). The GitHub Action lands Thu as part of v0.1.
