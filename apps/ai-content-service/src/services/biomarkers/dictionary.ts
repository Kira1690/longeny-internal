import seed from '../../db/reference-data/biomarker-reference.seed.json';
import type { MarkerDefinition, MarkerDictionary, UnitConversion } from './types.js';
import { applyConversion, conversionsFor, sameUnit } from './units.js';

/**
 * Marker dictionary — turns the name a lab printed into one of our marker codes, and
 * a value into the marker's canonical unit.
 *
 * Built from the client's reference sheet (every row is a marker, so the sheet's own
 * names are the base) plus the spellings real labs print. An unrecognised name or an
 * unlisted unit is `null`, never a guess: the caller records it as unmapped.
 */

/** The only fields the dictionary needs from a sheet row. */
export interface DictionarySourceRow {
  markerCode: string;
  markerName: string;
  panelName: string;
  unit: string;
  kind: 'numeric' | 'qualitative';
}

/**
 * Spellings labs print for a marker, beyond the sheet's own name. Each is checked
 * against every other marker's names when the dictionary is built; a spelling that
 * would mean two markers is dropped, not resolved arbitrarily.
 */
export const CURATED_SYNONYMS: Readonly<Record<string, readonly string[]>> = {
  hba1c: [
    'Glycated Haemoglobin',
    'Glycated Hemoglobin',
    'Glycosylated Haemoglobin',
    'Glycosylated Hemoglobin',
    'Glycohemoglobin',
    'Haemoglobin A1c',
    'Hemoglobin A1c',
    'Hb A1c',
    'HbA1c (Glycosylated Haemoglobin)',
    'Glycosylated Hemoglobin, HbA1c',
    'Glycosylated Haemoglobin, HbA1c',
    'Glycated Hemoglobin, HbA1c',
    'A1C',
  ],
  fasting_blood_sugar: [
    'FBS',
    'FPG',
    'Fasting Glucose',
    'Glucose Fasting',
    'Glucose - Fasting',
    'Glucose, Fasting',
    'Glucose, Fasting, Plasma',
    'Glucose Fasting Plasma',
    'Glucose (Fasting)',
    'Fasting Plasma Glucose',
    'Fasting Blood Glucose',
    'Blood Sugar Fasting',
    'Blood Glucose Fasting',
    'Plasma Glucose Fasting',
  ],
  average_blood_glucose: ['Estimated Average Glucose', 'eAG', 'Mean Blood Glucose', 'ABG'],
  insulin_fasting: [
    'Fasting Insulin',
    'Insulin Fasting',
    'Insulin (Fasting)',
    'Insulin, Fasting',
    'Serum Insulin Fasting',
  ],
  fructosamine: ['Serum Fructosamine'],
  blood_ketone: ['Beta Hydroxybutyrate', 'Beta-Hydroxybutyrate', 'BHB', 'D3HB', 'Blood Ketones'],
  urinary_microalbumin: [
    'Microalbumin',
    'Urine Microalbumin',
    'Microalbumin Urine',
    'Microalbumin, Urine',
    'Urine ACR',
    'uACR',
    'Albumin Creatinine Ratio',
    'Urine Albumin Creatinine Ratio',
  ],
  triglycerides: ['Triglyceride', 'Serum Triglycerides', 'TG'],
  total_cholesterol: [
    'Cholesterol',
    'Cholesterol Total',
    'Cholesterol - Total',
    'Serum Cholesterol',
  ],
  hdl_cholesterol_direct: ['HDL', 'HDL Cholesterol', 'HDL-C', 'Cholesterol HDL'],
  ldl_cholesterol_direct: ['LDL', 'LDL Cholesterol', 'LDL-C', 'Cholesterol LDL'],
  vldl_cholesterol: ['VLDL', 'VLDL-C'],
  non_hdl_cholesterol: ['Non HDL Cholesterol', 'Non-HDL', 'Cholesterol Non HDL'],
  high_sensitivity_crp: [
    'hsCRP',
    'hs CRP',
    'High Sensitivity C-Reactive Protein',
    'CRP High Sensitivity',
  ],
  lipoprotein_a_lp_a: ['Lipoprotein a', 'Lp(a)', 'Lp a'],
  apolipoprotein_a1: ['Apo A1', 'Apo-A1', 'Apolipoprotein A1'],
  apolipoprotein_b: ['Apo B', 'Apo-B', 'Apolipoprotein B'],
  hemoglobin: ['Haemoglobin', 'Hemoglobin (Hb)', 'Haemoglobin (Hb)', 'Hb', 'Hgb'],
  hematocrit: ['Haematocrit', 'PCV', 'Packed Cell Volume', 'Hct'],
  total_rbc: ['RBC', 'RBC Count', 'Total RBC Count', 'Red Blood Cell Count', 'Erythrocytes'],
  mean_corpuscular_volume: ['MCV'],
  mean_corpuscular_hemoglobin: ['MCH'],
  red_cell_distribution_width_sd: ['RDW-SD'],
  red_cell_distribution_width: ['RDW-CV', 'RDW'],
  total_leukocytes_count: [
    'WBC',
    'WBC Count',
    'TLC',
    'Total Leucocyte Count',
    'Total Leukocyte Count',
    'Total WBC Count',
    // Printed "Total WBC" (no "Count") on a CBC page.
    'Total WBC',
    'Leukocyte Count',
  ],
  neutrophils: ['Neutrophils %', 'Neutrophil', 'Neutrophil %', 'Polymorphs'],
  lymphocytes: ['Lymphocytes %', 'Lymphocyte', 'Lymphocyte %'],
  monocytes: ['Monocytes %', 'Monocyte', 'Monocyte %'],
  eosinophils: ['Eosinophils %', 'Eosinophil', 'Eosinophil %'],
  basophils: ['Basophils %', 'Basophil', 'Basophil %'],
  // "Absolute Count <Cell>" is the composite form some labs print under an "Absolute Count"
  // heading (cell name last), besides the usual "Absolute <Cell> Count".
  neutrophils_absolute_count: ['Absolute Neutrophil Count', 'ANC', 'Absolute Count Neutrophils'],
  lymphocytes_absolute_count: ['Absolute Lymphocyte Count', 'ALC', 'Absolute Count Lymphocytes'],
  monocytes_absolute_count: ['Absolute Monocyte Count', 'Absolute Count Monocytes'],
  eosinophils_absolute_count: ['Absolute Eosinophil Count', 'AEC', 'Absolute Count Eosinophils'],
  basophils_absolute_count: ['Absolute Basophil Count', 'Absolute Count Basophils'],
  platelet_count: ['Platelets', 'Platelet', 'PLT'],
  alanine_transaminase: ['ALT', 'SGPT', 'ALT (SGPT)', 'Alanine Aminotransferase'],
  aspartate_aminotransferase: ['AST', 'SGOT', 'AST (SGOT)', 'Aspartate Transaminase'],
  gamma_glutamyl_transferase: ['GGT', 'GGTP', 'Gamma GT', 'Gamma-Glutamyl Transferase'],
  alkaline_phosphatase: [
    'ALP',
    'Alk Phos',
    'Alkaline Phosphatase (ALP)',
    // Printed "Alk.Phosphatase" (abbreviated word, dot, no space).
    'Alk.Phosphatase',
  ],
  protein_total: ['Total Protein', 'Protein Total', 'Serum Protein'],
  albumin_serum: ['Albumin', 'Serum Albumin'],
  // Printed "Globulins" (plural).
  serum_globulin: ['Globulin', 'Globulins'],
  serum_alb_globulin_ratio: ['A/G Ratio', 'Albumin/Globulin Ratio', 'Albumin Globulin Ratio'],
  bilirubin_direct: ['Direct Bilirubin', 'Conjugated Bilirubin'],
  bilirubin_indirect: ['Indirect Bilirubin', 'Unconjugated Bilirubin'],
  bilirubin_total: ['Total Bilirubin', 'Bilirubin Total'],
  sgot_sgpt_ratio: ['AST/ALT Ratio', 'AST ALT Ratio'],
  creatinine_serum: ['Creatinine', 'Serum Creatinine', 'S. Creatinine', 'Creatinine Serum'],
  blood_urea_nitrogen: ['BUN', 'Urea Nitrogen'],
  urea: ['Blood Urea', 'Urea Calculated', 'Serum Urea'],
  uric_acid: ['Serum Uric Acid'],
  egfr: ['eGFR', 'Estimated GFR', 'GFR'],
  calcium: ['Serum Calcium', 'Total Calcium'],
  magnesium: ['Serum Magnesium'],
  sodium: ['Serum Sodium'],
  chloride: ['Serum Chloride'],
  amylase: ['Serum Amylase'],
  lipase: ['Serum Lipase'],
  tsh_ultrasensitive: [
    'TSH',
    'Thyroid Stimulating Hormone',
    'Thyroid Stimulating Hormone (TSH)',
    'TSH Ultrasensitive',
    'TSH (Ultrasensitive)',
  ],
  total_triiodothyronine_t3: ['T3', 'Total T3', 'T3 Total', 'Triiodothyronine'],
  total_thyroxine_t4: ['T4', 'Total T4', 'T4 Total', 'Thyroxine'],
  vitamin_d_total: [
    'Vitamin D',
    '25-OH Vitamin D',
    '25 Hydroxy Vitamin D',
    '25(OH) Vitamin D',
    'Vitamin D, 25-Hydroxy',
    'Vitamin D 25 Hydroxy',
    '25-Hydroxy Vitamin D',
  ],
  vitamin_b_12: ['Vitamin B12', 'Vitamin B 12', 'B12', 'Cobalamin'],
  vitamin_b9: ['Folate', 'Folic Acid'],
  ferritin: ['Serum Ferritin'],
  iron: ['Serum Iron'],
  total_iron_binding_capacity: ['TIBC'],
  unsaturated_iron_binding_capacity: ['UIBC'],
  percent_transferrin_saturation: ['Transferrin Saturation', 'TSAT', '% Transferrin Sat'],
  homocysteine: ['Homocysteine Total'],
  specific_gravity: ['Sp. Gravity', 'Sp Gravity'],
  urinary_glucose: ['Urine Glucose'],
  urinary_protein: ['Urine Protein'],
  urinary_bilirubin: ['Urine Bilirubin'],
};

