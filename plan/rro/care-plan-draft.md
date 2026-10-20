# Care plan draft generation (P-W11-2)

Internal. Fulfils framework section 12 step 6 (Care Plan Created, RRO-specific intervention
plan) and the "7 Care plan creation" diagram: the AI prepares, the lead decides.

## What it is

`POST /profiles/:profileId/care-plan/draft` (ai-content) reads the evidence, writes a DRAFT
version through a new HMAC route in user-provider, and records the generation. It never
approves, never makes tasks, never shows the owner anything.

```
clinician --JWT--> ai-content --HMAC--> user-provider
   (care_plan:write)   provider-access (membership + role)
                       draft-state (409 before spending)
                       rro-state (confirmed stage)
                       read: latest domain classification, report_sections, intake
                       generate (rules | bedrock -> rules)
                       POST /internal/profiles/:id/care-plan/draft  -> care_plan_versions (draft, generation)
                       care_plan_drafts_log row, PHI audit row
lead --PUT--> edit draft (generation kept)  --approve--> tasks created (V-W11-1) --> owner sees it
```

## Evidence and the refusal rule

- Domain evidence = the LATEST `rro_classifications` row of contract `domain-1`. The route does
  not classify: that would be an unrequested model spend. Run the classification first.
- No row, a stored refusal, or no domain with a score -> **422 `INSUFFICIENT_DATA`**. We refuse
  rather than invent a plan. Staleness is not checked (a classification older than the newest
  confirmed reading is used as is; the lead sees `sourceIds` and can re-classify and ask again).
- Report sections: types suggestion, next_step, flag; newest per type and marker; a marker
  section counts only when the profile has a CONFIRMED reading for that marker; report-wide
  sections (no marker) count as they are. Report-wide text was written from proposed and
  confirmed values together; the confirmed gate is exact only for marker-level sections.
- Stage = the lead-confirmed `rro_state.current_state`; null is allowed (stage-neutral title).
- Intake: symptoms, goals, conditions go to a model prompt (inside `<patient_data>`); medications
  go as a COUNT only. The rules drafter uses none of the intake text directly.

## Providers

| `RRO_AI_PROVIDER` | Behaviour |
|---|---|
| `rules` | `rules-generator.ts` + `templates.ts`: per domain status, highest score first, capped at 14. reverse/acute = all lines of the domain; restore = the rebuilding lines; optimise = none (maintenance set when nothing needs work). A flag section of attention/critical severity adds "repeat the flagged blood tests". Version `care-plan-rules-1`. |
| `bedrock` | Sonnet (`BEDROCK_MODEL_ID_RRO`), temperature 0, prompt `care-plan-draft-2`, JSON `{title, summary, items}`, parsed and validated; any unusable answer -> rules draft with `fallbackFrom: bedrock` and `fallbackReason` in the response, the version `generation`, and the log. Metered as purpose `care_plan_draft`. NO mock fallback (the legacy BedrockService mock path is not used). The paid path was never run in this build. |

## Prescription: the AI writes none

- Item categories from a generator: `nutrition | training | lifestyle | monitoring` only.
- The service appends ONE placeholder: key `prescription_clinician_placeholder`, label
  "Prescription — to be written by the lead clinician", category `prescription`,
  `clinician_to_complete: true`, no instructions. The validator accepts that exact item only when
  assembling the final list; a generator that emits any `prescription` item is rejected.
- `validator.ts` rejects, in every item (not just prescription): dose + unit (mg, mcg, iu,
  units...), tablet/capsule/pill counts, dosing words, ~60 drug and supplement names,
  diagnosis / cure / "stop your medicines" wording. A list cannot be complete; the dose patterns
  are the main net and a clinician reviews every draft.
- `carePlanItemSchema` gained optional `clinician_to_complete`. Approval of a version holding
  one is refused (409 `CARE_PLAN_CLINICIAN_ITEMS_PENDING`) so the placeholder can neither reach
  the patient nor become a task. The lead replaces it with a real line or deletes it.

## Storage

- user-provider migration 0009: nullable jsonb `care_plan_versions.generation`
  (`{provider, model, promptVersion, sourceIds, generatedAt, fallbackFrom?, fallbackReason?}`).
  Staff and admins see it in the version view; the owner never does. Edits keep it.
- Creates the plan when none is open, else version n+1 when the latest is approved, else
  409 `CARE_PLAN_DRAFT_EXISTS`. Per-profile row lock (same as create plan).
- `care_team_audit` action `care_plan_draft_generated`, membership = the requesting member.
- ai-content migration 0016: `care_plan_drafts_log` (append-only by trigger, in
  `enforce-append-only.sql`). Written after the store attempt, also when storing failed
  (`plan_version_id` null), because a paid generation must stay traceable.

## Access

| Caller | Result |
|---|---|
| no / bad token | 401 |
| token without `care_plan:write` (owner, patient, custom roles) | 403 |
| admin | 403 (not a clinician) |
| provider, no membership (including booking-only) | 404 |
| active member, role nutrition/coach/ancillary | 403 |
| lead / doctor / physiotherapist with active membership | 201 |
| unknown / deactivated profile | 404 |

Permission reused: `care_plan:write` (providers already hold it, owners do not). No seed change.
`requestedByAuthId` is the JWT sub, not a users.id: ai-content holds no users.id, user-provider
resolves it and re-checks the membership and role (defence in depth).

## Tests

- `test/care-plan-draft.test.ts` (45): templates vs validator, rules drafter, prescription and
  medication validator, prompt, parser, bedrock drafter at the SDK boundary.
- `test/care-plan-draft.e2e.ts` (108): full flow on real routes and logins, DB cross-checks
  (version items, generation, audit, log, PHI), nothing approved, no tasks, owner cannot see,
  409, approve blocked by placeholder, edit, approve, tasks, owner sees, next draft = v2, the
  negative matrix, rate limit.
- `test/care-plan-draft-fallback.e2e.ts`: service in-process, real SDK client at a dead port
  (unreachable -> rules fallback recorded, metering row), refusals before any model call. Zero stub.

## Only a paid run can verify

Not verifiable without a real Sonnet call (to be added to `real-pipeline.e2e.ts` later):

- persistence of model provenance for a model draft: `generation.model`, `care_plan_drafts_log.model_id`
  and `prompt_version` = `care-plan-draft-2`, provider `bedrock`, and the `ai_usage` row (`ok`,
  tokens, cost) for purpose `care_plan_draft`;
- a real Sonnet draft end to end: valid JSON, accepted by the validator without fallback, no
  medication or prescription content, sensible items for the evidence.

The parser, validator and prompt are covered by unit tests with hand-written reply strings.

## Known limits / next

- Item categories are free text in `carePlanItemSchema` (no enum): kept additive.
- Staleness of the classification versus newer readings is not checked.
- Template wording is a starting point for the lead; Vijay should review the text before a pilot.
- Not run: the model path against real Bedrock (paid, not part of this card).
