import type { UnitConversion } from './types.js';

/**
 * Units: how to tell two spellings of one unit apart from two different units, and
 * the few exact conversions we are willing to make.
 *
 * A wrong conversion is a clinical error, so the list is short and curated. A unit
 * that is neither the marker's canonical unit nor on this list is not converted;
 * the caller records `unit_mismatch`. Nothing is inferred.
 */

// ── Spelling ─────────────────────────────────────────────────

/**
 * A comparison key for a unit: case, spacing, `µ`/`μ`/`u`/`mu` (micro), superscripts
 * and the usual count-unit spellings are folded together. `mU/L` (milli-unit) is
 * kept apart from micro: `mu` only means micro in front of `g`, `mol`, or `l`
 * written as `mul`.
 */
export function unitKey(unit: string): string {
  let u = unit
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[µμ]/g, 'u')
    .replace(/\s+/g, '')
    .replace(/³/g, '3')
    .replace(/²/g, '2');

  // "mumol/L", "mug/dL": the Greek letter spelled out. "mu/L" stays milli.
  u = u.replace(/(^|\/)mu(?=mol|g\b|g\/|ml\b)/g, '$1u');

  // International units: µIU ≡ µU, mIU ≡ mU.
  u = u.replace(/\buiu/g, 'uu').replace(/^uiu/, 'uu').replace(/miu/g, 'mu');

  // Cell counts: x10³/µL, 10^3/uL, 10e3/uL, thou/uL, k/uL are one unit.
  u = u
    .replace(/^x?10(\^|\*|e)?3\//, 'x10^3/')
    .replace(/^(thou|k)\//, 'x10^3/')
    .replace(/^x?10(\^|\*|e)?6\//, 'x10^6/')
    .replace(/^(million|mill|mil)\//, 'x10^6/');

  // Per cubic millimetre is per microlitre.
  u = u.replace(/^cells\//, '/').replace(/\/(cumm|cmm|mm3|mm\^3)$/, '/ul');

  return u;
}

export const sameUnit = (a: string, b: string): boolean => unitKey(a) === unitKey(b);

// ── Conversions ──────────────────────────────────────────────

/**
 * `other = canonical × k + b`. Written in the direction labs and the client's sheet
 * quote ("1 mg/dL of glucose is 0.0555 mmol/L"), because that is the figure a
 * clinician can check. Everything else is derived from it.
 */
export interface ConversionSpec {
  /** Marker codes the conversion is valid for. */
  codes: readonly string[];
  /** The unit labs also print the marker in. */
  other: string;
  k: number;
  b?: number;
  /** Where the factor comes from, so a reviewer can check it. */
  basis: string;
}

const CHOLESTEROL = [
  'total_cholesterol',
  'hdl_cholesterol_direct',
  'ldl_cholesterol_direct',
  'non_hdl_cholesterol',
  'vldl_cholesterol',
] as const;

const COUNTS_PER_ML3 = [
  'total_leukocytes_count',
  'neutrophils_absolute_count',
  'lymphocytes_absolute_count',
  'monocytes_absolute_count',
  'basophils_absolute_count',
  'eosinophils_absolute_count',
  'immature_granulocytes_ig',
  'platelet_count',
] as const;

export const CONVERSION_SPECS: readonly ConversionSpec[] = [
  {
    codes: ['fasting_blood_sugar', 'average_blood_glucose'],
    other: 'mmol/L',
    k: 1 / 18.016,
    basis: 'glucose 180.16 g/mol: mg/dL × 10 ÷ 180.16 = mmol/L',
  },
  {
    codes: ['hba1c'],
    other: 'mmol/mol',
    k: 10.929,
    b: -2.15 * 10.929,
    basis: 'IFCC master equation: mmol/mol = (NGSP % − 2.15) × 10.929',
  },
  {
    codes: ['insulin_fasting'],
    other: 'pmol/L',
    k: 6.945,
    basis: '1 µU/mL = 6.945 pmol/L',
  },
  {
    codes: ['insulin_fasting', 'tsh_ultrasensitive'],
    other: 'mU/L',
    k: 1,
    basis: '1 µU/mL = 1 mU/L',
  },
  {
    codes: ['triglycerides'],
    other: 'mmol/L',
    k: 0.01129,
    basis: 'triglyceride (as trioleate, 885.4 g/mol): mg/dL × 0.01129 = mmol/L',
  },
  {
    codes: CHOLESTEROL,
    other: 'mmol/L',
    k: 0.02586,
    basis: 'cholesterol 386.65 g/mol: mg/dL × 0.02586 = mmol/L',
  },
  {
    codes: ['creatinine_serum'],
    other: 'µmol/L',
    k: 88.4,
    basis: 'creatinine 113.12 g/mol: mg/dL × 88.4 = µmol/L',
  },
  {
    codes: ['urea'],
    other: 'mmol/L',
    k: 1 / 6.006,
    basis: 'urea 60.06 g/mol: mg/dL × 10 ÷ 60.06 = mmol/L',
  },
  {
    codes: ['vitamin_d_total'],
    other: 'nmol/L',
    k: 2.496,
    basis: '25-hydroxyvitamin D: 1 ng/mL = 2.496 nmol/L',
  },
  {
    codes: ['vitamin_b_12'],
    other: 'pmol/L',
    k: 0.738,
    basis: 'cobalamin 1355 g/mol: 1 pg/mL = 0.738 pmol/L',
  },
  {
    codes: ['hemoglobin', 'albumin_serum', 'protein_total', 'serum_globulin'],
    other: 'g/L',
    k: 10,
    basis: '1 g/dL = 10 g/L',
  },
  {
    codes: COUNTS_PER_ML3,
    other: '/µL',
    k: 1000,
    basis: '1 x10³/µL = 1000 cells per µL (per cu mm)',
  },
] as const;

/** `to = value × factor + offset`, from `other` back to the canonical unit. */
export function deriveConversion(spec: ConversionSpec, canonicalUnit: string): UnitConversion {
  const b = spec.b ?? 0;
  return { from: spec.other, to: canonicalUnit, factor: 1 / spec.k, offset: -b / spec.k };
}

export const applyConversion = (c: UnitConversion, value: number): number =>
  value * c.factor + c.offset;

/** The same conversion run the other way. */
export function invertConversion(c: UnitConversion): UnitConversion {
  return { from: c.to, to: c.from, factor: 1 / c.factor, offset: -c.offset / c.factor };
}

/** Conversions available for one marker, each from a non-canonical unit to the canonical one. */
export function conversionsFor(code: string, canonicalUnit: string): UnitConversion[] {
  return CONVERSION_SPECS.filter(
    (s) => s.codes.includes(code) && unitKey(s.other) !== unitKey(canonicalUnit),
  ).map((s) => deriveConversion(s, canonicalUnit));
}
