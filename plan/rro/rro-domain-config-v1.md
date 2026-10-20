# RRO domain config v1 (internal)

Cards V-W10-7 (domain model + marker map), VG-W10-2 (scoring configuration), VG-W10-3 (medication layer, critical domains). Internal only; never migrates to the client repo.

Spec: `prep/planning/13-rro-domain-level-framework.md`. Source of the content: the client's RRO Classification Framework (2026-10-20), sections 5-8.

## What exists

| Piece | Where |
|---|---|
| Config type `RroDomainConfigV1` | `packages/types/src/rro-domain-config.ts` |
| Validator `parseRroDomainConfig` | `packages/validators/src/rro-domain-config.ts` |
| Config v1 values | `apps/ai-content-service/src/db/reference-data/rro-domain-config.v1.ts` |
| Marker -> domain map (every marker listed) | `apps/ai-content-service/src/db/reference-data/marker-domain.seed.json` |
| Tables `marker_domain`, `rro_domain_config`, enum `rro_domain` | migration `0011_rro_domain_config` |
| Loader `getActiveDomainConfig()` | `apps/ai-content-service/src/services/rro-domain-config.service.ts` |
| Seed (idempotent) | `bun run db:seed-rro-domain` in `apps/ai-content-service` |
| Tests | `test/rro-domain-config.test.ts` (unit), `test/marker-domain.e2e.ts` (real Postgres) |

Only one config row may be active (partial unique index). The seed activates v1 only when nothing else is active; re-running refreshes v1's body and never swaps a live config. Changing rules for real means a new version (v2), not an edit of v1, once classifications record it.

## Config content

From the document: eight domains with reverse / restore / optimise / acute indicator text (section 5), inputs A-D (section 6), scores 0-4 (section 7), gating (section 7: any critical domain at 3 or a red flag gives Reverse; any domain at 2 gives Restore; otherwise Optimise; never an average), nine red flags with action "clinical review required" (section 8). No numeric lab thresholds: those come from `biomarker_reference` tiers.

## PROPOSED items (not in the document; pending Vijay)

1. **Critical domains (F1):** all eight, since each has a clinical Reverse indicator in section 5. The document says "any critical domain" and never lists them.
2. **Observation period (F2):** 90 days (`observation_period_days`), matching the section 14 health-map column.
3. **Medication / comorbidity layer (VG-W10-3):** 5 or more regular medications, or 2 or more chronic comorbidities, raises a domain at score 1 to score 2 and records risk flag `layer_raised`. The document gives no number and says it is a layer, not a pillar: the layer never creates a domain (validator enforces `creates_domain: false`).
4. **Inputs per domain:** which of A-D feed each domain is ours; the document does not map them.
5. **Red-flag keywords:** the nine terms are the document's; the match vocabulary (for example `suicid`, `gi bleeding`) is ours.
6. **Acute forces Reverse:** a domain at 4 sends the overall status to Reverse and requires review (plan 13 section 3 item 3; the document says only "acute case").
7. **Non-critical domain at 3 gives Restore:** encoded as a gating rule; inert while all eight are critical.
8. **Red-flag handling (F3/F5):** flag and notify the lead; email and calendar now, SMS Week 12; no geographic routing, in-app messaging or calls in the MVP.
9. The document's "Accute" is spelled "Acute" in the config labels.

## Marker mapping

162 dictionary markers, 205 rows (a marker may inform two or three domains; exactly one is primary). Built from panel defaults plus explicit overrides, then written out in full. `needs_review` is set on 117 rows (86 primary) where the framework gives a marker no obvious home. The framework has no domains for kidney, blood counts, hormones, inflammation, toxins or tumour markers (no tumour markers are in the dictionary), so these were placed deliberately:

- Blood counts (hemogram, white-cell differential and absolutes, electrolytes, urine physical properties): **nutrition_lifestyle** as the catch-all (anaemia / deficiency / hydration).
- Kidney and urine sediment: **metabolic** (cardio-renal-metabolic grouping).
- Sex and adrenal hormones: **metabolic** (section 2 lists hormonal dysfunction and PCOS with metabolic dysfunction); cortisol axis: **sleep_recovery**.
- Toxins and heavy metals: **nutrition_lifestyle** (harmful exposures); lead, mercury, aluminium also **brain_mental**. Essential trace elements are plain nutrition_lifestyle.
- Platelet markers: **cardiovascular**. Pancreatic enzymes: **gut**. Arthritis markers (anti-CCP, ANA): **muscle_function**.

A clinician should confirm every row below (`SELECT * FROM marker_domain WHERE needs_review`).

## Rows needing clinician review

### Arthritis

- **muscle_function** (primary) — Autoimmune/inflammatory joint marker; no inflammation domain exists in the framework, so mapped to muscle_function (mobility, joint function). Markers: anti_ccp, anti_nuclear_antibodies.

### Cardiac Risk

- **nutrition_lifestyle** (secondary) — Raised by B-vitamin deficiency. Markers: homocysteine.
- **brain_mental** (secondary) — Linked to cognitive decline. Markers: homocysteine.
- **metabolic** (secondary) — Also the main systemic-inflammation marker; no inflammation domain, so metabolic as secondary. Markers: high_sensitivity_crp.

### Hemogram

- **nutrition_lifestyle** (primary) — Red-cell indices screen for anaemia and nutritional deficiency; blood counts fit no domain, so mapped to nutrition_lifestyle (deficiencies). Markers: hemoglobin, hematocrit, total_rbc, mean_corpuscular_volume, mean_corpuscular_hemoglobin, mchc, red_cell_distribution_width_sd, red_cell_distribution_width.