/**
 * A numeric marker the client's sheet gives no unit (a ratio or index): labs print its
 * result with no unit at all, and the reading's unit is then empty.
 */
export function isUnitlessMarker(def: MarkerDefinition | null): boolean {
  if (!def || def.kind !== 'numeric') return false;
  const unit = def.canonicalUnit.trim().toLowerCase();
  return unit === '' || unit === 'ratio';
}

// ── Name keys ────────────────────────────────────────────────

/** Case, spacing and punctuation are ignored; `%` is kept as the word "percent". */
export const nameKey = (s: string): string =>
  s
    .normalize('NFKC')
    .toLowerCase()
    .replace(/%/g, ' percent ')
    .replace(/[^a-z0-9]+/g, '');

/** Drops bracketed groups with at least `minLen` characters inside. */
const stripBrackets = (s: string, minLen: number): string =>
  s.replace(/\s*[([]([^()[\]]*)[)\]]/g, (m, inner: string) => (inner.length >= minLen ? '' : m));

/**
 * Words printed in brackets that describe the method or the sample, not the test:
 * "Urea (calculated)" must not make a bare "Calculated" mean urea, which is what a
 * lab prints under every derived lipid row.
 */
const GENERIC_BRACKET = new Set([
  'calculated',
  'derived',
  'direct',
  'indirect',
  'total',
  'absolute',
  'serum',
  'plasma',
  'urine',
  'blood',
  'fasting',
  'random',
  'automated',
  'manual',
  'method',
]);

