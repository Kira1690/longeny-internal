import {
  type GdprClient,
  type GdprServiceErasure,
  type GdprSubject,
  eraseTransactional,
  exportWithRegistry,
  indexRegistry,
  ruleWhere,
  subjectParams,
} from '@longeny/types';
import { createLogger, createServiceClient } from '@longeny/utils';
import { config } from '../config/index.js';
import { sqlClient } from '../db/index.js';
import type { S3Service } from '../services/s3.service.js';
import { AI_CONTENT_REGISTRY } from './registry.js';

const logger = createLogger('ai-content:gdpr');

/**
 * Export and erasure of everything ai-content holds about an account (V-W14-1).
 *
 * The subject (profile ids, account ids, provider ids, emails) always comes from user-provider,
 * which owns profiles. Order of an erasure:
 *   1. storage first: every file of the subject's documents, their versions and thumbnails, plus
 *      everything under the report prefixes of the subject's profiles. A storage error aborts the
 *      erasure BEFORE any row is deleted, so the keys are never lost and a retry finds them again.
 *   2. one database transaction over the registry (children first). Append-only tables are changed
 *      only through gdpr_privileged_apply().
 */
export class GdprService {
  constructor(private readonly s3: S3Service) {}

  async export(subject: GdprSubject) {
    const tables = await exportWithRegistry(
      sqlClient as unknown as GdprClient,
      AI_CONTENT_REGISTRY,
      subject,
    );
    return { service: 'ai-content', tables };
  }

  async erase(subject: GdprSubject): Promise<GdprServiceErasure> {
    const byTable = indexRegistry(AI_CONTENT_REGISTRY);
    const documents = byTable.get('documents');
    if (!documents) throw new Error('documents missing from the registry');
    const params = subjectParams(subject);
    const where = ruleWhere(documents, byTable);

    const keys = new Set<string>();
    const docs = await sqlClient.unsafe(
      `SELECT id, file_key, thumbnail_key FROM documents WHERE ${where}`,
      params as never[],
    );
    for (const d of docs) {
      if (d.file_key) keys.add(String(d.file_key));
      if (d.thumbnail_key) keys.add(String(d.thumbnail_key));
    }
    if (docs.length > 0) {
      const versions = await sqlClient.unsafe(
        `SELECT file_key FROM document_versions WHERE document_id IN (SELECT id FROM documents WHERE ${where})`,
        params as never[],
      );
      for (const v of versions) if (v.file_key) keys.add(String(v.file_key));
    }

    let objectsDeleted = 0;
    for (const key of keys) {
      await this.s3.deleteObject(key);
      objectsDeleted++;
    }
    for (const profileId of subject.profileIds) {
      objectsDeleted += await this.s3.deletePrefix(`reports/${profileId}/`);
    }
    for (const accountId of subject.accountIds) {
      objectsDeleted += await this.s3.deletePrefix(`documents/${accountId}/`);
    }

    const reports = await eraseTransactional(
      sqlClient as unknown as GdprClient,
      AI_CONTENT_REGISTRY,
      subject,
      `gdpr:ai-content:${subject.accountIds[0] ?? subject.profileIds[0] ?? 'none'}`,
    );
    logger.info(
      { profiles: subject.profileIds.length, objectsDeleted, tables: reports.length },
      'GDPR erasure completed (ai-content)',
    );
    return {
      service: 'ai-content',
      tables: reports,
      objects_deleted: objectsDeleted,
    };
  }

  /** Legacy single-id routes: ask user-provider who the user id belongs to. */
  async resolveSubject(userId: string): Promise<GdprSubject | null> {
    const client = createServiceClient(
      'ai-content-service',
      config.USER_PROVIDER_SERVICE_URL,
      config.HMAC_SECRET,
    );
    try {
      const res = await client.get<{ data: GdprSubject }>(`/internal/gdpr/subject/${userId}`);
      return res.data;
    } catch (error) {
      if ((error as { status?: number }).status === 404) return null;
      throw error;
    }
  }
}
