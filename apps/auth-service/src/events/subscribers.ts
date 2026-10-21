import { EventConsumer } from '@longeny/events';
import { EVENT_NAMES, type EventEnvelope } from '@longeny/types';
import { createLogger } from '@longeny/utils';
import { eq } from 'drizzle-orm';
import { redisUrl } from '../config/index.js';
import { db } from '../db/index.js';
import { processed_events } from '../db/schema.js';

const logger = createLogger('auth-service:subscribers');

let consumer: EventConsumer;

export function initSubscribers(_: unknown): EventConsumer {
  consumer = new EventConsumer(redisUrl, 'auth-service');

  // Handle GDPR erasure requests.
  // V-W14-1: the event is published when the erasure is REQUESTED, which starts a 30 day grace
  // period the account holder can cancel. It used to delete the credential on receipt (with a
  // payload the publisher never sent, so it deleted nothing). Erasing here would defeat the grace
  // period, so the handler only records the event; the erasure runs from user-provider's
  // orchestrator (DELETE /internal/gdpr/user-data/:credentialId on this service) after the grace
  // period.
  consumer.on<{ authId?: string; requestId?: string }>(
    EVENT_NAMES.GDPR_ERASURE_REQUESTED,
    async (event: EventEnvelope<{ authId?: string; requestId?: string }>) => {
      const [existing] = await db
        .select()
        .from(processed_events)
        .where(eq(processed_events.event_id, event.correlationId))
        .limit(1);
      if (existing) return;
      logger.info(
        { requestId: event.payload.requestId, correlationId: event.correlationId },
        'GDPR erasure requested; nothing erased until the grace period ends',
      );
      await db.insert(processed_events).values({
        event_id: event.correlationId,
        event_type: EVENT_NAMES.GDPR_ERASURE_REQUESTED,
      });
    },
  );

  return consumer;
}

export async function startSubscribers(): Promise<void> {
  await consumer.start();
  logger.info('Event subscribers started');
}

export async function stopSubscribers(): Promise<void> {
  await consumer.stop();
}
