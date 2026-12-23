import { Prisma, type PrismaClient } from '@tallipay/database';
import type { KafkaConsumerConfig } from '@tallipay/config';
import type { StructuredLogger } from '@tallipay/logger';
import type { MetricsRegistry } from '@tallipay/observability';
import {
  derivePoisonEventId,
  isValidUuid,
  parseAndValidateInboxEnvelope,
  PoisonMessageError,
  type ValidatedInboxEnvelope,
} from '../events/inbox-envelope';
import { computeRetryDelayMs } from '../outbox/outbox-publisher.service';
import type { InboxEventHandler } from './handlers/event-handler.interface';

export type InboxOutcomeStatus = 'PROCESSED' | 'DUPLICATE' | 'POISON' | 'FAILED';

export interface InboxProcessResult {
  status: InboxOutcomeStatus;
  shouldCommitOffset: boolean;
  eventId: string;
  attemptCount?: number;
  error?: string;
}

export class InboxService {
  private readonly handlers = new Map<string, InboxEventHandler>();

  constructor(
    private readonly prisma: PrismaClient,
    private readonly config: KafkaConsumerConfig,
    private readonly logger: StructuredLogger,
    private readonly metrics: MetricsRegistry,
    handlers: InboxEventHandler[],
  ) {
    for (const h of handlers) {
      this.handlers.set(h.eventType, h);
    }
  }

  async processRawMessage(
    rawValue: string | null,
    consumerGroup = this.config.groupId,
  ): Promise<InboxProcessResult> {
    const startMs = Date.now();
    this.metrics.incCounter('tallipay_inbox_messages_received_total', 1);

    let envelope: ValidatedInboxEnvelope;
    try {
      envelope = parseAndValidateInboxEnvelope(rawValue);
    } catch (err) {
      if (err instanceof PoisonMessageError) {
        return this.recordPoisonMessage(rawValue, consumerGroup, err);
      }
      throw err;
    }

    const handler = this.handlers.get(envelope.eventType);
    if (!handler) {
      const poisonErr = new PoisonMessageError(
        'UNSUPPORTED_EVENT_TYPE',
        `No handler registered for eventType ${envelope.eventType}`,
        envelope,
      );
      return this.recordPoisonMessage(rawValue, consumerGroup, poisonErr);
    }

    const maxAttempts = Math.max(1, this.config.maxRetries);
    let lastErrorMessage = '';

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      try {
        const txResult = await this.executeInTransaction(
          consumerGroup,
          envelope,
          handler,
          attempt,
        );

        const latencyMs = Date.now() - startMs;
        this.metrics.observeSummary('tallipay_inbox_processing_latency_ms', latencyMs);

        if (txResult.outcome === 'POISON_MAX_RETRIES') {
          this.metrics.incCounter('tallipay_inbox_poison_messages_total', 1);
          this.logger.error('inbox.event.poison', {
            eventId: envelope.eventId,
            eventType: envelope.eventType,
            consumerGroup,
            correlationId: envelope.correlationId,
            reason: 'MAX_RETRIES_EXCEEDED',
            attemptCount: txResult.attemptCount,
          });
          return {
            status: 'POISON',
            shouldCommitOffset: true,
            eventId: envelope.eventId,
            attemptCount: txResult.attemptCount,
            error: '[MAX_RETRIES_EXCEEDED] Exceeded maximum total delivery attempts',
          };
        }

        if (txResult.outcome === 'DUPLICATE') {
          this.metrics.incCounter('tallipay_inbox_duplicates_total', 1);
          this.logger.info('inbox.event.duplicate', {
            eventId: envelope.eventId,
            eventType: envelope.eventType,
            consumerGroup,
            correlationId: envelope.correlationId,
          });
          return {
            status: 'DUPLICATE',
            shouldCommitOffset: true,
            eventId: envelope.eventId,
          };
        }

        this.metrics.incCounter('tallipay_inbox_messages_processed_total', 1);
        this.logger.info('inbox.event.processed', {
          eventId: envelope.eventId,
          eventType: envelope.eventType,
          aggregateId: envelope.aggregateId,
          consumerGroup,
          correlationId: envelope.correlationId,
          attemptCount: txResult.attemptCount,
          latencyMs,
        });

        return {
          status: 'PROCESSED',
          shouldCommitOffset: true,
          eventId: envelope.eventId,
          attemptCount: txResult.attemptCount,
        };
      } catch (err) {
        if (err instanceof PoisonMessageError) {
          return this.recordPoisonMessage(rawValue, consumerGroup, err, envelope);
        }

        lastErrorMessage = (err instanceof Error ? err.message : String(err)).slice(0, 1000);

        if (attempt < maxAttempts) {
          this.metrics.incCounter('tallipay_inbox_retries_total', 1);
          const delayMs = computeRetryDelayMs(
            attempt,
            this.config.baseRetryMs,
            this.config.maxRetryMs,
          );
          this.logger.warn('inbox.event.retry_scheduled', {
            eventId: envelope.eventId,
            eventType: envelope.eventType,
            consumerGroup,
            correlationId: envelope.correlationId,
            attempt,
            maxAttempts,
            delayMs,
            error: lastErrorMessage,
          });
          await new Promise((r) => setTimeout(r, delayMs));
        }
      }
    }

