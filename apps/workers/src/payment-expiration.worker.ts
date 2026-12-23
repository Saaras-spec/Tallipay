import { prisma, disconnectPrisma } from '@tallipay/database';

/**
 * Independent background worker for expiring stale CREATED/PENDING payments.
 * Uses FOR UPDATE SKIP LOCKED so multiple worker replicas never collide.
 * Never expires PROCESSING, UNKNOWN, or SUCCEEDED payments.
 */
export async function runPaymentExpirationSweep(batchSize = 50): Promise<string[]> {
  return prisma.$transaction(async (tx) => {
    const candidates = await tx.$queryRaw<
      Array<{ id: string; merchant_id: string; status: string; correlation_id: string }>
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

    const expiredIds: string[] = [];
    for (const row of candidates) {
      if (row.status !== 'CREATED' && row.status !== 'PENDING') {
        continue;
      }

      await tx.payment.update({
        where: { id: row.id },
        data: { status: 'EXPIRED', version: { increment: 1 } },
      });

      await tx.auditLog.create({
        data: {
          merchantId: row.merchant_id,
          action: 'payment.expired',
          entityType: 'Payment',
          entityId: row.id,
          correlationId: row.correlation_id,
          metadata: { previousStatus: row.status, worker: 'payment-expiration' },
        },
      });

      expiredIds.push(row.id);
    }

    return expiredIds;
  });
}

if (require.main === module) {
  runPaymentExpirationSweep()
    .then((ids) => {
      console.log(`Payment expiration sweep complete: expired ${ids.length} payment(s).`);
    })
    .catch((err) => {
      console.error('Payment expiration sweep failed:', err);
      process.exitCode = 1;
    })
    .finally(async () => {
      await disconnectPrisma();
    });
}
