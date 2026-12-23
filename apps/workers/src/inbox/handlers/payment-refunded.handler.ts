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
 * Downstream handler for `payment.refunded`.
 *
 * Responsibilities:
 * - Does NOT re-post REFUND ledger entries or increment `payments.refunded_minor`
 *   (already committed atomically in Phase 7).
 * - Validates domain consistency if the referenced Refund row exists in PostgreSQL.
 * - Appends an idempotent AuditLog record inside the same DB transaction as the InboxEvent.
 */
export class PaymentRefundedHandler implements InboxEventHandler {
  readonly eventType = 'payment.refunded' as const;

  async handle(
    tx: Prisma.TransactionClient,
    envelope: ValidatedInboxEnvelope,
    ctx: InboxHandlerContext,
  ): Promise<void> {
    if (envelope.eventType !== 'payment.refunded') return;

    const {
      refundId,
      paymentId,
      amountMinor,
      currency,
      ledgerTransactionId,
      providerRefundRef,
    } = envelope.payload;

    if (isValidUuid(refundId)) {
      const refund = await tx.refund.findUnique({
        where: { id: refundId },
        select: { id: true, status: true, merchantId: true, paymentId: true },
      });

      if (refund) {
        if (envelope.merchantId && refund.merchantId !== envelope.merchantId) {
          throw new PoisonMessageError(
            'PERMANENT_HANDLER_ERROR',
            `payment.refunded merchantId mismatch for refund ${refundId}`,
            envelope,
          );
        }
        if (refund.status === 'FAILED') {
          throw new PoisonMessageError(
            'PERMANENT_HANDLER_ERROR',
            `payment.refunded received for FAILED refund ${refundId}`,
            envelope,
          );
        }
      }
    }

    await tx.auditLog.create({
      data: {
        merchantId: envelope.merchantId,
        action: 'event.payment.refunded.consumed',
        entityType: 'Refund',
        entityId: isValidUuid(refundId) ? refundId : null,
        correlationId: envelope.correlationId,
        metadata: {
          eventId: envelope.eventId,
          consumerGroup: ctx.consumerGroup,
          refundId,
          paymentId,
          amountMinor,
          currency,
          ledgerTransactionId: ledgerTransactionId ?? null,
          providerRefundRef: providerRefundRef ?? null,
        },
      },
    });

    await scheduleWebhookDeliveriesInTx(tx, envelope);
  }
}
