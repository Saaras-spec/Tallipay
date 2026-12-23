import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import type { LedgerAccount, LedgerAccountType, Prisma } from '@tallipay/database';
import { PrismaService } from '../../database/database.module';
import { AuditService } from '../audit/audit.module';

export const SYSTEM_ACCOUNT_CODES = {
  PAYMENT_CLEARING: 'PAYMENT_CLEARING',
  PLATFORM_FEE_REVENUE: 'PLATFORM_FEE_REVENUE',
  PROVIDER_FEES: 'PROVIDER_FEES',
  SETTLEMENT_RESERVE: 'SETTLEMENT_RESERVE',
} as const;

export const MERCHANT_ACCOUNT_CODES = {
  MERCHANT_PAYABLE: 'MERCHANT_PAYABLE',
  MERCHANT_FEE_EXPENSE: 'MERCHANT_FEE_EXPENSE',
} as const;

@Injectable()
export class LedgerAccountService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly auditService: AuditService,
  ) {}

  async createAccountAdmin(
    actorUserId: string,
    input: {
      merchantId: string | null;
      isSystem: boolean;
      code: string;
      name: string;
      accountType: LedgerAccountType;
      currency: string;
    },
    correlationId?: string,
  ): Promise<LedgerAccount> {
    if (input.isSystem && input.merchantId !== null) {
      throw new BadRequestException('System accounts cannot have a merchantId');
    }
    if (!input.isSystem && input.merchantId === null) {
      throw new BadRequestException('Merchant accounts require a non-null merchantId');
    }

    try {
      return await this.prisma.client.$transaction(async (tx) => {
        const created = await tx.ledgerAccount.create({
          data: {
            merchantId: input.merchantId,
            isSystem: input.isSystem,
            code: input.code,
            name: input.name,
            accountType: input.accountType,
            currency: input.currency,
          },
        });

        await this.auditService.log(
          {
            merchantId: input.merchantId,
            actorUserId,
            action: 'ledger.account_created',
            entityType: 'LedgerAccount',
            entityId: created.id,
            correlationId,
            metadata: {
              code: created.code,
              accountType: created.accountType,
              currency: created.currency,
              isSystem: created.isSystem,
            },
          },
          tx,
        );

        return created;
      });
    } catch (err: unknown) {
      if (typeof err === 'object' && err !== null && 'code' in err && err.code === 'P2002') {
        throw new ConflictException('Ledger account already exists for this scope and currency');
      }
      throw err;
    }
  }

  async setAccountActiveStatusAdmin(
    actorUserId: string,
    accountId: string,
    isActive: boolean,
    correlationId?: string,
  ): Promise<LedgerAccount> {
    const existing = await this.prisma.client.ledgerAccount.findUnique({
      where: { id: accountId },
    });
    if (!existing) {
      throw new NotFoundException('Ledger account not found');
    }

    if (
      !isActive &&
      existing.isSystem &&
      existing.code === SYSTEM_ACCOUNT_CODES.PAYMENT_CLEARING
    ) {
      throw new ConflictException(
        'Cannot deactivate active system PAYMENT_CLEARING account',
      );
    }

    return this.prisma.client.$transaction(async (tx) => {
      const updated = await tx.ledgerAccount.update({
        where: { id: accountId },
        data: { isActive },
      });

      await this.auditService.log(
        {
          merchantId: existing.merchantId,
          actorUserId,
          action: 'ledger.account_status_updated',
          entityType: 'LedgerAccount',
          entityId: accountId,
          correlationId,
          metadata: { previousIsActive: existing.isActive, isActive },
        },
        tx,
      );

      return updated;
    });
  }

  async getOrCreateSystemClearingAccount(
    tx: Prisma.TransactionClient,
    currency: string,
  ): Promise<LedgerAccount> {
    const existing = await tx.ledgerAccount.findFirst({
      where: {
        merchantId: null,
        isSystem: true,
        code: SYSTEM_ACCOUNT_CODES.PAYMENT_CLEARING,
        currency,
      },
    });
    if (existing) {
      if (!existing.isActive) {
        throw new ConflictException(`System clearing account for ${currency} is inactive`);
      }
      return existing;
    }

    return tx.ledgerAccount.create({
      data: {
        merchantId: null,
        isSystem: true,
        code: SYSTEM_ACCOUNT_CODES.PAYMENT_CLEARING,
        name: `Payment Clearing Account (${currency})`,
        accountType: 'CLEARING',
        currency,
      },
    });
  }

  async getOrCreateMerchantPayableAccount(
    tx: Prisma.TransactionClient,
    merchantId: string,
    currency: string,
  ): Promise<LedgerAccount> {
    const existing = await tx.ledgerAccount.findFirst({
      where: {
        merchantId,
        isSystem: false,
        code: MERCHANT_ACCOUNT_CODES.MERCHANT_PAYABLE,
        currency,
      },
    });
    if (existing) {
      if (!existing.isActive) {
        throw new ConflictException(`Merchant payable account for ${currency} is inactive`);
      }
      return existing;
    }

    return tx.ledgerAccount.create({
      data: {
        merchantId,
        isSystem: false,
        code: MERCHANT_ACCOUNT_CODES.MERCHANT_PAYABLE,
        name: `Merchant Payable (${currency})`,
        accountType: 'PAYABLE',
        currency,
      },
    });
  }

  async listMerchantAccounts(merchantId: string): Promise<LedgerAccount[]> {
    return this.prisma.client.ledgerAccount.findMany({
      where: { merchantId, isSystem: false },
      orderBy: [{ currency: 'asc' }, { code: 'asc' }],
    });
  }

  async getMerchantAccountById(
    merchantId: string,
    accountId: string,
  ): Promise<LedgerAccount> {
    const account = await this.prisma.client.ledgerAccount.findFirst({
      where: { id: accountId, merchantId, isSystem: false },
    });
    if (!account) {
      throw new NotFoundException('Ledger account not found');
    }
    return account;
  }
}
