import { Injectable, Logger } from '@nestjs/common';
import type { PaymentStatus } from '@tallipay/database';
import { PrismaService } from '../../database/database.module';
import { AuditService } from '../audit/audit.module';
import { assertPaymentTransition } from './payment-state-machine';

@Injectable()
export class PaymentExpirationService {
  private readonly logger = new Logger(PaymentExpirationService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly auditService: AuditService,
  ) {}

  /**
   * Expires stale CREATED or PENDING payments whose expires_at has passed.
   * Uses FOR UPDATE SKIP LOCKED so concurrent expiration workers never collide.
   * Never expires PROCESSING, UNKNOWN, or SUCCEEDED payments.
   */
  async expireStalePayments(batchSize = 50): Promise<{ expiredIds: string[] }> {
    const expiredIds = await this.prisma.client.$transaction(async (tx) => {
      const candidates = await tx.$queryRaw<
        Array<{ id: string; merchant_id: string; status: PaymentStatus; correlation_id: string }>
      >`
        SELECT id, merchant_id, status, correlation_id
        FROM payments
        WHERE status IN ('CREATED', 'PENDING')
          AND expires_at IS NOT NULL
          AND expires_at <= now()
        ORDER BY expires_at ASC
        LIMIT ${batchSize}
        FOR UPDATE SKIP LOCKED
      `;

      const processed: string[] = [];
      for (const row of candidates) {
        assertPaymentTransition(row.status, 'EXPIRED');

        await tx.payment.update({
          where: { id: row.id },
          data: {
            status: 'EXPIRED',
            version: { increment: 1 },
          },
        });

        await this.auditService.log(
          {
            merchantId: row.merchant_id,
            action: 'payment.expired',
            entityType: 'Payment',
            entityId: row.id,
            correlationId: row.correlation_id,
            metadata: { previousStatus: row.status },
          },
          tx,
        );

        processed.push(row.id);
      }

      return processed;
    });

    for (const paymentId of expiredIds) {
      this.logger.log(JSON.stringify({ event: 'payment.expired', paymentId }));
    }

    return { expiredIds };
  }
}
