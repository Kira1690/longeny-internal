import type { BenchmarkTier, NoTierReason } from '@longeny/types';
import type { UsageContext } from '../usage/recorder.js';

/** One value the narrative is written from. Ids and numbers only: no names, no report text. */
export interface SectionMarker {
  /** Null = the dictionary did not recognise the printed name. */
  markerCode: string | null;
  /** Dictionary name; null when unmapped. */
  name: string | null;
  panel: string | null;
  value: number;
  unit: string;
  comparator: '=' | '<' | '>';
  tier: BenchmarkTier | null;
  noTierReason: NoTierReason | null;
  optimalBand: { min: number | null; max: number | null; unit: string } | null;
  /** True until a clinician confirms the reading. */
  provisional: boolean;
}

export interface SectionsInput {
  markers: SectionMarker[];
}

/**
 * Whatever writes a report's narrative. It returns an unchecked reply; the
 * service validates it against the shared contract before anything is stored,
 * so a model and the deterministic writer are held to the same schema.
 */
export interface ReportSectionsWriter {
  readonly name: 'bedrock' | 'rules';
  /** Model id for the row; `deterministic` for the rules writer. */
  readonly modelId: string;
  readonly promptVersion: string;
  write(input: SectionsInput, usage?: UsageContext): Promise<unknown>;
}
