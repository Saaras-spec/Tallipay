import type { Prisma } from '@tallipay/database';
import {
  isValidUuid,
  PoisonMessageError,
  type ValidatedInboxEnvelope,
} from '../../events/inbox-envelope';
import type {
  InboxEventHandler,
  InboxHandlerContext,
} from './event-handler.interface';
import { scheduleWebhookDeliveriesInTx } from '../../webhooks/webhook-scheduler';

/**
 * Downstream handler for `payment.succeeded`.
 *
 * Responsibilities:
 * - Does NOT re-post ledger transactions or modify `payments.status` (already committed
 *   atomically in Phase 6).
 * - Validates domain consistency if the referenced Payment row exists in PostgreSQL.
 * - Appends an idempotent AuditLog record inside the same DB transaction as the InboxEvent.
 */
export class PaymentSucceededHandler implements InboxEventHandler {
  readonly eventType = 'payment.succeeded' as const;

  async handle(
    tx: Prisma.TransactionClient,
    envelope: ValidatedInboxEnvelope,
    ctx: InboxHandlerContext,
  ): Promise<void> {
    if (envelope.eventType !== 'payment.succeeded') return;

    const { paymentId, amountMinor, currency, ledgerTransactionId, providerRef } =
      envelope.payload;

    if (isValidUuid(paymentId)) {
      const payment = await tx.payment.findUnique({
        where: { id: paymentId },
        select: { id: true, status: true, merchantId: true },
      });

      if (payment) {
        if (envelope.merchantId && payment.merchantId !== envelope.merchantId) {
          throw new PoisonMessageError(
            'PERMANENT_HANDLER_ERROR',
            `payment.succeeded merchantId mismatch for payment ${paymentId}`,
            envelope,
          );
        }
        if (
          payment.status === 'FAILED' ||
          payment.status === 'CANCELLED' ||
          payment.status === 'EXPIRED'
        ) {
          throw new PoisonMessageError(
            'PERMANENT_HANDLER_ERROR',
            `payment.succeeded received for payment ${paymentId} in invalid status ${payment.status}`,
            envelope,
          );
        }
      }
    }

    await tx.auditLog.create({
      data: {
        merchantId: envelope.merchantId,
        action: 'event.payment.succeeded.consumed',
        entityType: 'Payment',
        entityId: isValidUuid(paymentId) ? paymentId : null,
        correlationId: envelope.correlationId,
        metadata: {
          eventId: envelope.eventId,
          consumerGroup: ctx.consumerGroup,
          paymentId,
          amountMinor,
          currency,
          ledgerTransactionId: ledgerTransactionId ?? null,
          providerRef: providerRef ?? null,
        },
      },
    });

    await scheduleWebhookDeliveriesInTx(tx, envelope);
  }
}
