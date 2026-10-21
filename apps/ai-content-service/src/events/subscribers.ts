import { EventConsumer } from '@longeny/events';
import { EVENT_NAMES, type EventEnvelope } from '@longeny/types';
import { createLogger } from '@longeny/utils';
import { eq } from 'drizzle-orm';
import { redisUrl } from '../config/index.js';
import { db } from '../db/index.js';
import { processed_events } from '../db/schema.js';
import { BedrockService } from '../services/bedrock.service.js';
import { EmbeddingService } from '../services/embedding.service.js';

const logger = createLogger('ai-content:subscriber');

let consumer: EventConsumer | null = null;

interface ProviderVerifiedPayload {
  providerId: string;
  name: string;
  specialties: string[];
  bio: string;
  location?: string;
}

interface ProgramCreatedPayload {
  programId: string;
  providerId: string;
  title: string;
  description: string;
  category: string;
  tags: string[];
}

interface GdprErasurePayload {
  userId: string;
  requestId: string;
  requestedAt: string;
}

export function startSubscribers(): EventConsumer {
  consumer = new EventConsumer(redisUrl, 'ai-content-service');

  const bedrockService = new BedrockService();
  const embeddingService = new EmbeddingService(bedrockService);

  // ── provider.verified → embed provider ──
  consumer.on<ProviderVerifiedPayload>(
    EVENT_NAMES.PROVIDER_VERIFIED,
    async (event: EventEnvelope<ProviderVerifiedPayload>) => {
      const { providerId, name, specialties, bio, location } = event.payload;

      // Check idempotency
      const [existing] = await db
        .select()
        .from(processed_events)
        .where(eq(processed_events.event_id, event.correlationId))
        .limit(1);

      if (existing) {
        logger.debug({ eventId: event.correlationId }, 'Event already processed, skipping');
        return;
      }

      const text = [
        `Provider: ${name}`,
        `Specialties: ${specialties.join(', ')}`,
        bio,
        location ? `Location: ${location}` : '',
      ]
        .filter(Boolean)
        .join('. ');

      try {
        await embeddingService.generateAndStore({
          entityType: 'provider',
          entityId: providerId,
          text,
          metadata: { name, specialties, location },
        });

        await db.insert(processed_events).values({
          event_id: event.correlationId,
          event_type: EVENT_NAMES.PROVIDER_VERIFIED,
        });

        logger.info({ providerId }, 'Provider embedding created from event');
      } catch (error) {
        logger.error({ providerId, error }, 'Failed to embed provider from event');
      }
    },
  );

  // ── provider.program.created → embed program ──
  consumer.on<ProgramCreatedPayload>(
    EVENT_NAMES.PROVIDER_PROGRAM_CREATED,
    async (event: EventEnvelope<ProgramCreatedPayload>) => {
      const { programId, providerId, title, description, category, tags } = event.payload;

      const [existing] = await db
        .select()
        .from(processed_events)
        .where(eq(processed_events.event_id, event.correlationId))
        .limit(1);

      if (existing) return;

      const text = [
        `Program: ${title}`,
        `Category: ${category}`,
        description,
        tags.length ? `Tags: ${tags.join(', ')}` : '',
      ]
        .filter(Boolean)
        .join('. ');

      try {
        await embeddingService.generateAndStore({
          entityType: 'program',
          entityId: programId,
          text,
          metadata: { title, category, tags, providerId },
        });

        await db.insert(processed_events).values({
          event_id: event.correlationId,
          event_type: EVENT_NAMES.PROVIDER_PROGRAM_CREATED,
        });

        logger.info({ programId, providerId }, 'Program embedding created from event');
      } catch (error) {
        logger.error({ programId, error }, 'Failed to embed program from event');
      }
    },
  );

  // ── user.gdpr.erasure.requested ──
  // V-W14-1: this event is published when the erasure is REQUESTED, which starts a 30 day grace
  // period the account holder can cancel. It used to erase on receipt (with a payload shape the
  // publisher never sent, so it erased nothing). Erasing here would defeat the grace period, so the
  // handler only records the event. The erasure itself runs from user-provider's orchestrator
  // (POST /internal/gdpr/erase on this service) after the grace period.
  consumer.on<GdprErasurePayload>(
    EVENT_NAMES.GDPR_ERASURE_REQUESTED,
    async (event: EventEnvelope<GdprErasurePayload>) => {
      const [existing] = await db
        .select()
        .from(processed_events)
        .where(eq(processed_events.event_id, event.correlationId))
        .limit(1);
      if (existing) return;
      logger.info(
        { requestId: event.payload.requestId },
        'GDPR erasure requested; nothing erased until the grace period ends',
      );
      await db.insert(processed_events).values({
        event_id: event.correlationId,
        event_type: EVENT_NAMES.GDPR_ERASURE_REQUESTED,
      });
    },
  );

  consumer.start().catch((error) => {
    logger.error({ error }, 'Failed to start event consumer');
  });

  return consumer;
}

export async function stopSubscribers(): Promise<void> {
  if (consumer) {
    await consumer.stop();
    consumer = null;
  }
}
