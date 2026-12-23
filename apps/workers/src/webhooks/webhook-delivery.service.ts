import crypto from 'node:crypto';
import type { Prisma, PrismaClient, WebhookDeliveryStatus } from '@tallipay/database';
import type { WebhookWorkerConfig } from '@tallipay/config';
import type { StructuredLogger } from '@tallipay/logger';
import type { MetricsRegistry } from '@tallipay/observability';
import {
  decryptWebhookSecret,
  signWebhookPayload,
  WEBHOOK_HEADERS,
  type DnsLookupAllFn,
} from '@tallipay/shared';
import { computeRetryDelayMs } from '../outbox/outbox-publisher.service';
import { assertWebhookDeliveryTransition } from './webhook-delivery-state-machine';
import {
  deliverPinnedWebhookHttp,
  sanitizeWebhookText,
  WebhookHttpError,
  type WebhookHttpRequestOptions,
  type WebhookHttpResponse,
} from './webhook-http-client';

export interface ClaimedWebhookDeliveryRow {
  id: string;
  endpoint_id: string;
  merchant_id: string;
  outbox_event_id: string;
  event_type: string;
  secret_version: number | null;
  payload: unknown;
  correlation_id: string | null;
  status: WebhookDeliveryStatus;
  attempt_count: number;
  attempt_history: unknown;
  lease_token: string;
  prev_status: WebhookDeliveryStatus;
}

export interface WebhookSweepResult {
  claimed: number;
  succeeded: number;
  retried: number;
  failed: number;
  expiredClaims: number;
  staleIgnored: number;
}

export type WebhookHttpDeliverer = (
  opts: WebhookHttpRequestOptions,
) => Promise<WebhookHttpResponse>;

function isRetryableHttpStatus(status: number): boolean {
  return status === 408 || status === 429 || (status >= 500 && status <= 599);
}

export class WebhookDeliveryService {
  private readonly httpDeliverer: WebhookHttpDeliverer;
  private readonly dnsLookup?: DnsLookupAllFn;

  constructor(
    private readonly prisma: PrismaClient,
    private readonly config: WebhookWorkerConfig,
    private readonly encryptionKey: Buffer,
    private readonly logger: StructuredLogger,
    private readonly metrics: MetricsRegistry,
    private readonly workerId = `webhook-worker-${crypto.randomUUID().slice(0, 8)}`,
    httpDeliverer?: WebhookHttpDeliverer,
    dnsLookup?: DnsLookupAllFn,
  ) {
    this.httpDeliverer = httpDeliverer ?? deliverPinnedWebhookHttp;
    this.dnsLookup = dnsLookup;
  }

  async claimBatch(): Promise<ClaimedWebhookDeliveryRow[]> {
    return this.prisma.$transaction(async (tx) => {
      const candidates = await tx.$queryRaw<
        Array<{ id: string; prev_status: WebhookDeliveryStatus }>
      >`
        SELECT d.id, d.status::text AS prev_status
        FROM webhook_deliveries d
        WHERE (
          (d.status = 'PENDING'::webhook_delivery_status AND (d.next_retry_at IS NULL OR d.next_retry_at <= now()))
          OR
          (d.status = 'PROCESSING'::webhook_delivery_status AND d.lease_expires_at IS NOT NULL AND d.lease_expires_at <= now())
        )
        ORDER BY d.created_at ASC, d.id ASC
        LIMIT ${this.config.batchSize}
        FOR UPDATE OF d SKIP LOCKED
      `;

      if (candidates.length === 0) {
        return [];
      }

      const claimed: ClaimedWebhookDeliveryRow[] = [];
      for (const c of candidates) {
        assertWebhookDeliveryTransition(c.prev_status, 'PROCESSING');

        if (c.prev_status === 'PROCESSING') {
          this.metrics.incCounter('tallipay_webhook_expired_claims_total', 1);
          this.logger.warn('webhook.delivery.expired_lease_recovered', {
            deliveryId: c.id,
            workerId: this.workerId,
          });
        }

        const leaseToken = crypto.randomUUID();
        const updated = await tx.$queryRaw<
          Array<Omit<ClaimedWebhookDeliveryRow, 'prev_status'>>
        >`
          UPDATE webhook_deliveries
          SET
            status = 'PROCESSING'::webhook_delivery_status,
            claimed_by = ${this.workerId},
            lease_token = ${leaseToken}::uuid,
            claimed_at = now(),
            lease_expires_at = now() + (${this.config.leaseMs} * interval '1 millisecond'),
            updated_at = now()
          WHERE id = ${c.id}::uuid
          RETURNING
            id, endpoint_id, merchant_id, outbox_event_id, event_type,
            secret_version, payload, correlation_id, status::text AS status,
            attempt_count, attempt_history, lease_token::text AS lease_token
        `;

        if (updated[0]) {
          claimed.push({ ...updated[0], prev_status: c.prev_status });
        }
      }

      return claimed;
    });
  }

