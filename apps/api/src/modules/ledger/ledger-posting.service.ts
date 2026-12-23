import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  Logger,
} from '@nestjs/common';
import type { LedgerEntry, LedgerTransaction, Prisma } from '@tallipay/database';
import { PrismaService } from '../../database/database.module';
import type { PostLedgerTransactionInput } from './types/ledger.types';

export type PostedLedgerTransaction = LedgerTransaction & { entries: LedgerEntry[] };

@Injectable()
export class LedgerPostingService {
  private readonly logger = new Logger(LedgerPostingService.name);

  constructor(private readonly prisma: PrismaService) {}

  async postTransaction(
    input: PostLedgerTransactionInput,
  ): Promise<{ transaction: PostedLedgerTransaction; duplicate: boolean }> {
    return this.prisma.client.$transaction((tx) =>
      this.postInTransaction(tx, input),
    );
  }

  /**
   * Posts an immutable double-entry ledger transaction inside an existing PostgreSQL transaction.
   * Protocol: DRAFT -> insert entries -> POSTED (final balance/currency/tenant invariants checked at COMMIT).
   * Idempotent on `reference`: if already POSTED, returns the existing transaction without duplicating.
   */
  async postInTransaction(
    tx: Prisma.TransactionClient,
    input: PostLedgerTransactionInput,
  ): Promise<{ transaction: PostedLedgerTransaction; duplicate: boolean }> {
    // 1. Structural & double-entry balance pre-validation
    if (input.entries.length < 2) {
      throw new BadRequestException(
        'Ledger transaction must contain at least two entries',
      );
    }

    let debitTotal = 0n;
    let creditTotal = 0n;
    let debitCount = 0;
    let creditCount = 0;

    for (const entry of input.entries) {
      if (entry.amountMinor <= 0n) {
        throw new BadRequestException('Ledger entry amountMinor must be positive');
      }
      if (entry.direction === 'DEBIT') {
        debitTotal += entry.amountMinor;
        debitCount += 1;
      } else {
        creditTotal += entry.amountMinor;
        creditCount += 1;
      }
    }

    if (debitCount === 0 || creditCount === 0) {
      throw new BadRequestException(
        'Ledger transaction must contain at least one DEBIT and one CREDIT entry',
      );
    }

    if (debitTotal !== creditTotal) {
      this.logger.warn(
        JSON.stringify({
          event: 'ledger.validation.failed',
          reason: 'UNBALANCED',
          merchantId: input.merchantId,
          reference: input.reference,
          correlationId: input.correlationId,
        }),
      );
      throw new BadRequestException(
        `Unbalanced ledger transaction: debits (${debitTotal}) != credits (${creditTotal})`,
      );
    }

    // 2. Idempotent reference check (prevents duplicate posting)
    const existing = await tx.ledgerTransaction.findUnique({
      where: { reference: input.reference },
      include: { entries: true },
    });
    if (existing) {
      if (existing.status === 'POSTED') {
        return { transaction: existing, duplicate: true };
      }
      throw new ConflictException(
        `Ledger transaction with reference ${input.reference} already exists in DRAFT state`,
      );
    }

    // 3. Validate all accounts (existence, active status, currency, tenant ownership)
    const uniqueAccountIds = [...new Set(input.entries.map((e) => e.ledgerAccountId))];
    const accounts = await tx.ledgerAccount.findMany({
      where: { id: { in: uniqueAccountIds } },
    });
    const accountMap = new Map(accounts.map((a) => [a.id, a]));

    for (const accountId of uniqueAccountIds) {
      const account = accountMap.get(accountId);
      if (!account) {
        throw new BadRequestException(`Ledger account not found: ${accountId}`);
      }
      if (!account.isActive) {
        throw new ConflictException(`Ledger account is inactive: ${accountId}`);
      }
      if (account.currency !== input.currency) {
        throw new BadRequestException(
          `Currency mismatch: account ${accountId} is ${account.currency}, expected ${input.currency}`,
        );
      }
      if (account.merchantId !== null && account.merchantId !== input.merchantId) {
        throw new ForbiddenException(
          `Ledger account ${accountId} belongs to a different merchant`,
        );
      }
    }

    // 4. Create DRAFT transaction
    const draft = await tx.ledgerTransaction.create({
      data: {
        merchantId: input.merchantId,
        paymentId: input.paymentId ?? null,
        refundId: input.refundId ?? null,
        reversalOfId: input.reversalOfId ?? null,
        transactionType: input.transactionType,
        status: 'DRAFT',
        currency: input.currency,
        reference: input.reference,
        description: input.description ?? null,
        correlationId: input.correlationId ?? null,
      },
    });

    this.logger.log(
      JSON.stringify({
        event: 'ledger.transaction.created',
        ledgerTransactionId: draft.id,
        merchantId: input.merchantId,
        paymentId: input.paymentId,
        correlationId: input.correlationId,
      }),
    );

    // 5. Insert entries
    await tx.ledgerEntry.createMany({
      data: input.entries.map((e) => ({
        transactionId: draft.id,
        accountId: e.ledgerAccountId,
        direction: e.direction,
        amountMinor: e.amountMinor,
        currency: input.currency,
        description: e.description ?? null,
      })),
    });

    // 6. Promote DRAFT -> POSTED (PostgreSQL deferred triggers validate at COMMIT)
    const posted = await tx.ledgerTransaction.update({
      where: { id: draft.id },
      data: { status: 'POSTED', postedAt: new Date() },
      include: { entries: true },
    });

    this.logger.log(
      JSON.stringify({
        event: 'ledger.transaction.posted',
        ledgerTransactionId: posted.id,
        merchantId: input.merchantId,
        paymentId: input.paymentId,
        correlationId: input.correlationId,
      }),
    );

    return { transaction: posted, duplicate: false };
  }
}
