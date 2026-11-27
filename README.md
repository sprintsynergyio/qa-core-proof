# qa-core-proof

**Prove your fintech or shop app did not break money or checkout.** Run business scenarios N times, check the real end state, and prove every check can fail. Deterministic: PASS, FAIL or REFUSED, with a hashed evidence pack.

> Work in progress (v0.1, private). Built by SprintSynergy, an AI-based QA automation company: AI testing agents plus our QA team.

```bash
npm install && npm run build
node dist/cli.js validate --config examples/fin/proof.yaml
node dist/cli.js run --config examples/fin/proof.yaml --pack fin
node dist/cli.js run --config examples/shop/proof.yaml   # ShopProof, needs shop-demo on :4020
```

- PASS: every run passed and every injected fault was detected.
- FAIL: the real end state broke a rule (inconsistent failures are flagged).
- REFUSED: not enough evidence, or the check could not be shown to fail. Proof never guesses.

See [SPEC.md](SPEC.md) for the proof.yaml schema, verdict rules, evidence pack format and the FinProof/ShopProof checks. No tool proves software is bug free; this one catches costly, industry-specific bugs before release.

MIT License, Copyright (c) 2026 SprintSynergy.
