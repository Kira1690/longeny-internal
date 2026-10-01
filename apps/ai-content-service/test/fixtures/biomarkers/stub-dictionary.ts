import type { MarkerDefinition, MarkerDictionary } from '../../../src/services/biomarkers/types.js';

const def = (
  code: string,
  name: string,
  canonicalUnit: string,
  synonyms: string[] = [],
  kind: 'numeric' | 'qualitative' = 'numeric',
): MarkerDefinition => ({
  code,
  name,
  panel: 'Test',
  canonicalUnit,
  synonyms,
  conversions: [],
  kind,
});

const MARKERS: MarkerDefinition[] = [
  def('hba1c', 'HbA1c', '%', ['Glycosylated Haemoglobin', 'Glycated Hemoglobin', 'A1C']),
  def('fasting_blood_sugar', 'Fasting Blood Sugar', 'mg/dL', ['Fasting Glucose', 'FBS']),
  def('fasting_insulin', 'Insulin - Fasting', 'µU/mL', ['Fasting Insulin']),
  def('total_cholesterol', 'Total Cholesterol', 'mg/dL'),
  def('ldl_cholesterol', 'LDL Cholesterol - Direct', 'mg/dL', ['LDL Cholesterol', 'LDL']),
  def('hdl_cholesterol', 'HDL Cholesterol - Direct', 'mg/dL', ['HDL Cholesterol', 'HDL']),
  def('triglycerides', 'Triglycerides', 'mg/dL'),
  def('hemoglobin', 'Hemoglobin', 'g/dL', ['Haemoglobin', 'Hb']),
  def('mchc', 'MCHC', 'g/dL', ['Mean Corpuscular Hemoglobin Concentration (MCHC)']),
  def('vitamin_b12', 'Vitamin B12', 'pg/mL'),
  def('troponin', 'Troponin', 'pg/mL'),
  def('urinary_glucose', 'Urinary Glucose', 'mg/dL', [], 'qualitative'),
];

const squash = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, '');

const index = new Map<string, MarkerDefinition>();
for (const m of MARKERS) for (const n of [m.name, m.code, ...m.synonyms]) index.set(squash(n), m);

/** A tiny in-test dictionary, so parser tests do not depend on the real one. */
export const stubDictionary: MarkerDictionary = {
  resolve: (printed) => index.get(squash(printed)) ?? null,
  get: (code) => MARKERS.find((m) => m.code === code) ?? null,
  all: () => MARKERS,
  normalise: (code, value, unit) => {
    const m = MARKERS.find((x) => x.code === code);
    if (!m) return null;
    return unit.toLowerCase() === m.canonicalUnit.toLowerCase()
      ? { value, unit: m.canonicalUnit }
      : null;
  },
};