    // Retries exhausted: record FAILED (if PostgreSQL is reachable) and do NOT commit offset.
    this.metrics.incCounter('tallipay_inbox_failures_total', 1);
    this.logger.error('inbox.event.failed', {
      eventId: envelope.eventId,
      eventType: envelope.eventType,
      consumerGroup,
      correlationId: envelope.correlationId,
      attempts: maxAttempts,
      error: lastErrorMessage,
    });

    await this.recordFailedAttempt(consumerGroup, envelope, maxAttempts, lastErrorMessage);

    return {
      status: 'FAILED',
      shouldCommitOffset: false,
      eventId: envelope.eventId,
      attemptCount: maxAttempts,
      error: lastErrorMessage,
    };
  }

  private async executeInTransaction(
    consumerGroup: string,
    envelope: ValidatedInboxEnvelope,
    handler: InboxEventHandler,
    attemptInRun: number,
  ): Promise<
    | { outcome: 'PROCESSED'; attemptCount: number }
    | { outcome: 'DUPLICATE' }
    | { outcome: 'POISON_MAX_RETRIES'; attemptCount: number }
  > {
    return this.prisma.$transaction(async (tx) => {
      const payloadJson = JSON.stringify(envelope);

      const inserted = await tx.$queryRaw<Array<{ id: string; attempt_count: number }>>`
        INSERT INTO inbox_events (
          consumer_group, event_id, event_type, aggregate_type, aggregate_id,
          merchant_id, schema_version, correlation_id, payload, status,
          attempt_count, received_at, created_at, updated_at
        )
        VALUES (
          ${consumerGroup},
          ${envelope.eventId},
          ${envelope.eventType},
          ${envelope.aggregateType},
          ${envelope.aggregateId},
          ${envelope.merchantId}::uuid,
          ${envelope.schemaVersion},
          ${envelope.correlationId},
          ${payloadJson}::jsonb,
          'PROCESSING'::inbox_status,
          0,
          now(),
          now(),
          now()
        )
        ON CONFLICT (consumer_group, event_id) DO NOTHING
        RETURNING id, attempt_count
      `;

      let nextAttemptCount = attemptInRun;

      if (inserted.length === 0) {
        const existing = await tx.$queryRaw<
          Array<{ id: string; status: string; attempt_count: number; last_error: string | null }>
        >`
          SELECT id, status::text AS status, attempt_count, last_error
          FROM inbox_events
          WHERE consumer_group = ${consumerGroup}
            AND event_id = ${envelope.eventId}
          FOR UPDATE
        `;

        const row = existing[0];
        if (row && (row.status === 'PROCESSED' || row.status === 'POISON')) {
          return { outcome: 'DUPLICATE' };
        }

        const maxTotalAttempts = Math.max(
          this.config.maxTotalAttempts,
          this.config.maxRetries,
        );
        if (
          row &&
          row.status === 'FAILED' &&
          row.attempt_count >= maxTotalAttempts
        ) {
          const poisonMsg =
            `[MAX_RETRIES_EXCEEDED] Exceeded ${maxTotalAttempts} total attempts; last error: ${row.last_error ?? 'unknown'}`.slice(
              0,
              1000,
            );
          await tx.$executeRaw`
            UPDATE inbox_events
            SET status = 'POISON'::inbox_status,
                last_error = ${poisonMsg},
                updated_at = now()
            WHERE consumer_group = ${consumerGroup}
              AND event_id = ${envelope.eventId}
          `;
          return { outcome: 'POISON_MAX_RETRIES', attemptCount: row.attempt_count };
        }

        nextAttemptCount = (row?.attempt_count ?? 0) + attemptInRun;
        await tx.$executeRaw`
          UPDATE inbox_events
          SET status = 'PROCESSING'::inbox_status,
              updated_at = now()
          WHERE consumer_group = ${consumerGroup}
            AND event_id = ${envelope.eventId}
        `;
      }

      await handler.handle(tx, envelope, { consumerGroup });

      await tx.$executeRaw`
        UPDATE inbox_events
        SET status = 'PROCESSED'::inbox_status,
            processed_at = now(),
            attempt_count = ${nextAttemptCount},
            last_error = NULL,
            updated_at = now()
        WHERE consumer_group = ${consumerGroup}
          AND event_id = ${envelope.eventId}
      `;

      return { outcome: 'PROCESSED', attemptCount: nextAttemptCount };
    });
  }

  private async recordFailedAttempt(
    consumerGroup: string,
    envelope: ValidatedInboxEnvelope,
    attemptCount: number,
    errorMsg: string,
  ): Promise<void> {
    try {
      const payloadJson = JSON.stringify(envelope);
      await this.prisma.$executeRaw`
        INSERT INTO inbox_events (
          consumer_group, event_id, event_type, aggregate_type, aggregate_id,
          merchant_id, schema_version, correlation_id, payload, status,
          attempt_count, last_error, received_at, created_at, updated_at
        )
        VALUES (
          ${consumerGroup},
          ${envelope.eventId},
          ${envelope.eventType},
          ${envelope.aggregateType},
          ${envelope.aggregateId},
          ${envelope.merchantId}::uuid,
          ${envelope.schemaVersion},
          ${envelope.correlationId},
          ${payloadJson}::jsonb,
          'FAILED'::inbox_status,
          ${attemptCount},
          ${errorMsg},
          now(),
          now(),
          now()
        )
        ON CONFLICT (consumer_group, event_id) DO UPDATE
        SET status = CASE
              WHEN inbox_events.status = 'PROCESSED' THEN 'PROCESSED'::inbox_status
              WHEN inbox_events.status = 'POISON' THEN 'POISON'::inbox_status
              ELSE 'FAILED'::inbox_status
            END,
            attempt_count = inbox_events.attempt_count + EXCLUDED.attempt_count,
            last_error = EXCLUDED.last_error,
            updated_at = now()
      `;
    } catch (dbErr) {
      this.logger.error('inbox.record_failed_attempt.db_error', {
        eventId: envelope.eventId,
        consumerGroup,
        error: dbErr instanceof Error ? dbErr.message : String(dbErr),
      });
    }
  }

  private async recordPoisonMessage(
    rawValue: string | null,
    consumerGroup: string,
    err: PoisonMessageError,
    validated?: ValidatedInboxEnvelope,
  ): Promise<InboxProcessResult> {
    const partial = validated ?? err.partialEnvelope;
    const eventId = derivePoisonEventId(rawValue, partial);
    const eventType = partial?.eventType ?? 'unknown';
    const aggregateType = partial?.aggregateType ?? null;
    const aggregateId = partial?.aggregateId ?? null;
    const merchantId =
      partial?.merchantId && isValidUuid(partial.merchantId)
        ? partial.merchantId
        : null;
    const schemaVersion =
      typeof partial?.schemaVersion === 'number' &&
      Number.isInteger(partial.schemaVersion)
        ? partial.schemaVersion
        : null;
    const correlationId = partial?.correlationId ?? null;
    const lastError = `[${err.reason}] ${err.message}`.slice(0, 1000);

    let storedPayload: Prisma.InputJsonValue = { rawValue: rawValue ?? null };
    if (rawValue) {
      try {
        const parsed = JSON.parse(rawValue);
        if (parsed !== null && typeof parsed === 'object') {
          storedPayload = parsed as Prisma.InputJsonValue;
        }
      } catch {
        // Keep rawValue wrapper for invalid JSON
      }
    }

    try {
      const payloadJson = JSON.stringify(storedPayload);
      const existing = await this.prisma.$queryRaw<Array<{ status: string }>>`
        SELECT status::text AS status
        FROM inbox_events
        WHERE consumer_group = ${consumerGroup}
          AND event_id = ${eventId}
      `;
      if (existing[0]?.status === 'PROCESSED' || existing[0]?.status === 'POISON') {
        this.metrics.incCounter('tallipay_inbox_duplicates_total', 1);
        return {
          status: 'DUPLICATE',
          shouldCommitOffset: true,
          eventId,
        };
      }

      await this.prisma.$executeRaw`
        INSERT INTO inbox_events (
          consumer_group, event_id, event_type, aggregate_type, aggregate_id,
          merchant_id, schema_version, correlation_id, payload, status,
          attempt_count, last_error, received_at, created_at, updated_at
        )
        VALUES (
          ${consumerGroup},
          ${eventId},
          ${eventType},
          ${aggregateType},
          ${aggregateId},
          ${merchantId}::uuid,
          ${schemaVersion},
          ${correlationId},
          ${payloadJson}::jsonb,
          'POISON'::inbox_status,
          1,
          ${lastError},
          now(),
          now(),
          now()
        )
        ON CONFLICT (consumer_group, event_id) DO UPDATE
        SET status = CASE
              WHEN inbox_events.status = 'PROCESSED' THEN 'PROCESSED'::inbox_status
              ELSE 'POISON'::inbox_status
            END,
            attempt_count = inbox_events.attempt_count + 1,
            last_error = EXCLUDED.last_error,
            updated_at = now()
      `;
    } catch (dbErr) {
      // If Postgres is unreachable, do NOT commit offset so poison classification can run when DB recovers.
      this.metrics.incCounter('tallipay_inbox_failures_total', 1);
      this.logger.error('inbox.poison_persist_failed', {
        eventId,
        consumerGroup,
        correlationId: correlationId ?? undefined,
        error: dbErr instanceof Error ? dbErr.message : String(dbErr),
      });
      return {
        status: 'FAILED',
        shouldCommitOffset: false,
        eventId,
        error: lastError,
      };
    }

    this.metrics.incCounter('tallipay_inbox_poison_messages_total', 1);
    this.logger.error('inbox.event.poison', {
      eventId,
      eventType,
      consumerGroup,
      correlationId: correlationId ?? undefined,
      reason: err.reason,
      error: lastError,
    });

    return {
      status: 'POISON',
      shouldCommitOffset: true,
      eventId,
      attemptCount: 1,
      error: lastError,
    };
  }
}
