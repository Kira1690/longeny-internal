import { parseSince, profileUsage, reportUsage, usageSummary } from '../services/usage/queries.js';

const envelope = <T>(data: T) => ({
  success: true as const,
  data,
  meta: { timestamp: new Date().toISOString() },
});

/** Internal, HMAC-signed only. Cost and counts; never report text. */
export const usageController = {
  report: async ({ params }: { params: { reportId: string } }) =>
    envelope(await reportUsage(params.reportId)),
  profile: async ({
    params,
    query,
  }: { params: { profileId: string }; query: { since?: string } }) =>
    envelope(await profileUsage(params.profileId, parseSince(query.since))),
  summary: async ({ query }: { query: { since?: string } }) =>
    envelope(await usageSummary(parseSince(query.since))),
};