  async runOnce(): Promise<WebhookSweepResult> {
    const claimed = await this.claimBatch();
    return this.deliverClaimedBatch(claimed);
  }

  async deliverClaimedBatch(
    claimed: ClaimedWebhookDeliveryRow[],
  ): Promise<WebhookSweepResult> {
    let succeeded = 0;
    let retried = 0;
    let failed = 0;
    let expiredClaims = 0;
    let staleIgnored = 0;

    for (const row of claimed) {
      if (row.prev_status === 'PROCESSING') {
        expiredClaims += 1;
      }

      const startMs = Date.now();
      this.metrics.incCounter('tallipay_webhook_attempts_total', 1);
      const nextAttempt = row.attempt_count + 1;
      const existingHistory = Array.isArray(row.attempt_history)
        ? (row.attempt_history as Array<Record<string, unknown>>)
        : [];

      const endpoint = await this.prisma.webhookEndpoint.findFirst({
        where: { id: row.endpoint_id, merchantId: row.merchant_id },
      });

      let nextStatus: WebhookDeliveryStatus;
      let httpStatus: number | null = null;
      let responseBody: string | null = null;
      let errorMsg: string | null = null;
      let nextRetryAt: Date | null = null;
      let deliveredAt: Date | null = null;

      if (!endpoint || !endpoint.isActive) {
        nextStatus = 'FAILED';
        errorMsg = 'Webhook endpoint is inactive or not found';
      } else {
        try {
          const usePreviousSecret =
            row.secret_version !== null &&
            row.secret_version === endpoint.secretVersion - 1 &&
            endpoint.previousSecretEncrypted !== null &&
            endpoint.previousSecretExpiresAt !== null &&
            endpoint.previousSecretExpiresAt.getTime() > Date.now();

          const encryptedSecret = usePreviousSecret
            ? endpoint.previousSecretEncrypted!
            : endpoint.secretEncrypted;

          const secret = decryptWebhookSecret(
            encryptedSecret,
            this.encryptionKey,
          );
          const rawBody = JSON.stringify(row.payload ?? {});
          const timestamp = Math.floor(Date.now() / 1000);
          const signature = signWebhookPayload(secret, timestamp, rawBody);

          const res = await this.httpDeliverer({
            url: endpoint.url,
            body: rawBody,
            headers: {
              'Content-Type': 'application/json',
              [WEBHOOK_HEADERS.EVENT_ID]: row.outbox_event_id,
              [WEBHOOK_HEADERS.EVENT_TYPE]: row.event_type,
              [WEBHOOK_HEADERS.TIMESTAMP]: String(timestamp),
              [WEBHOOK_HEADERS.SIGNATURE]: signature,
            },
            connectTimeoutMs: this.config.connectTimeoutMs,
            requestTimeoutMs: this.config.requestTimeoutMs,
            maxResponseBytes: this.config.maxResponseBytes,
            allowInsecureHttp: this.config.allowInsecureHttp,
            allowPrivateNetworkForTest: this.config.allowPrivateNetworkForTest,
            dnsLookup: this.dnsLookup,
          });

          httpStatus = res.statusCode;
          responseBody = res.body || null;

          if (res.statusCode >= 200 && res.statusCode < 300) {
            this.metrics.incCounter('tallipay_webhook_http_2xx_total', 1);
            nextStatus = 'SUCCEEDED';
            deliveredAt = new Date();
          } else {
            if (res.statusCode >= 400 && res.statusCode < 500) {
              this.metrics.incCounter('tallipay_webhook_http_4xx_total', 1);
            } else if (res.statusCode >= 500) {
              this.metrics.incCounter('tallipay_webhook_http_5xx_total', 1);
            }

            errorMsg = `Merchant endpoint responded with HTTP ${res.statusCode}`;
            if (
              isRetryableHttpStatus(res.statusCode) &&
              nextAttempt < this.config.maxAttempts
            ) {
              nextStatus = 'PENDING';
              const delayMs = computeRetryDelayMs(
                nextAttempt,
                this.config.baseRetryMs,
                this.config.maxRetryMs,
              );
              nextRetryAt = new Date(Date.now() + delayMs);
            } else {
              nextStatus = 'FAILED';
            }
          }
        } catch (err) {
          const isHttpErr = err instanceof WebhookHttpError;
          const retryable = isHttpErr ? err.retryable : false;
          errorMsg = sanitizeWebhookText(
            err instanceof Error ? err.message : String(err),
          );

          if (retryable && nextAttempt < this.config.maxAttempts) {
            nextStatus = 'PENDING';
            const delayMs = computeRetryDelayMs(
              nextAttempt,
              this.config.baseRetryMs,
              this.config.maxRetryMs,
            );
            nextRetryAt = new Date(Date.now() + delayMs);
          } else {
            nextStatus = 'FAILED';
          }
        }
      }

      assertWebhookDeliveryTransition('PROCESSING', nextStatus);

      const latencyMs = Date.now() - startMs;
      this.metrics.observeSummary('tallipay_webhook_delivery_latency_ms', latencyMs);

      const attemptRecord = {
        attemptNumber: nextAttempt,
        timestamp: new Date().toISOString(),
        httpStatus,
        outcome: nextStatus === 'SUCCEEDED' ? 'SUCCEEDED' : nextStatus === 'PENDING' ? 'RETRY_SCHEDULED' : 'FAILED',
        error: errorMsg,
        latencyMs,
      };
      const updatedHistory = [...existingHistory, attemptRecord] as Prisma.InputJsonValue;

      const updated = await this.prisma.webhookDelivery.updateMany({
        where: {
          id: row.id,
          status: 'PROCESSING',
          claimedBy: this.workerId,
          leaseToken: row.lease_token,
        },
        data: {
          status: nextStatus,
          attemptCount: nextAttempt,
          attemptHistory: updatedHistory,
          lastHttpStatus: httpStatus,
          lastError: errorMsg,
          lastResponseBody: responseBody,
          lastAttemptAt: new Date(),
          nextRetryAt,
          deliveredAt,
          claimedBy: null,
          leaseToken: null,
          claimedAt: null,
          leaseExpiresAt: null,
        },
      });

      if (updated.count === 0) {
        staleIgnored += 1;
        this.metrics.incCounter('tallipay_webhook_stale_worker_ignored_total', 1);
        this.logger.warn('webhook.delivery.stale_worker_ignored', {
          deliveryId: row.id,
          eventId: row.outbox_event_id,
          merchantId: row.merchant_id,
          correlationId: row.correlation_id ?? undefined,
          attemptNumber: nextAttempt,
          workerId: this.workerId,
        });
        continue;
      }

      if (nextStatus === 'SUCCEEDED') {
        succeeded += 1;
        this.metrics.incCounter('tallipay_webhook_deliveries_succeeded_total', 1);
        this.logger.info('webhook.delivery.succeeded', {
          deliveryId: row.id,
          eventId: row.outbox_event_id,
          merchantId: row.merchant_id,
          correlationId: row.correlation_id ?? undefined,
          attemptNumber: nextAttempt,
          httpStatus,
          latencyMs,
        });
      } else if (nextStatus === 'PENDING') {
        retried += 1;
        this.metrics.incCounter('tallipay_webhook_retries_total', 1);
        this.logger.warn('webhook.delivery.retry_scheduled', {
          deliveryId: row.id,
          eventId: row.outbox_event_id,
          merchantId: row.merchant_id,
          correlationId: row.correlation_id ?? undefined,
          attemptNumber: nextAttempt,
          httpStatus,
          nextRetryAt: nextRetryAt?.toISOString(),
          error: errorMsg ?? undefined,
        });
      } else {
        failed += 1;
        this.metrics.incCounter('tallipay_webhook_deliveries_failed_total', 1);
        this.logger.error('webhook.delivery.failed', {
          deliveryId: row.id,
          eventId: row.outbox_event_id,
          merchantId: row.merchant_id,
          correlationId: row.correlation_id ?? undefined,
          attemptNumber: nextAttempt,
          httpStatus,
          error: errorMsg ?? undefined,
        });
      }
    }

    return {
      claimed: claimed.length,
      succeeded,
      retried,
      failed,
      expiredClaims,
      staleIgnored,
    };
  }
}
