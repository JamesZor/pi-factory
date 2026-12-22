# T-04: Prevent stray critique metadata from blocking otherwise valid council ballots

**Blocked by:** None
**Owns:** `extensions/pi-factory/council.ts`, `extensions/pi-factory/engine.ts`, `extensions/pi-factory/types.ts`, `tests/slice2.test.ts`, `tests/v2-types.test.ts`

## Problem

Two otherwise complete council runs stopped at `NEEDS_YOU · parse_error` after every judge had returned a ranking. `parseCouncilBallot` treats a stray metadata key inside `critiques` as an unknown proposal label, so the engine never reaches synthesis. This has affected both Sonnet and Opus. Treat this as a ballot-format issue, not a provider-specific workaround.

### Reproduced against `32549c7`

| Judge | Labels | Stray entry in `critiques` | Explicit `ranking` | Run |
|---|---|---|---|---|
| Sonnet 5.5 | A–D | `"_note": "Ranking is D > A > B > C."` | `["D","A","B","C"]` | `20261219-201841-8456f5` |
| Opus 5.5 | A–C | `"_unused": ""` | `["C","A","B"]` | `20261222-093211-68c3f7` |

The lead replayed the original responses through the stock parser. Both fail with `unknown proposal label in critiques`. Removing only the indicated entry in memory makes each validate. In the second run, the two accepted votes tie A and C at 3–3. Including the recovered vote puts C ahead 5–4. **Do not silently discard a judge or infer their vote.**

Minimal synthetic repro (wrap each in a fenced `json` block):

```json
{"critiques":{"A":"a","B":"b","C":"c","D":"d","_note":"Ranking is D > A > B > C."},"ranking":["D","A","B","C"]}
```
```json
{"critiques":{"A":"a","B":"b","C":"c","_unused":""},"ranking":["C","A","B"]}
```

## Suggested bounded fix

- Clarify `councilCritiquePrompt`: `critiques` contains exactly the displayed proposal keys, with no placeholders, notes or metadata. The ranking belongs only in `ranking`.
- Consider narrow, observable recovery for the two proven harmless forms only: an empty `_unused` and a strictly recognized redundant `_note` whose complete permutation exactly matches the independent `ranking`. Require all existing structural, duplicate-key, critique-before-ranking and vote checks. Never accept arbitrary underscore keys or arbitrary note text, and never use metadata to create or change a vote. If not provably redundant, keep failing closed.
- Retain raw judge output unmodified. Surface any recovery with the affected seat/key in the run audit trail. Do not silently downgrade a failure, rewrite historical results, change scoring/anonymity, rerun the whole council or introduce extra provider calls.

## Acceptance Criteria

- [ ] Offline fixtures reproduce both incidents before the change. Accepted recoveries preserve critiques, explicit vote, agreements, traps and clashes; canonical and recovered ballots produce identical rankings and tie behavior.
- [ ] Unknown proposal labels and metadata, contradictory or ambiguous notes, nonempty `_unused`, duplicate keys/normalized labels, absent or empty required critiques, ranking-first, missing/duplicate/unknown ranking entries still fail closed. Do not strip text inside critique strings.
- [ ] Engine-level test with fake judges proves all votes count once, raw ballots remain available and recovery is visible. A genuine invalid ballot still halts before synthesis; ordinary ties and clashes still reach human review.
- [ ] Run focused tests and `timeout -k 5s 180s ./scripts/check.sh`. No paid calls or edits to previous run artifacts.

Start at `extensions/pi-factory/council.ts` (`councilCritiquePrompt`, `parseCouncilBallot`, `synthesizeCouncil`), `extensions/pi-factory/engine.ts` (critique handling) and `tests/slice2.test.ts`, `tests/v2-types.test.ts`. Separate runtime change; not part of the integration documentation PR.

## Done when
- [ ] `timeout -k 5s 90s node --import ./tests/_pi-loader.mjs --test tests/slice2.test.ts tests/v2-types.test.ts` and the full gate pass. Keep the fix model-independent and confined to Owns.
