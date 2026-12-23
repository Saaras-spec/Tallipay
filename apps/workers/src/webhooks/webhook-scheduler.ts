import type { Prisma } from '@tallipay/database';
import type { MetricsRegistry } from '@tallipay/observability';
import {
  isValidUuid,
  type ValidatedInboxEnvelope,
} from '../events/inbox-envelope';

/**
 * Atomically schedules durable `webhook_deliveries` rows inside the caller's
 * PostgreSQL inbox transaction. Never performs HTTP I/O inside the DB transaction.
 */
export async function scheduleWebhookDeliveriesInTx(
  tx: Prisma.TransactionClient,
  envelope: ValidatedInboxEnvelope,
  metrics?: MetricsRegistry,
): Promise<number> {
  if (!envelope.merchantId || !isValidUuid(envelope.eventId)) {
    return 0;
  }

  // Verify the referenced outbox_events row exists for this merchant (composite FK).
  const outboxExists = await tx.outboxEvent.findFirst({
    where: { id: envelope.eventId, merchantId: envelope.merchantId },
    select: { id: true },
  });
  if (!outboxExists) {
    return 0;
  }

  const endpoints = await tx.webhookEndpoint.findMany({
    where: {
      merchantId: envelope.merchantId,
      isActive: true,
      subscribedEvents: { has: envelope.eventType },
    },
    select: { id: true, secretVersion: true, secretEncrypted: true },
  });

  if (endpoints.length === 0) {
    return 0;
  }

  const payloadJson = JSON.stringify(envelope);
  let scheduled = 0;

  for (const ep of endpoints) {
    const inserted = await tx.$queryRaw<Array<{ id: string }>>`
      INSERT INTO webhook_deliveries (
        endpoint_id, merchant_id, outbox_event_id, event_type, secret_version,
        signing_secret_encrypted, payload, correlation_id, status, attempt_count,
        attempt_history, next_retry_at, created_at, updated_at
      )
      VALUES (
        ${ep.id}::uuid,
        ${envelope.merchantId}::uuid,
        ${envelope.eventId}::uuid,
        ${envelope.eventType},
        ${ep.secretVersion},
        ${ep.secretEncrypted},
        ${payloadJson}::jsonb,
        ${envelope.correlationId},
        'PENDING'::webhook_delivery_status,
        0,
        '[]'::jsonb,
        now(),
        now(),
        now()
      )
      ON CONFLICT (endpoint_id, outbox_event_id) DO NOTHING
      RETURNING id
    `;

    if (inserted.length > 0) {
      scheduled += 1;
    }
  }

  if (scheduled > 0 && metrics) {
    metrics.incCounter('tallipay_webhook_deliveries_scheduled_total', scheduled);
  }

  return scheduled;
}