const bracketContents = (s: string): string[] =>
  [...s.matchAll(/[([]([^()[\]]{3,})[)\]]/g)]
    .map((m) => m[1] as string)
    .filter((inner) => !GENERIC_BRACKET.has(inner.trim().toLowerCase()));

/** The keys a printed name is looked up by, most specific first. */
export function candidateKeys(printed: string): string[] {
  const keys = [
    nameKey(printed),
    nameKey(stripBrackets(printed, 3)),
    nameKey(stripBrackets(printed, 0)),
    ...bracketContents(printed).map(nameKey),
  ].filter((k) => k.length > 0);
  return [...new Set(keys)];
}

// ── Build ────────────────────────────────────────────────────

const AMBIGUOUS = Symbol('ambiguous');
type Entry = { code: string | typeof AMBIGUOUS; level: number };

export interface DictionaryDiagnostics {
  /** Lookup keys dropped because two markers claimed them at the same priority. */
  ambiguousKeys: string[];
}

export function createDictionary(
  rows: readonly DictionarySourceRow[] = seed.rows as DictionarySourceRow[],
): MarkerDictionary & { diagnostics: DictionaryDiagnostics } {
  const byCode = new Map<string, MarkerDefinition>();
  const namesByCode = new Map<string, Set<string>>();

  for (const r of rows) {
    const names = namesByCode.get(r.markerCode) ?? new Set<string>();
    names.add(r.markerName);
    namesByCode.set(r.markerCode, names);
    const existing = byCode.get(r.markerCode);
    if (!existing) {
      byCode.set(r.markerCode, {
        code: r.markerCode,
        name: r.markerName,
        panel: r.panelName,
        canonicalUnit: r.unit,
        synonyms: [],
        conversions: [],
        kind: r.kind,
      });
    } else if (r.kind === 'numeric') {
      existing.kind = 'numeric';
    }
  }

  for (const def of byCode.values()) {
    const sheetNames = [...(namesByCode.get(def.code) ?? [])].filter((n) => n !== def.name);
    def.synonyms = [...sheetNames, ...(CURATED_SYNONYMS[def.code] ?? [])];
    def.conversions =
      def.kind === 'numeric'
        ? (conversionsFor(def.code, def.canonicalUnit) as UnitConversion[])
        : [];
  }

  // Priority: the sheet's own names, then curated spellings, then bracket-stripped names,
  // then abbreviations found inside brackets. A key two markers claim at the same
  // priority is dropped.
  const index = new Map<string, Entry>();
  const claim = (key: string, code: string, level: number) => {
    if (!key) return;
    const have = index.get(key);
    if (!have) index.set(key, { code, level });
    else if (have.level === level && have.code !== code) index.set(key, { code: AMBIGUOUS, level });
  };

  for (const level of [0, 1, 2, 3]) {
    for (const def of byCode.values()) {
      const sheetNames = [...(namesByCode.get(def.code) ?? [])];
      if (level === 0) for (const n of sheetNames) claim(nameKey(n), def.code, 0);
      if (level === 1) {
        // As written only: "Glucose (Fasting)" must not also claim bare "Glucose".
        for (const n of CURATED_SYNONYMS[def.code] ?? []) claim(nameKey(n), def.code, 1);
      }
      if (level === 2) {
        for (const n of sheetNames) claim(nameKey(stripBrackets(n, 3)), def.code, 2);
      }
      if (level === 3) {
        for (const n of sheetNames)
          for (const b of bracketContents(n)) claim(nameKey(b), def.code, 3);
      }
    }
  }

  const diagnostics: DictionaryDiagnostics = {
    ambiguousKeys: [...index].filter(([, e]) => e.code === AMBIGUOUS).map(([k]) => k),
  };

  const get = (code: string): MarkerDefinition | null => byCode.get(code) ?? null;

  return {
    diagnostics,
    resolve(printedName) {
      for (const key of candidateKeys(printedName)) {
        const hit = index.get(key);
        if (hit && hit.code !== AMBIGUOUS) return get(hit.code);
      }
      return null;
    },
    get,
    all: () => [...byCode.values()],
    normalise(code, value, unit) {
      const def = byCode.get(code);
      if (!def || def.kind !== 'numeric' || !Number.isFinite(value)) return null;
      // A unitless marker printed with no unit is already in its canonical form.
      if (unit.trim() === '' && isUnitlessMarker(def)) return { value, unit: def.canonicalUnit };
      if (sameUnit(unit, def.canonicalUnit)) return { value, unit: def.canonicalUnit };
      const conversion = def.conversions.find((c) => sameUnit(c.from, unit));
      if (!conversion) return null;
      return { value: applyConversion(conversion, value), unit: def.canonicalUnit };
    },
  };
}

