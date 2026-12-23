import crypto from 'node:crypto';
import type { OutboxWorkerConfig } from '@tallipay/config';
import type { OutboxStatus, PrismaClient } from '@tallipay/database';
import type { StructuredLogger } from '@tallipay/logger';
import type { MetricsRegistry } from '@tallipay/observability';
import { buildOutboxEnvelope } from '../events/outbox-envelope';
import type { EventPublisher } from '../kafka/kafka-producer';
import { MalformedOutboxEventError, resolveKafkaTopic } from '../topics';

export interface ClaimedOutboxRow {
  id: string;
  merchant_id: string | null;
  aggregate_type: string;
  aggregate_id: string;
  event_type: string;
  schema_version: number;
  correlation_id: string;
  payload: unknown;
  status: OutboxStatus;
  attempt_count: number;
  created_at: Date;
  prev_status: OutboxStatus;
}

export interface OutboxSweepResult {
  claimed: number;
  published: number;
  failed: number;
  dlq: number;
  expiredClaims: number;
}

export function computeRetryDelayMs(
  attemptCount: number,
  baseMs: number,
  maxMs: number,
  jitterFactor = 0.75 + Math.random() * 0.5,
): number {
  const exp = Math.min(baseMs * Math.pow(2, Math.max(0, attemptCount - 1)), maxMs);
  return Math.max(10, Math.round(exp * jitterFactor));
}

export class OutboxPublisherService {
  readonly workerId: string;

  constructor(
    private readonly prisma: PrismaClient,
    private readonly publisher: EventPublisher,
    private readonly config: OutboxWorkerConfig,
    private readonly logger: StructuredLogger,
    private readonly metrics: MetricsRegistry,
    workerId?: string,
  ) {
    this.workerId = workerId ?? `outbox-${crypto.randomUUID().slice(0, 8)}`;
  }

  /**
   * Claims eligible PENDING/FAILED events and expired PROCESSING leases
   * using FOR UPDATE SKIP LOCKED in a short PostgreSQL transaction.
   */
  async claimBatch(): Promise<ClaimedOutboxRow[]> {
    return this.prisma.$transaction(async (tx) => {
      const candidates = await tx.$queryRaw<Array<{ id: string; prev_status: OutboxStatus }>>`
        SELECT id, status AS prev_status
        FROM outbox_events
        WHERE (
          (status IN ('PENDING', 'FAILED') AND (next_retry_at IS NULL OR next_retry_at <= now()))
          OR
          (status = 'PROCESSING' AND lease_expires_at IS NOT NULL AND lease_expires_at <= now())
        )
        ORDER BY created_at ASC
        LIMIT ${this.config.batchSize}
        FOR UPDATE SKIP LOCKED
      `;

      if (candidates.length === 0) {
        return [];
      }

      this.metrics.incCounter(
        'tallipay_outbox_events_discovered_total',
        candidates.length,
      );

      const claimed: ClaimedOutboxRow[] = [];
      for (const c of candidates) {
        if (c.prev_status === 'PROCESSING') {
          this.metrics.incCounter('tallipay_outbox_expired_claims_total', 1);
          this.logger.warn('outbox.claim.expired_recovered', {
            eventId: c.id,
            workerId: this.workerId,
          });
        }

        const updated = await tx.$queryRaw<Array<Omit<ClaimedOutboxRow, 'prev_status'>>>`
          UPDATE outbox_events
          SET
            status = 'PROCESSING',
            claimed_by = ${this.workerId},
            claimed_at = now(),
            lease_expires_at = now() + (${this.config.leaseMs} * interval '1 millisecond')
          WHERE id = ${c.id}::uuid
          RETURNING
            id, merchant_id, aggregate_type, aggregate_id, event_type,
            schema_version, correlation_id, payload, status, attempt_count, created_at
        `;

        if (updated[0]) {
          claimed.push({ ...updated[0], prev_status: c.prev_status });
        }
      }

      this.metrics.incCounter('tallipay_outbox_events_claimed_total', claimed.length);
      return claimed;
    });
  }