### Differential Leukocyte Count

- **nutrition_lifestyle** (primary) — White-cell count with no domain of its own (immune/infection screen); catch-all nutrition_lifestyle so it is not left unmapped. Markers: total_leukocytes_count, neutrophils, lymphocytes, monocytes, eosinophils, basophils, immature_granulocytes_percent, nucleated_rbcs_percent.

### Absolute Leuko Count

- **nutrition_lifestyle** (primary) — White-cell absolute count with no domain of its own; catch-all nutrition_lifestyle. Markers: neutrophils_absolute_count, lymphocytes_absolute_count, monocytes_absolute_count, basophils_absolute_count, eosinophils_absolute_count, immature_granulocytes_ig.

### Platelet Count

- **cardiovascular** (primary) — Platelet marker; haemostasis/thrombotic risk mapped to cardiovascular. Markers: platelet_count.

### Pancreatic

- **gut** (primary) — Pancreatic digestive enzyme; digestive function mapped to gut. Markers: amylase, lipase.

### Renal

- **metabolic** (primary) — Kidney function (renal grouped under metabolic). Markers: bun_sr_creatinine_ratio, blood_urea_nitrogen, cystatin_c, creatinine_serum, urea_creatinine_ratio, urea, egfr.
- **nutrition_lifestyle** (secondary) — Also reflects protein intake/hydration. Markers: bun_sr_creatinine_ratio, urea_creatinine_ratio.
- **nutrition_lifestyle** (secondary) — Also reflects protein intake. Markers: blood_urea_nitrogen, urea.
- **muscle_function** (secondary) — Bone and muscle function. Markers: calcium.
- **cardiovascular** (secondary) — Cardio-renal risk. Markers: cystatin_c, creatinine_serum, egfr.
- **muscle_function** (secondary) — Creatinine also reflects muscle mass. Markers: creatinine_serum.

### Steroid Hormone

- **metabolic** (primary) — Hormonal marker; no hormone domain, section 2 lists hormonal dysfunction and PCOS with metabolic dysfunction under Reverse, so mapped to metabolic. Markers: androstenedione, m_17_hydroxyprogesterone, estradiol, progesterone.
- **sleep_recovery** (primary) — Adrenal/stress axis; mapped to sleep_recovery (stress and recovery). Markers: cortisol, corticosterone, deoxycortisol.
- **brain_mental** (secondary) — Stress and mood. Markers: cortisol, corticosterone, deoxycortisol.
- **metabolic** (secondary) — Cortisol affects glucose and body composition. Markers: cortisol, corticosterone, deoxycortisol.
- **metabolic** (primary) — Adrenal androgen; no hormone domain, mapped to metabolic. Markers: dehydroepiandrosterone, dhea_sulphate.
- **muscle_function** (secondary) — Supports muscle and ageing function. Markers: dehydroepiandrosterone, dhea_sulphate.
- **metabolic** (primary) — Sex hormone; no hormone domain, mapped to metabolic. Markers: testosterone.

### Thyroid

- **brain_mental** (secondary) — Thyroid state affects mood and cognition. Markers: tsh_ultrasensitive.

### Electrolytes

- **nutrition_lifestyle** (primary) — Electrolyte/mineral; fits no domain, mapped to nutrition_lifestyle (intake and hydration). Markers: chloride.
- **nutrition_lifestyle** (primary) — Electrolyte reflecting diet and hydration. Markers: sodium.
- **cardiovascular** (secondary) — Sodium relates to blood pressure. Markers: sodium.

### Iron Deficiency

- **liver** (secondary) — Ferritin rises in liver disease and iron overload. Markers: ferritin.

### Hematology

- **cardiovascular** (primary) — Platelet index; haemostasis/thrombotic risk mapped to cardiovascular. Markers: mean_platelet_volume, platelet_distribution_width, platelet_to_large_cell_ratio, plateletcrit.

### Liver

- **nutrition_lifestyle** (secondary) — Also reflects nutritional/protein status. Markers: serum_alb_globulin_ratio, protein_total, albumin_serum, serum_globulin.

### Urine Routine Examination

- **nutrition_lifestyle** (primary) — Urine physical property; reflects hydration and diet, no domain, mapped to nutrition_lifestyle. Markers: colour, appearance, specific_gravity, ph, volume.
- **metabolic** (primary) — Urinary tract / kidney finding with no domain; mapped to metabolic with the renal group. Markers: urine_blood, nitrite, leucocyte_esterase, mucus, red_blood_cells, urinary_leucocytes, epithelial_cells, casts, crystals, bacteria, yeast.
- **gut** (primary) — Parasite finding; gut. Markers: parasite.

### Urine

- **metabolic** (primary) — Kidney finding (renal grouped under metabolic). Markers: urinary_protein.
- **cardiovascular** (secondary) — Proteinuria raises cardiovascular risk. Markers: urinary_protein.
- **metabolic** (primary) — Urinary tract / kidney finding with no domain; mapped to metabolic with the renal group. Markers: urinary_leucocytes_urine.

### Toxins

- **nutrition_lifestyle** (primary) — Environmental toxin / heavy metal / trace element; no toxicology domain, mapped to nutrition_lifestyle (harmful exposures and habits). Markers: silver, arsenic, barium, beryllium, bismuth, cadmium, caesium, nickel, antimony, tin, strontium, thallium, uranium, vanadium.
- **nutrition_lifestyle** (primary) — Toxic metal exposure; no toxicology domain, mapped to nutrition_lifestyle (harmful exposures). Markers: aluminium, mercury, lead.
- **brain_mental** (secondary) — Neurotoxic. Markers: aluminium, mercury, lead.
