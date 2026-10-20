import { GATING_FIXTURES, PROFILE_FIXTURES } from './gating-profile.js';
import { INDICATOR_FIXTURES } from './indicators.js';
import {
  ACUTE_FIXTURES,
  INSUFFICIENT_FIXTURES,
  MEDICATION_FIXTURES,
  NEEDS_REVIEW_FIXTURES,
} from './other.js';
import { RED_FLAG_FIXTURES } from './red-flags.js';
import { TRANSITION_FIXTURES } from './transitions.js';
import type { DomainFixture } from './types.js';

export * from './types.js';

export const DOMAIN_FIXTURES: DomainFixture[] = [
  ...GATING_FIXTURES,
  ...PROFILE_FIXTURES,
  ...INDICATOR_FIXTURES,
  ...RED_FLAG_FIXTURES,
  ...TRANSITION_FIXTURES,
  ...ACUTE_FIXTURES,
  ...INSUFFICIENT_FIXTURES,
  ...NEEDS_REVIEW_FIXTURES,
  ...MEDICATION_FIXTURES,
];