  async runOnce(): Promise<OutboxSweepResult> {
    const pendingCount = await this.prisma.outboxEvent.count({
      where: { status: { in: ['PENDING', 'FAILED', 'PROCESSING'] } },
    });
    this.metrics.setGauge('tallipay_outbox_pending_events', pendingCount);

    const claimed = await this.claimBatch();
    let published = 0;
    let failed = 0;
    let dlq = 0;
    let expiredClaims = 0;

    for (const row of claimed) {
      if (row.prev_status === 'PROCESSING') {
        expiredClaims += 1;
      }

      const startMs = Date.now();
      try {
        const topic = resolveKafkaTopic(row.event_type);
        const envelope = buildOutboxEnvelope({
          id: row.id,
          merchantId: row.merchant_id,
          aggregateType: row.aggregate_type,
          aggregateId: row.aggregate_id,
          eventType: row.event_type,
          schemaVersion: row.schema_version,
          correlationId: row.correlation_id,
          payload: row.payload,
          createdAt: row.created_at,
        });

        // Publish OUTSIDE any PostgreSQL transaction and wait for broker ack
        await this.publisher.publish({
          topic,
          key: envelope.aggregateId,
          value: JSON.stringify(envelope),
          headers: {
            eventId: envelope.eventId,
            eventType: envelope.eventType,
            correlationId: envelope.correlationId,
            schemaVersion: String(envelope.schemaVersion),
          },
        });

        // Mark PUBLISHED only after Kafka broker acknowledges
        const marked = await this.prisma.outboxEvent.updateMany({
          where: {
            id: row.id,
            status: 'PROCESSING',
            claimedBy: this.workerId,
          },
          data: {
            status: 'PUBLISHED',
            publishedAt: new Date(),
            claimedBy: null,
            claimedAt: null,
            leaseExpiresAt: null,
            lastError: null,
          },
        });

        const latencyMs = Date.now() - startMs;
        this.metrics.observeSummary('tallipay_outbox_publish_latency_ms', latencyMs);
        this.metrics.incCounter('tallipay_outbox_events_published_total', 1);
        published += 1;

        this.logger.info('outbox.event.published', {
          eventId: row.id,
          eventType: row.event_type,
          topic,
          aggregateId: row.aggregate_id,
          correlationId: row.correlation_id,
          latencyMs,
          updatedRows: marked.count,
        });
      } catch (err) {
        const errMsg = (err instanceof Error ? err.message : String(err)).slice(0, 1000);
        const nextAttempt = row.attempt_count + 1;
        const isMalformed = err instanceof MalformedOutboxEventError;
        const moveToDlq = isMalformed || nextAttempt >= this.config.maxRetries;

        if (moveToDlq) {
          await this.prisma.outboxEvent.updateMany({
            where: { id: row.id, status: 'PROCESSING', claimedBy: this.workerId },
            data: {
              status: 'DLQ',
              attemptCount: nextAttempt,
              lastError: errMsg,
              claimedBy: null,
              claimedAt: null,
              leaseExpiresAt: null,
              nextRetryAt: null,
            },
          });
          dlq += 1;
          this.metrics.incCounter('tallipay_outbox_events_failed_total', 1);
          this.logger.error('outbox.event.dlq', {
            eventId: row.id,
            eventType: row.event_type,
            correlationId: row.correlation_id,
            attemptCount: nextAttempt,
            isMalformed,
            error: errMsg,
          });
        } else {
          const delayMs = computeRetryDelayMs(
            nextAttempt,
            this.config.baseRetryMs,
            this.config.maxRetryMs,
          );
          const nextRetryAt = new Date(Date.now() + delayMs);

          await this.prisma.outboxEvent.updateMany({
            where: { id: row.id, status: 'PROCESSING', claimedBy: this.workerId },
            data: {
              status: 'FAILED',
              attemptCount: nextAttempt,
              lastError: errMsg,
              nextRetryAt,
              claimedBy: null,
              claimedAt: null,
              leaseExpiresAt: null,
            },
          });
          failed += 1;
          this.metrics.incCounter('tallipay_outbox_events_failed_total', 1);
          this.metrics.incCounter('tallipay_outbox_retry_attempts_total', 1);
          this.logger.warn('outbox.event.retry_scheduled', {
            eventId: row.id,
            eventType: row.event_type,
            correlationId: row.correlation_id,
            attemptCount: nextAttempt,
            nextRetryAt: nextRetryAt.toISOString(),
            error: errMsg,
          });
        }
      }
    }

    return {
      claimed: claimed.length,
      published,
      failed,
      dlq,
      expiredClaims,
    };
  }
}
