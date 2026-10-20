# Per-domain eval fixtures (P-W11-4)

The framework document's worked examples, as fixtures the deterministic engine must reproduce
exactly. A regression fails `bun test` (test plan 2, 5, 7.3; spec plan 13 section 6 "Evals").

- Fixtures: `apps/ai-content-service/test/fixtures/domain-eval/` (`types.ts`, `build.ts`, one file per group, `index.ts`)
- Core + `compareWithEngine`: `apps/ai-content-service/eval/domain-eval.ts`
- Runner: `bun run eval:domains` (from `apps/ai-content-service`): per-section table, exit 1 on mismatch
- Test: `apps/ai-content-service/test/domain-eval.test.ts`

## What "pinned" means

An expectation is pinned only if the document (or the test plan, cited) states it. `overall` is
always pinned. `domains` pins only the domains the document names; every other domain is "any".
`reviewRequired`, `redFlags`, `riskFlags` are pinned only where stated; omitted means "any".
Never copy the engine's output into an expectation. If the document is silent, leave it out.

## How to add a fixture

1. Pick the group file (gating, profile, indicators, red flags, transitions, other).
2. Give it a unique `id`, a `section`, and a `source` that starts with the section and quotes the
   document: `§7 "Overall Restore: ... one or more domains score 2."`.
3. Build the input with the helpers in `build.ts` (`at(domain, tier)`, `intake({...})`, `HBA1C`).
4. Pin only what the document says. Transitions: use `pair()` (before + after, `forward` or `backward`);
   the test asserts the direction both on the pinned values and on the engine.
5. Run `bun run eval:domains`. A failure names the case id and the section.
6. If the engine disagrees with the document, do NOT change the expectation. Set `knownGap: '<reason>'`
   and add the id to `KNOWN_GAP_ALLOWLIST` in the test (a new silent gap fails the build).
   A knownGap fixture that starts matching also fails: remove the mark.

## Comparing a model (P-W11-3)

`compareWithEngine(candidates)` takes `{ id, overall, domains? }[]` keyed by fixture id and returns
overall agreement %, per-domain agreement %, `meetsTarget` (overall >= 90%, test plan 7.3), and the
list of disagreements. A fixture with no candidate output counts as a disagreement.

## Known gaps (engine does not match the document)

| Fixture | Document | Engine |
|---|---|---|
| ind-sleep-apnoea-risk | §5 Sleep Reverse "sleep-apnoea risk" | vocabulary has "sleep apnoea"; the hyphen is not normalised |
| ind-gap-digestive-resilience | §3 Restore "reduced digestive resilience" | no keyword |
| ind-gap-inconsistent-habits | §3 Restore "inconsistent habits" | no keyword (only caller-supplied behaviour signals) |
| ind-gap-low-confidence-after-illness | §3 Restore "low confidence after illness" | no keyword |
| ind-gap-functional-independence | §3 Restore "loss of functional independence" | Katz < 6 scores 3 (Reverse); §5 also lists "significant functional decline" under Reverse |
| ind-gap-micronutrient-deficiency | §3 Restore "micronutrient deficiencies" | any "deficien" scores 3 (Reverse), per §5 "Deficiencies"; the document conflicts with itself |
| ind-gap-thyroid | §2 Reverse "poorly controlled thyroid disease" | no keyword; no domain named |
| ind-gap-pcos | §2 Reverse "PCOS with metabolic dysfunction" | no keyword |
| ind-gap-early-cognitive | §2 Reverse "early cognitive symptoms requiring evaluation" | "cognitive impairment/decline" only |
| ind-gap-inflammatory | §2 Reverse "active inflammation" / "inflammatory dysfunction" | no keyword; no domain named |

Not fixtured (document silent or engine config has no case): a non-critical domain at 3 (test plan 2.7;
all eight domains are critical in v1), and "minimum functional criteria" for Optimise (§7): with no
functional data the engine still suggests Optimise because unevidenced domains are excluded from gating.
