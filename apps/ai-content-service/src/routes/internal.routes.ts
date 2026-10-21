import { verifyHmac } from '@longeny/middleware';
import { Elysia, t } from 'elysia';
import { config } from '../config/index.js';
import type { InternalController } from '../controllers/internal.controller.js';
import { usageController } from '../controllers/usage.controller.js';
import type { ExtractionService } from '../services/biomarkers/extraction.service.js';
import { latestClassificationDates, readCaseForProvider } from '../services/rro/case-read.js';
import {
  getClassificationForProfile,
  listDomainClassificationsForReview,
} from '../services/rro/classification-read.js';

const uuidList = t.Array(t.String({ format: 'uuid' }), { maxItems: 500 });
/** The subject of an export or erasure; see GdprSubject in @longeny/types. */
const gdprSubjectBody = t.Object({
  subject: t.Object({
    profileIds: uuidList,
    accountIds: uuidList,
    providerIds: uuidList,
    emails: t.Array(t.String({ maxLength: 320 }), { maxItems: 50 }),
  }),
});

export function createInternalRoutes(
  controller: InternalController,
  extraction: ExtractionService,
) {
  return (
    new Elysia({ prefix: '/internal' })
      .use(verifyHmac(config.HMAC_SECRET))
      .post('/embeddings/generate', controller.generateEmbedding)
      .get('/gdpr/user-data/:userId', controller.getUserData)
      .delete('/gdpr/user-data/:userId', controller.deleteUserData)
      // V-W14-1: the complete, registry-driven export and erasure. The orchestrator names the subject.
      .post('/gdpr/export', controller.exportSubject, { body: gdprSubjectBody })
      .post('/gdpr/erase', controller.eraseSubject, { body: gdprSubjectBody })
      // Service-to-service: the caller is trusted by signature, not by token, so
      // it names the profile it believes the report belongs to and a mismatch is a 404.
      .get('/usage/reports/:reportId', usageController.report, {
        params: t.Object({ reportId: t.String({ format: 'uuid' }) }),
      })
      .get('/usage/profiles/:profileId', usageController.profile, {
        params: t.Object({ profileId: t.String({ format: 'uuid' }) }),
        query: t.Object({ since: t.Optional(t.String()) }),
      })
      .get('/usage/summary', usageController.summary, {
        query: t.Object({ since: t.Optional(t.String()) }),
      })
      // Read by user-provider when the lead physician confirms a classification. The caller names
      // the profile; a row of another profile is a 404.
      .get(
        '/classifications/:id',
        async ({ params, query }) => ({
          success: true as const,
          data: await getClassificationForProfile(params.id, query.profileId),
          meta: { timestamp: new Date().toISOString() },
        }),
        {
          params: t.Object({ id: t.String({ format: 'uuid' }) }),
          query: t.Object({ profileId: t.String({ format: 'uuid' }) }),
        },
      )
      // Read by user-provider for the transition review (V-W12-6): a profile's recent domain
      // classifications, newest first, plus the active config's observation period.
      .get(
        '/profiles/:profileId/classifications',
        async ({ params, query }) => ({
          success: true as const,
          data: await listDomainClassificationsForReview(params.profileId, query.limit ?? 10),
          meta: { timestamp: new Date().toISOString() },
        }),
        {
          params: t.Object({ profileId: t.String({ format: 'uuid' }) }),
          query: t.Object({ limit: t.Optional(t.Numeric({ minimum: 1, maximum: 50 })) }),
        },
      )
      // Read by user-provider for the clinician case detail (V-W12-2): the latest intake and the
      // latest domain classification in full. The caller has already judged the care team seat.
      .get(
        '/profiles/:profileId/case-read',
        async ({ params }) => ({
          success: true as const,
          data: await readCaseForProvider(params.profileId),
          meta: { timestamp: new Date().toISOString() },
        }),
        { params: t.Object({ profileId: t.String({ format: 'uuid' }) }) },
      )
      // Read by user-provider for the provider queue (V-W12-1): when each of up to 200 profiles was
      // last domain-classified, in one call per page.
      .post(
        '/classifications/latest-dates',
        async ({ body }) => ({
          success: true as const,
          data: await latestClassificationDates(body.profileIds),
          meta: { timestamp: new Date().toISOString() },
        }),
        {
          body: t.Object({
            profileIds: t.Array(t.String({ format: 'uuid' }), { maxItems: 200 }),
          }),
        },
      )
      .post(
        '/reports/:reportId/extract',
        async ({ params, body, set }) => {
          const data = await extraction.extractReport({
            documentId: params.reportId,
            profileId: body.profileId,
            actorAuthId: body.actorAuthId,
            actorType: 'service',
          });
          set.status = 202;
          return { success: true as const, data, meta: { timestamp: new Date().toISOString() } };
        },
        {
          params: t.Object({ reportId: t.String({ format: 'uuid' }) }),
          body: t.Object({
            profileId: t.String({ format: 'uuid' }),
            actorAuthId: t.String({ format: 'uuid' }),
          }),
        },
      )
  );
}
