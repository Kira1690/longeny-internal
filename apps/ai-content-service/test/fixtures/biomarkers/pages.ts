import type { ReportPageInput } from '../../../src/services/biomarkers/types.js';

export const page = (
  pageNumber: number,
  text: string,
  extra: Partial<ReportPageInput> = {},
): ReportPageInput => ({
  pageNumber,
  method: 'text_layer',
  text,
  tables: [],
  ocrConfidence: null,
  ...extra,
});

/** A clean digital lab page: letterhead, patient block, a header row, result rows, footer. */
export const CLEAN_PAGE = [
  'City Diagnostics Laboratory',
  'NABL accredited · Pune · Tel 020 5555 0100',
  'Patient: Test Person   Sample ID: 77231',
  'Collected: 12/09/2026 08:30',
  'Diabetes Panel',
  'Test Result Unit Reference Range',
  'HbA1c (Glycosylated Haemoglobin) 5.8 % 4.0 - 5.6',
  'Fasting Blood Sugar 104 mg/dL 70 - 99',
  'Total Cholesterol 212 mg/dL < 200',
  'HDL Cholesterol H 38 mg/dL > 40',
  'Triglycerides 150 mg / dL < 150',
  'Verified by Dr. R. Kulkarni, MD Pathology',
].join('\n');
