import {
  type GdprClient,
  type GdprServiceErasure,
  type GdprSubject,
  eraseTransactional,
  exportWithRegistry,
} from '@longeny/types';
import { createLogger, createServiceClient } from '@longeny/utils';
import { config } from '../config/index.js';
import { sqlClient } from '../db/index.js';
import { BOOKING_REGISTRY } from './registry.js';

const logger = createLogger('booking:gdpr');
const client = sqlClient as unknown as GdprClient;

/** Export and erasure of everything booking holds about an account (V-W14-1). */
export class GdprService {
  async export(subject: GdprSubject) {
    return {
      service: 'booking',
      tables: await exportWithRegistry(client, BOOKING_REGISTRY, subject),
    };
  }

  async erase(subject: GdprSubject): Promise<GdprServiceErasure> {
    const tables = await eraseTransactional(
      client,
      BOOKING_REGISTRY,
      subject,
      `gdpr:booking:${subject.accountIds[0] ?? subject.profileIds[0] ?? 'none'}`,
    );
    logger.info({ tables: tables.length }, 'GDPR erasure completed (booking)');
    return { service: 'booking', tables };
  }

  /** Legacy single-id routes: ask user-provider who the user id belongs to. */
  async resolveSubject(userId: string): Promise<GdprSubject | null> {
    const peer = createServiceClient(
      'booking-service',
      config.USER_PROVIDER_SERVICE_URL,
      config.HMAC_SECRET,
    );
    try {
      return (await peer.get<{ data: GdprSubject }>(`/internal/gdpr/subject/${userId}`)).data;
    } catch (error) {
      if ((error as { status?: number }).status === 404) return null;
      throw error;
    }
  }
}
