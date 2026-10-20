import { HEALTH_MAP_GOAL_NOTE_MAX, HEALTH_MAP_GOAL_TARGETS, RRO_DOMAINS } from '@longeny/types';
import { z } from 'zod';

/** `:domain` in PUT /profiles/:id/health-map/goals/:domain. */
export const healthMapDomainSchema = z.enum(RRO_DOMAINS);

/**
 * PUT /profiles/:id/health-map/goals/:domain. The lead sets where a domain should get to. The
 * note is optional and clinician-facing; strict so an unknown key is a 400, not a silent drop.
 */
export const healthMapGoalSchema = z
  .object({
    target: z.enum(HEALTH_MAP_GOAL_TARGETS),
    note: z.string().trim().min(1).max(HEALTH_MAP_GOAL_NOTE_MAX).optional(),
  })
  .strict();
export type HealthMapGoalInput = z.infer<typeof healthMapGoalSchema>;
