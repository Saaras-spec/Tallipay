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
  lease_token: string;
  created_at: Date;
  prev_status: OutboxStatus;
}

export interface OutboxSweepResult {
  claimed: number;
  published: number;
  failed: number;
  dlq: number;
  expiredClaims: number;
  staleIgnored: number;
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
   * Claims eligible head-of-line events per aggregate_id (FIFO ordering)
   * using FOR UPDATE SKIP LOCKED and a unique per-claim lease_token.
   * Unrelated aggregates are claimed and published concurrently.
   */
  async claimBatch(): Promise<ClaimedOutboxRow[]> {
    return this.prisma.$transaction(async (tx) => {
      const candidates = await tx.$queryRaw<Array<{ id: string; prev_status: OutboxStatus }>>`
        SELECT o.id, o.status AS prev_status
        FROM outbox_events o
        WHERE (
          (o.status IN ('PENDING', 'FAILED') AND (o.next_retry_at IS NULL OR o.next_retry_at <= now()))
          OR
          (o.status = 'PROCESSING' AND o.lease_expires_at IS NOT NULL AND o.lease_expires_at <= now())
        )
        AND NOT EXISTS (
          SELECT 1
          FROM outbox_events older
          WHERE older.aggregate_id = o.aggregate_id
            AND older.status <> 'PUBLISHED'
            AND (
              older.created_at < o.created_at
              OR (older.created_at = o.created_at AND older.id < o.id)
            )
        )
        ORDER BY o.created_at ASC, o.id ASC
        LIMIT ${this.config.batchSize}
        FOR UPDATE OF o SKIP LOCKED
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

        const leaseToken = crypto.randomUUID();
        const updated = await tx.$queryRaw<Array<Omit<ClaimedOutboxRow, 'prev_status'>>>`
          UPDATE outbox_events
          SET
            status = 'PROCESSING',
            claimed_by = ${this.workerId},
            lease_token = ${leaseToken}::uuid,
            claimed_at = now(),
            lease_expires_at = now() + (${this.config.leaseMs} * interval '1 millisecond')
          WHERE id = ${c.id}::uuid
          RETURNING
            id, merchant_id, aggregate_type, aggregate_id, event_type,
            schema_version, correlation_id, payload, status, attempt_count,
            lease_token::text AS lease_token, created_at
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
    return this.publishClaimedBatch(claimed);
  }

  /**
   * Publishes an already-claimed batch outside any DB transaction and finalizes
   * each row strictly guarded by (id, status='PROCESSING', claimed_by, lease_token).
   */
  async publishClaimedBatch(claimed: ClaimedOutboxRow[]): Promise<OutboxSweepResult> {
    let published = 0;
    let failed = 0;
    let dlq = 0;
    let expiredClaims = 0;
    let staleIgnored = 0;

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

        // Guarded by lease_token so a stale worker can NEVER overwrite a newer worker's state
        const marked = await this.prisma.outboxEvent.updateMany({
          where: {
            id: row.id,
            status: 'PROCESSING',
            claimedBy: this.workerId,
            leaseToken: row.lease_token,
          },
          data: {
            status: 'PUBLISHED',
            publishedAt: new Date(),
            claimedBy: null,
            leaseToken: null,
            claimedAt: null,
            leaseExpiresAt: null,
            lastError: null,
          },
        });

        if (marked.count === 0) {
          staleIgnored += 1;
          this.metrics.incCounter('tallipay_outbox_stale_worker_ignored_total', 1);
          this.logger.warn('outbox.claim.stale_worker_ignored', {
            eventId: row.id,
            workerId: this.workerId,
            leaseToken: row.lease_token,
          });
          continue;
        }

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
        });
      } catch (err) {
        const errMsg = (err instanceof Error ? err.message : String(err)).slice(0, 1000);
        const nextAttempt = row.attempt_count + 1;
        const isMalformed = err instanceof MalformedOutboxEventError;
        const moveToDlq = isMalformed || nextAttempt >= this.config.maxRetries;

        if (moveToDlq) {
          const updated = await this.prisma.outboxEvent.updateMany({
            where: {
              id: row.id,
              status: 'PROCESSING',
              claimedBy: this.workerId,
              leaseToken: row.lease_token,
            },
            data: {
              status: 'DLQ',
              attemptCount: nextAttempt,
              lastError: errMsg,
              failedAt: new Date(),
              claimedBy: null,
              leaseToken: null,
              claimedAt: null,
              leaseExpiresAt: null,
              nextRetryAt: null,
            },
          });

          if (updated.count === 0) {
            staleIgnored += 1;
            this.metrics.incCounter('tallipay_outbox_stale_worker_ignored_total', 1);
            this.logger.warn('outbox.claim.stale_worker_ignored', {
              eventId: row.id,
              workerId: this.workerId,
            });
            continue;
          }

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

          const updated = await this.prisma.outboxEvent.updateMany({
            where: {
              id: row.id,
              status: 'PROCESSING',
              claimedBy: this.workerId,
              leaseToken: row.lease_token,
            },
            data: {
              status: 'FAILED',
              attemptCount: nextAttempt,
              lastError: errMsg,
              failedAt: new Date(),
              nextRetryAt,
              claimedBy: null,
              leaseToken: null,
              claimedAt: null,
              leaseExpiresAt: null,
            },
          });

          if (updated.count === 0) {
            staleIgnored += 1;
            this.metrics.incCounter('tallipay_outbox_stale_worker_ignored_total', 1);
            this.logger.warn('outbox.claim.stale_worker_ignored', {
              eventId: row.id,
              workerId: this.workerId,
            });
            continue;
          }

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
      staleIgnored,
    };
  }
}
