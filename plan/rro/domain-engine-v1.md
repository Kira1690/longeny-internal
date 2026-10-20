# Domain scoring engine v1 (internal)

Card V-W11-6. Internal only; never migrates to the client repo. Spec: `prep/planning/13-rro-domain-level-framework.md` section 3. Tests: `prep/testing/week-11-rro-domain-tests.md` sections 2 and 3.

## Where it lives

| Piece | Path (under `apps/ai-content-service/`) |
|---|---|
| Pure engine `scoreDomains(evidence, config, rules)` | `src/services/rro/domain-engine/score-domains.ts` |
| Evidence rules, version `rules-1` | `src/services/rro/domain-engine/rules/rro-evidence-rules.v1.ts` |
| Text matcher (negation, family history) | `src/services/rro/domain-engine/text-match.ts` |
| Function (input C) scoring | `src/services/rro/domain-engine/functional.ts` |
| DB wrapper `classifyDomains`, `recordDomainClassification`, `classifyAndRecord` | `src/services/rro/domain-engine/classify.ts` |
| Route `POST /profiles/:profileId/rro/domain-classification` | `src/routes/rro-domain.routes.ts`, `src/controllers/rro-domain.controller.ts` |
| Result and input types | `packages/types/src/rro-domain-classification.ts` |
| Migration `0013_rro_classification_domain_scores` | adds `domain_scores jsonb`, `suggested_state rro_state_value`, `config_version`, `rules_version` to `rro_classifications` |
| Tests | `test/domain-engine.test.ts` (95 pure), `test/domain-engine.e2e.ts` (94, real HTTP + Postgres) |

## How it decides

1. Evidence per domain, each item scored 0-4: biomarkers (input A), conditions and medications (A), symptoms (B), functional measurements (C), caller-assessed behaviour signals (D; nothing produces these yet).
2. Domain score = the highest item, never an average. No scored item = `insufficient_data`, score null, excluded from gating.
3. Status: 0-1 optimise, 2 restore, 3 reverse, 4 acute.
4. Medication / comorbidity layer (config rule, today: 5+ distinct medications or 2+ distinct conditions): domains at score 1 are raised to 2 and `layer_raised` is added to `riskFlags`. It never creates a domain and never touches an insufficient one.
5. Red flags (the nine section 8 terms, config keywords, plus clinician-raised) and any score 4 force overall Reverse and `reviewRequired`. A red flag always means Reverse even if the config's gating list lacks the `red_flag` rule (safety invariant).
6. Otherwise the overall state is read from `config.gating` (data, not code): `overall_reverse_if`, then `overall_restore_if`, else Optimise. Critical flags come from `config.domains[d].critical`.
7. Nothing scored and no red flag: `overall.state = null`. The route stores this as a refusal (`refused_reason = insufficient_data`).

Biomarkers use only the benchmark tier the existing `benchmark()` engine returns for the reading. Only `confirmed`, current (not superseded), report-not-deleted readings feed it; per marker only the latest by `measured_at` counts (a newer reading with no tier is not replaced by an older one). A `marker_domain` row with `needs_review = true` feeds no score: the domain's basis records `excluded_marker` ("marker mapping awaiting clinical review"), and if that is the only evidence the domain is `insufficient_data`.

## PROPOSED rules (engineering's, awaiting clinical sign-off; also exported as `PROPOSED_RULES`)

Nothing below is in the client document. No laboratory thresholds exist anywhere.

| Rule | Value |
|---|---|
| Tier to score, PRIMARY domain | high 3, low 3, sub_optimal 1, optimal 0, above_optimal 0 |
| SECONDARY domain cap | 2 |
| Keyword vocabulary and scores | `KEYWORD_RULES` in the rules file (Reverse items 3, Restore items 2) |
| Fatigue / low energy placement | sleep_recovery (2; chronic or severe 3): section 5 gives it no domain |
| Drug names as evidence of the treated condition | diabetes drugs, statins, antihypertensives, SSRIs: 3 |
| Negation cues | no, never, denies, without, negative for, free of, absence of, no history of, ruled out, non-, ex-, former, quit, stopped ... (full list in `TEXT_RULES`) |
| Family-history cues | family history, father, mother, parents, sibling ... |
| Clauses | end at `, ; . : ( ) /` and at and / or / but / except; a term after a conjunction is judged alone (safety first: when unsure it flags) |
| "not" | deliberately not a cue ("not well controlled diabetes" counts) |
| Grip strength | Restore below 27 kg men / 16 kg women (EWGSOP2 probable sarcopenia); 16 kg when sex unknown (recorded in the basis); Reverse below 75% of that |
| Walking speed | Restore <= 0.8 m/s; Reverse <= 0.5 m/s |
| Six-minute walk | Restore < 350 m; Reverse < 250 m |
| 30-s chair stand | Restore < 8; Reverse < 4 (no age or sex adjustment) |
| Timed Up and Go | Restore >= 12 s; Reverse >= 20 s |
| Single-leg stand | Restore < 10 s (never Reverse) |
| Skeletal muscle index | Restore < 7.0 kg/m2 men / 5.5 women (5.5 unknown); assumes appendicular index |
| VO2 max (cardiovascular) | Restore < 30 men / 25 women mL/kg/min (25 unknown); never Reverse |
| Katz | < 6 gives 3; 6 with instrumental ADL false gives 2 |
| Passing a Restore cut-off | scores 1, never 0 (no claim of strength) |
| Function ceiling | 3 (4 is reserved for acute) |
| Skeletal muscle mass (kg) | not scored (needs height) |

Age is not used for function cut-offs. `ageYears` only reaches the benchmark engine.

## Known limits

- Free text cannot say whether a condition is controlled. "Diabetes" scores 3 even when treated and stable; the physician gate adjusts. Restore-by-control needs structured data (a later card).
- Score 4 is reachable only from an explicit caller-supplied behaviour signal; no v1 rule produces it.
- Clinician-raised red flags are accepted as engine input, but no table or route stores them yet (V-W12-5).
- Behaviour (input D) has no source yet (check-ins, wearable import).

## How to change a rule

Never edit `rules-1` once classifications reference it. Copy the rules file to `rro-evidence-rules.v2.ts`, change it, set `version: 'rules-2'`, and pass it to `scoreDomains` (the route and `classifyDomains` default to `RRO_EVIDENCE_RULES_V1`; switch the default in the same change). Gating, critical flags, the medication layer thresholds and red-flag keywords are config (`rro_domain_config`), versioned separately.

## What is not wired yet

- Physician gate: nothing reads `suggested_state` and writes `rro_state` or `rro_domain_state` (V-W11-7). The route and engine never write either.
- `GET /rro/:profileId/classification` (legacy) returns the latest `rro_classifications` row, so after this route is used it can return a domain row (`provider rules`, `contract_version domain-1`, `state null`). The legacy classifier is unchanged; the gate card must decide how the two are told apart.
- Sex and age are not held by ai-content, so the route passes no demographics: sex-specific benchmark rows answer `needs_demographics` (no tier, listed in `excludedReadings`) and function cut-offs use the conservative value.
- AI assessment compares against this engine (P-W11-3/4).
