/** Small builders so a fixture reads like the document example it encodes. */
import type {
  BenchmarkTier,
  DomainEvidenceInput,
  DomainEvidenceIntake,
  RroDomain,
} from '@longeny/types';

export const md = (
  markerCode: string,
  domain: RroDomain,
  isPrimary = true,
  needsReview = false,
) => ({
  markerCode,
  domain,
  isPrimary,
  needsReview,
});

export const rd = (
  markerCode: string,
  tier: BenchmarkTier | null,
  measuredAt: string | null = '2026-01-01T00:00:00.000Z',
) => ({
  id: `r-${markerCode}-${measuredAt}`,
  markerCode,
  tier,
  confirmed: true as const,
  measuredAt,
  value: 1,
  unit: 'u',
});

export const intake = (p: Partial<DomainEvidenceIntake> = {}): DomainEvidenceIntake => ({
  symptoms: [],
  conditions: [],
  medications: [],
  ...p,
});

/** One reading on a made-up primary marker of `domain`. */
export function at(domain: RroDomain, tier: BenchmarkTier): Partial<DomainEvidenceInput> {
  const code = `m_${domain}`;
  return { markerDomains: [md(code, domain)], readings: [rd(code, tier)] };
}

export function merge(...parts: Partial<DomainEvidenceInput>[]): Partial<DomainEvidenceInput> {
  return {
    markerDomains: parts.flatMap((p) => p.markerDomains ?? []),
    readings: parts.flatMap((p) => p.readings ?? []),
  };
}

export function input(
  p: Partial<DomainEvidenceInput> & { bm?: Partial<DomainEvidenceInput> } = {},
): DomainEvidenceInput {
  const { bm, ...rest } = p;
  return {
    intake: null,
    readings: bm?.readings ?? [],
    markerDomains: bm?.markerDomains ?? [],
    ...rest,
  };
}

/** HbA1c on the metabolic domain, as the marker dictionary maps it. */
export const HBA1C = (tier: BenchmarkTier) => ({
  readings: [rd('hba1c', tier)],
  markerDomains: [md('hba1c', 'metabolic')],
});
export const ALT = (tier: BenchmarkTier) => ({
  readings: [rd('alt', tier)],
  markerDomains: [md('alt', 'liver')],
});

/** Strong function: every measurement clears its Restore cut-off. */
export const STRONG_FUNCTION = {
  gripStrengthKg: 45,
  walkingSpeedMps: 1.4,
  chairStand30sCount: 20,
  timedUpAndGoSeconds: 6,
  singleLegStandSeconds: 30,
  vo2MaxMlKgMin: 50,
  method: 'clinician_measured' as const,
};