let shared: ReturnType<typeof createDictionary> | null = null;
/** The dictionary built from the shipped seed. Built once. */
export function getDictionary(): MarkerDictionary {
  shared ??= createDictionary();
  return shared;
}

// ── Sample report template ───────────────────────────────────
//
// The 158 marker names on the client's sample report template, in their panels. The
// dictionary must recognise every one a sheet marker exists for; the rest are reported.

export const SAMPLE_REPORT_MARKERS: readonly { panel: string; name: string }[] = [
  { panel: 'Hemogram Panel', name: 'Hemoglobin' },
  { panel: 'Hemogram Panel', name: 'Hematocrit(pcv)' },
  { panel: 'Hemogram Panel', name: 'Total rbc' },
  { panel: 'Hemogram Panel', name: 'Mean Corpuscular Volume (MCV)' },
  { panel: 'Hemogram Panel', name: 'Mean Corpuscular Hemoglobin (MCH)' },
  { panel: 'Hemogram Panel', name: 'MCHC(Mean corpuscular hemoglobin concentration)' },
  { panel: 'Hemogram Panel', name: 'Red Cell Distribution Width - SD (RDW-SD)' },
  { panel: 'Hemogram Panel', name: 'Red Cell Distribution Width (RDW-CV)' },
  { panel: 'DIFFERENTIAL LEUCOCYTE COUNT', name: 'Neutrophils' },
  { panel: 'DIFFERENTIAL LEUCOCYTE COUNT', name: 'Lymphocytes' },
  { panel: 'DIFFERENTIAL LEUCOCYTE COUNT', name: 'Monocytes' },
  { panel: 'DIFFERENTIAL LEUCOCYTE COUNT', name: 'Eosinophils' },
  { panel: 'DIFFERENTIAL LEUCOCYTE COUNT', name: 'Basophils' },
  { panel: 'DIFFERENTIAL LEUCOCYTE COUNT', name: 'Immature Granulocytes %' },
  { panel: 'DIFFERENTIAL LEUCOCYTE COUNT', name: 'Nucleated RBCs %' },
  { panel: 'ABSOLUTE LEUCOCYTE COUNT', name: 'Neutrophils - absolute count' },
  { panel: 'ABSOLUTE LEUCOCYTE COUNT', name: 'Lymphocytes - absolute count' },
  { panel: 'ABSOLUTE LEUCOCYTE COUNT', name: 'Monocytes - absolute count' },
  { panel: 'ABSOLUTE LEUCOCYTE COUNT', name: 'Basophils - absolute count' },
  { panel: 'ABSOLUTE LEUCOCYTE COUNT', name: 'Eosinophils - absolute count' },
  { panel: 'ABSOLUTE LEUCOCYTE COUNT', name: 'Immature Granulocytes (IG)' },
  { panel: 'ABSOLUTE LEUCOCYTE COUNT', name: 'Nucleated RBCs' },
  { panel: 'ABSOLUTE LEUCOCYTE COUNT', name: 'Platelet count' },
  { panel: 'ABSOLUTE LEUCOCYTE COUNT', name: 'Mean Platelet Volume (MPV)' },
  { panel: 'ABSOLUTE LEUCOCYTE COUNT', name: 'Platelet Distribution Width (PDW)' },
  { panel: 'ABSOLUTE LEUCOCYTE COUNT', name: 'Platelet to Large Cell Ratio (PLCR)' },
  { panel: 'ABSOLUTE LEUCOCYTE COUNT', name: 'Plateletcrit (PCT)' },
  { panel: 'Arthritis Panel', name: 'Anti ccp (accp)' },
  { panel: 'Arthritis Panel', name: 'Anti nuclear antibodies (ana)' },
  { panel: 'Cardiac Risk Panel', name: 'Apo b / apo a1 ratio (apo b/a1)' },
  { panel: 'Cardiac Risk Panel', name: 'Apolipoprotein - a1 (apo-a1)' },
  { panel: 'Cardiac Risk Panel', name: 'Apolipoprotein - b (apo-b)' },
  { panel: 'Cardiac Risk Panel', name: 'Homocysteine' },
  { panel: 'Cardiac Risk Panel', name: 'High Sensitivity CRP (hs-crp)' },
  { panel: 'Cardiac Risk Panel', name: 'Lipoprotein (a) [lp(a)]' },
  { panel: 'Cardiac Risk Panel', name: 'Lp-pla2' },
  { panel: 'Cardiac Risk Panel', name: 'Total cholesterol' },
  { panel: 'Cardiac Risk Panel', name: 'Hdl cholesterol - direct' },
  { panel: 'Cardiac Risk Panel', name: 'HDL/LDL Ratio' },
  { panel: 'Cardiac Risk Panel', name: 'Ldl cholesterol - direct' },
  { panel: 'Cardiac Risk Panel', name: 'LDL/HDL Ratio' },
  { panel: 'Cardiac Risk Panel', name: 'Non-hdl cholesterol' },
  { panel: 'Cardiac Risk Panel', name: 'TC/HDL Cholesterol Ratio' },
  { panel: 'Cardiac Risk Panel', name: 'Trig/HDL Ratio' },
  { panel: 'Cardiac Risk Panel', name: 'Triglycerides' },
  { panel: 'Cardiac Risk Panel', name: 'Vldl cholesterol' },
  { panel: 'Heart Attack Risk Panel', name: 'Troponin' },
  { panel: 'Diabetes Panel', name: 'Average blood glucose (abg)' },
  { panel: 'Diabetes Panel', name: 'Blood ketone (d3hb)' },
  { panel: 'Diabetes Panel', name: 'Fructosamine' },
  { panel: 'Diabetes Panel', name: 'Hba1c' },
  { panel: 'Diabetes Panel', name: 'Insulin - fasting' },
  { panel: 'Electrolytes Panel', name: 'Chloride' },
  { panel: 'Electrolytes Panel', name: 'Sodium' },
  { panel: 'Elements Panel', name: 'Serum copper' },
  { panel: 'Elements Panel', name: 'Serum zinc' },
  { panel: 'Iron Deficiency Panel', name: '% transferrin saturation' },
  { panel: 'Iron Deficiency Panel', name: 'Ferritin' },
  { panel: 'Iron Deficiency Panel', name: 'Iron' },
  { panel: 'Iron Deficiency Panel', name: 'Total iron binding capacity (tibc)' },
  { panel: 'Iron Deficiency Panel', name: 'Unsaturated Iron Binding Capacity' },
  { panel: 'Liver Panel', name: 'Serum alb/globulin ratio' },
  { panel: 'Liver Panel', name: 'Alpha-1-antitrypsin (aat)' },
  { panel: 'Liver Panel', name: 'Alkaline phosphatase' },
  { panel: 'Liver Panel', name: 'Bilirubin - Direct' },
  { panel: 'Liver Panel', name: 'Bilirubin - Indirect' },
  { panel: 'Liver Panel', name: 'Bilirubin - Total' },
  { panel: 'Liver Panel', name: 'Gamma glutamyl transferase (ggt)' },
  { panel: 'Liver Panel', name: 'SGOT/SGPT Ratio' },
  { panel: 'Liver Panel', name: 'Protein \u2013 Total' },
  { panel: 'Liver Panel', name: 'Albumin \u2013 Serum' },
  { panel: 'Liver Panel', name: 'Serum globulin' },
  { panel: 'Liver Panel', name: 'Aspartate Aminotransferase (SGOT)' },
  { panel: 'Liver Panel', name: 'Alanine transaminase (sgpt)' },
  { panel: 'Metabolic Panel', name: 'Magnesium' },
  { panel: 'Pancreatic Panel', name: 'Amylase' },
  { panel: 'Pancreatic Panel', name: 'Lipase' },
  { panel: 'Renal Panel', name: 'BUN/Sr.Creatinine Ratio' },
  { panel: 'Renal Panel', name: 'Blood urea nitrogen (bun)' },
  { panel: 'Renal Panel', name: 'Calcium' },
  { panel: 'Renal Panel', name: 'Cystatin c' },
  { panel: 'Renal Panel', name: 'Creatinine - serum' },
  { panel: 'Renal Panel', name: 'Urea/Creatinine Ratio' },
  { panel: 'Renal Panel', name: 'Urea (calculated)' },
  { panel: 'Renal Panel', name: 'Uric acid' },
  { panel: 'Renal Panel', name: 'eGFR (Estimated GFR)' },
  { panel: 'Steroid Women Panel', name: 'Androstenedione' },
  { panel: 'Steroid Women Panel', name: '17-hydroxyprogesterone' },
  { panel: 'Steroid Women Panel', name: 'Cortisol' },
  { panel: 'Steroid Women Panel', name: 'Corticosterone' },
  { panel: 'Steroid Women Panel', name: 'Deoxycortisol' },
  { panel: 'Steroid Women Panel', name: 'Dehydroepiandrosterone' },
  { panel: 'Steroid Women Panel', name: 'Dhea - sulphate (dheas)' },
  { panel: 'Steroid Women Panel', name: 'Estradiol' },
  { panel: 'Steroid Women Panel', name: 'Progesterone' },
  { panel: 'Steroid Women Panel', name: 'Testosterone' },
  { panel: 'Thyroid Panel', name: 'Total triiodothyronine (t3)' },
  { panel: 'Thyroid Panel', name: 'Total thyroxine (t4)' },
  { panel: 'Thyroid Panel', name: 'Tsh - ultrasensitive' },
  { panel: 'Toxins Panel', name: 'Silver' },
  { panel: 'Toxins Panel', name: 'Aluminium' },
  { panel: 'Toxins Panel', name: 'Arsenic' },
  { panel: 'Toxins Panel', name: 'Barium' },
  { panel: 'Toxins Panel', name: 'Beryllium' },
  { panel: 'Toxins Panel', name: 'Bismuth' },
  { panel: 'Toxins Panel', name: 'Cadmium' },
  { panel: 'Toxins Panel', name: 'Cobalt' },
  { panel: 'Toxins Panel', name: 'Chromium' },
  { panel: 'Toxins Panel', name: 'Caesium' },
  { panel: 'Toxins Panel', name: 'Mercury' },
  { panel: 'Toxins Panel', name: 'Manganese' },
  { panel: 'Toxins Panel', name: 'Molybdenum' },
  { panel: 'Toxins Panel', name: 'Nickel' },
  { panel: 'Toxins Panel', name: 'Lead' },
  { panel: 'Toxins Panel', name: 'Antimony' },
  { panel: 'Toxins Panel', name: 'Selenium' },
  { panel: 'Toxins Panel', name: 'Tin' },
  { panel: 'Toxins Panel', name: 'Strontium' },
  { panel: 'Toxins Panel', name: 'Thallium' },
  { panel: 'Toxins Panel', name: 'Uranium' },
  { panel: 'Toxins Panel', name: 'Vanadium' },
  { panel: 'Vitamin Panel', name: 'Vitamin d total' },
  { panel: 'Vitamin Panel', name: 'Vitamin d2' },
  { panel: 'Vitamin Panel', name: 'Vitamin d3' },
  { panel: 'Vitamin Panel', name: 'Vitamin a' },
  { panel: 'Vitamin Panel', name: 'Vitamin b-12' },
  { panel: 'Vitamin Panel', name: 'Vitamin B1 (Thiamin)' },
  { panel: 'Vitamin Panel', name: 'Vitamin B2 (Riboflavin)' },
  { panel: 'Vitamin Panel', name: 'Vitamin B3 (Nicotinic Acid)' },
  { panel: 'Vitamin Panel', name: 'Vitamin B5 (Pantothenic)' },
  { panel: 'Vitamin Panel', name: 'Vitamin B6 (Pyridoxal 5-Phosphate)' },
  { panel: 'Vitamin Panel', name: 'Vitamin B7 (Biotin)' },
  { panel: 'Vitamin Panel', name: 'Vitamin B9 (Folic Acid)' },
  { panel: 'Vitamin Panel', name: 'Vitamin e' },
  { panel: 'Vitamin Panel', name: 'Vitamin k' },
  { panel: 'Physical Examination', name: 'VOLUME' },
  { panel: 'Physical Examination', name: 'COLOUR' },
  { panel: 'APPEARANCE', name: 'SPECIFIC GRAVITY' },
  { panel: 'APPEARANCE', name: 'PH' },
  { panel: 'Chemical Examination', name: 'URINARY PROTEIN' },
  { panel: 'Chemical Examination', name: 'URINARY GLUCOSE' },
  { panel: 'Chemical Examination', name: 'URINE KETONE' },
  { panel: 'Chemical Examination', name: 'URINARY BILIRUBIN' },
  { panel: 'Chemical Examination', name: 'UROBILINOGEN' },
  { panel: 'Chemical Examination', name: 'BILE SALT' },
  { panel: 'Chemical Examination', name: 'BILE PIGMENT' },
  { panel: 'Chemical Examination', name: 'URINE BLOOD' },
  { panel: 'Chemical Examination', name: 'NITRITE' },
  { panel: 'Chemical Examination', name: 'LEUCOCYTE ESTERASE' },
  { panel: 'Microscopic Examination', name: 'MUCUS' },
  { panel: 'Microscopic Examination', name: 'RED BLOOD CELLS' },
  { panel: 'Microscopic Examination', name: 'URINARY LEUCOCYTES (PUS CELLS)' },
  { panel: 'Microscopic Examination', name: 'EPITHELIAL CELLS' },
  { panel: 'Microscopic Examination', name: 'CASTS' },
  { panel: 'Microscopic Examination', name: 'CRYSTALS' },
  { panel: 'Microscopic Examination', name: 'BACTERIA' },
  { panel: 'Microscopic Examination', name: 'YEAST' },
  { panel: 'Microscopic Examination', name: 'PARASITE' },
];

export interface SampleCoverage {
  matched: { panel: string; name: string; code: string }[];
  /** Names on the template with no marker in the client's reference sheet. */
  unmatched: { panel: string; name: string }[];
}

export function sampleReportCoverage(dictionary: MarkerDictionary): SampleCoverage {
  const matched: SampleCoverage['matched'] = [];
  const unmatched: SampleCoverage['unmatched'] = [];
  for (const m of SAMPLE_REPORT_MARKERS) {
    const def = dictionary.resolve(m.name);
    if (def) matched.push({ ...m, code: def.code });
    else unmatched.push(m);
  }
  return { matched, unmatched };
}
