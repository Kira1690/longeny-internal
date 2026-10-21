import { BadRequestError } from '@longeny/errors';
import type { GdprSubject } from '@longeny/types';
import { createLogger } from '@longeny/utils';
import { eq } from 'drizzle-orm';
import { db } from '../db/index.js';
import {
  ai_requests,
  generated_documents,
  recommendation_cache,
  safety_logs,
} from '../db/schema.js';
import type { GdprService } from '../gdpr/gdpr.service.js';
import type { DocumentService } from '../services/document.service.js';
import type { EmbeddingEntityType, EmbeddingService } from '../services/embedding.service.js';

const logger = createLogger('ai-content:internal');

const emptySubject = (userId: string): GdprSubject => ({
  profileIds: [],
  accountIds: [userId],
  providerIds: [],
  emails: [],
});

export class InternalController {
  constructor(
    _prismaUnused: unknown,
    private embeddingService: EmbeddingService,
    private documentService: DocumentService,
    private gdpr: GdprService,
  ) {}

  /**
   * POST /internal/gdpr/export (V-W14-1). The caller (user-provider's orchestrator) names the
   * subject in full: profile ids, account ids, provider ids, emails.
   */
  exportSubject = async ({ body }: { body: { subject: GdprSubject } }) => ({
    success: true,
    data: await this.gdpr.export(body.subject),
    meta: { timestamp: new Date().toISOString() },
  });

  /** POST /internal/gdpr/erase (V-W14-1). Idempotent: a second call finds nothing and reports zeros. */
  eraseSubject = async ({ body }: { body: { subject: GdprSubject } }) => ({
    success: true,
    data: await this.gdpr.erase(body.subject),
    meta: { timestamp: new Date().toISOString() },
  });

  /**
   * POST /internal/embeddings/generate
   * Generate embedding for an entity.
   */
  generateEmbedding = async ({ body, set }: any) => {
    if (!body.entityType) throw new BadRequestError('entityType is required');
    if (!body.entityId) throw new BadRequestError('entityId is required');
    if (!body.text) throw new BadRequestError('text is required');

    const validTypes: EmbeddingEntityType[] = ['provider', 'program', 'product', 'user_profile'];
    if (!validTypes.includes(body.entityType)) {
      throw new BadRequestError(`entityType must be one of: ${validTypes.join(', ')}`);
    }

    const result = await this.embeddingService.generateAndStore({
      entityType: body.entityType as EmbeddingEntityType,
      entityId: body.entityId,
      text: body.text,
      metadata: body.metadata || {},
    });

    set.status = 201;
    return {
      success: true,
      data: result,
      meta: { timestamp: new Date().toISOString() },
    };
  };

  /**
   * GET /internal/gdpr/user-data/:userId
   * Return all AI data + documents for DSAR export.
   */
  getUserData = async ({ params }: any) => {
    const { userId } = params;
    const subject = (await this.gdpr.resolveSubject(userId)) ?? emptySubject(userId);
    const registry = await this.gdpr.export(subject);

    // Gather AI-related data
    const [recommendations, aiRequestsData, generatedDocs, safetyLogsData, documentData] =
      await Promise.all([
        db.select().from(recommendation_cache).where(eq(recommendation_cache.user_id, userId)),
        db
          .select({
            id: ai_requests.id,
            request_type: ai_requests.request_type,
            model: ai_requests.model,
            prompt_tokens: ai_requests.prompt_tokens,
            completion_tokens: ai_requests.completion_tokens,
            total_tokens: ai_requests.total_tokens,
            estimated_cost: ai_requests.estimated_cost,
            status: ai_requests.status,
            cache_hit: ai_requests.cache_hit,
            created_at: ai_requests.created_at,
          })
          .from(ai_requests)
          .where(eq(ai_requests.user_id, userId)),
        db
          .select({
            id: generated_documents.id,
            document_type: generated_documents.document_type,
            title: generated_documents.title,
            status: generated_documents.status,
            ai_model: generated_documents.ai_model,
            created_at: generated_documents.created_at,
            approved_at: generated_documents.approved_at,
          })
          .from(generated_documents)
          .where(eq(generated_documents.user_id, userId)),
        db
          .select({
            id: safety_logs.id,
            output_flagged: safety_logs.output_flagged,
            flag_category: safety_logs.flag_category,
            input_filtered: safety_logs.input_filtered,
            disclaimer_injected: safety_logs.disclaimer_injected,
            created_at: safety_logs.created_at,
          })
          .from(safety_logs)
          .where(eq(safety_logs.user_id, userId)),
        this.documentService.getUserDataForDsar(userId),
      ]);

    return {
      success: true,
      data: {
        ai: {
          recommendations,
          aiRequests: aiRequestsData,
          generatedDocuments: generatedDocs,
          safetyLogs: safetyLogsData,
        },
        documents: documentData,
        // V-W14-1: every table of the registry, keyed by the account's profiles and ids.
        registry,
      },
      meta: { timestamp: new Date().toISOString() },
    };
  };

  /**
   * DELETE /internal/gdpr/user-data/:userId
   * Delete all AI embeddings, recommendations, documents, and S3 files.
   */
  deleteUserData = async ({ params }: any) => {
    const { userId } = params;

    logger.info({ userId }, 'GDPR erasure initiated');

    // The registry covers every table (reports, readings, classifications, plans, narratives ...).
    // When user-provider no longer knows the account (already erased) only the rows keyed by the
    // user id itself can be found, which is what this route erased before V-W14-1.
    const subject = (await this.gdpr.resolveSubject(userId)) ?? emptySubject(userId);
    const summary = await this.gdpr.erase(subject);
    const embeddingsDeleted = await this.embeddingService.deleteAllForUser(userId);
    logger.info({ userId, tables: summary.tables.length }, 'GDPR erasure completed');

    return {
      success: true,
      data: { ...summary, embeddingsDeleted },
      meta: { timestamp: new Date().toISOString() },
    };
  };
}
