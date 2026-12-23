import {
  ConflictException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import type { LedgerTransactionStatus, LedgerTransactionType } from '@tallipay/database';
import { PrismaService } from '../../database/database.module';
import { AuditService } from '../audit/audit.module';
import { LedgerPostingService } from './ledger-posting.service';
import { serializeLedgerTransaction } from './types/ledger.types';

@Injectable()
export class LedgerReversalService {
  private readonly logger = new Logger(LedgerReversalService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly postingService: LedgerPostingService,
    private readonly auditService: AuditService,
  ) {}

  async reverseTransaction(
    actorUserId: string,
    transactionId: string,
    reason: string,
    expectedMerchantId?: string,
    correlationId?: string,
  ) {
    try {
      const reversal = await this.prisma.client.$transaction(async (tx) => {
        const locked = await tx.$queryRaw<
          Array<{
            id: string;
            merchant_id: string;
            status: LedgerTransactionStatus;
            transaction_type: LedgerTransactionType;
            currency: string;
          }>
        >`
          SELECT id, merchant_id, status, transaction_type, currency
          FROM ledger_transactions
          WHERE id = ${transactionId}::uuid
          FOR UPDATE
        `;

        const original = locked[0];
        if (!original) {
          throw new NotFoundException('Ledger transaction not found');
        }

        if (expectedMerchantId && original.merchant_id !== expectedMerchantId) {
          throw new ForbiddenException('Cross-merchant reversal denied');
        }

        if (original.status !== 'POSTED') {
          throw new ConflictException('Only POSTED ledger transactions can be reversed');
        }

        if (original.transaction_type === 'REVERSAL') {
          throw new ConflictException('A REVERSAL transaction cannot itself be reversed');
        }

        const existingReversal = await tx.ledgerTransaction.findFirst({
          where: { reversalOfId: original.id },
        });
        if (existingReversal) {
          throw new ConflictException('Ledger transaction has already been reversed');
        }

        const originalEntries = await tx.ledgerEntry.findMany({
          where: { transactionId: original.id },
          orderBy: { createdAt: 'asc' },
        });

        const { transaction } = await this.postingService.postInTransaction(tx, {
          merchantId: original.merchant_id,
          transactionType: 'REVERSAL',
          reversalOfId: original.id,
          reference: `reversal:${original.id}`,
          currency: original.currency,
          description: `Reversal of ${original.id}: ${reason}`,
          correlationId,
          entries: originalEntries.map((e) => ({
            ledgerAccountId: e.accountId,
            direction: e.direction === 'DEBIT' ? 'CREDIT' : 'DEBIT',
            amountMinor: e.amountMinor,
            description: `Reversal of entry ${e.id}`,
          })),
        });

        await this.auditService.log(
          {
            merchantId: original.merchant_id,
            actorUserId,
            action: 'ledger.reversal_created',
            entityType: 'LedgerTransaction',
            entityId: transaction.id,
            correlationId,
            metadata: { originalTransactionId: original.id, reason },
          },
          tx,
        );

        return transaction;
      });

      this.logger.log(
        JSON.stringify({
          event: 'ledger.reversal_created',
          ledgerTransactionId: reversal.id,
          reversalOfId: transactionId,
          merchantId: reversal.merchantId,
          correlationId,
        }),
      );

      return serializeLedgerTransaction(reversal);
    } catch (err: unknown) {
      if (typeof err === 'object' && err !== null && 'code' in err && err.code === 'P2002') {
        throw new ConflictException('Ledger transaction has already been reversed');
      }
      throw err;
    }
  }
}
