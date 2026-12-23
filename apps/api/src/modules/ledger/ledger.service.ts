import { Injectable, NotFoundException } from '@nestjs/common';
import type {
  LedgerEntryDirection,
  LedgerTransactionType,
  Prisma,
} from '@tallipay/database';
import { PrismaService } from '../../database/database.module';
import { MerchantsService } from '../merchants/merchants.service';
import type { AuthenticatedPrincipal } from '../../common/types/auth-context';
import { LedgerAccountService } from './ledger-account.service';
import { LedgerBalanceService } from './ledger-balance.service';
import {
  serializeLedgerEntry,
  serializeLedgerTransaction,
} from './types/ledger.types';

@Injectable()
export class LedgerService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly merchantsService: MerchantsService,
    private readonly accountService: LedgerAccountService,
    private readonly balanceService: LedgerBalanceService,
  ) {}

  async listMerchantAccounts(
    principal: AuthenticatedPrincipal,
    headerMerchantId?: string,
  ) {
    const ctx = await this.merchantsService.resolveMerchantContext(
      principal,
      headerMerchantId,
    );
    return this.accountService.listMerchantAccounts(ctx.merchantId);
  }

  async getMerchantAccount(
    principal: AuthenticatedPrincipal,
    accountId: string,
    headerMerchantId?: string,
  ) {
    const ctx = await this.merchantsService.resolveMerchantContext(
      principal,
      headerMerchantId,
    );
    return this.accountService.getMerchantAccountById(ctx.merchantId, accountId);
  }

  async getMerchantAccountBalance(
    principal: AuthenticatedPrincipal,
    accountId: string,
    headerMerchantId?: string,
  ) {
    const ctx = await this.merchantsService.resolveMerchantContext(
      principal,
      headerMerchantId,
    );
    return this.balanceService.getAccountBalance(accountId, ctx.merchantId);
  }

  async listMerchantTransactions(
    principal: AuthenticatedPrincipal,
    filter: {
      transactionType?: LedgerTransactionType;
      currency?: string;
      paymentId?: string;
      page: number;
      limit: number;
    },
    headerMerchantId?: string,
  ) {
    const ctx = await this.merchantsService.resolveMerchantContext(
      principal,
      headerMerchantId,
    );

    const where: Prisma.LedgerTransactionWhereInput = {
      merchantId: ctx.merchantId,
      status: 'POSTED',
      ...(filter.transactionType ? { transactionType: filter.transactionType } : {}),
      ...(filter.currency ? { currency: filter.currency } : {}),
      ...(filter.paymentId ? { paymentId: filter.paymentId } : {}),
    };

    const skip = (filter.page - 1) * filter.limit;
    const [items, total] = await Promise.all([
      this.prisma.client.ledgerTransaction.findMany({
        where,
        include: { entries: true },
        orderBy: { createdAt: 'desc' },
        skip,
        take: filter.limit,
      }),
      this.prisma.client.ledgerTransaction.count({ where }),
    ]);

    return {
      items: items.map(serializeLedgerTransaction),
      pagination: {
        page: filter.page,
        limit: filter.limit,
        total,
        totalPages: Math.ceil(total / filter.limit),
      },
    };
  }

  async getMerchantTransactionById(
    principal: AuthenticatedPrincipal,
    transactionId: string,
    headerMerchantId?: string,
  ) {
    const ctx = await this.merchantsService.resolveMerchantContext(
      principal,
      headerMerchantId,
    );

    const tx = await this.prisma.client.ledgerTransaction.findFirst({
      where: { id: transactionId, merchantId: ctx.merchantId, status: 'POSTED' },
      include: { entries: true },
    });
    if (!tx) {
      throw new NotFoundException('Ledger transaction not found');
    }
    return serializeLedgerTransaction(tx);
  }

  async listMerchantEntries(
    principal: AuthenticatedPrincipal,
    filter: {
      accountId?: string;
      direction?: LedgerEntryDirection;
      currency?: string;
      page: number;
      limit: number;
    },
    headerMerchantId?: string,
  ) {
    const ctx = await this.merchantsService.resolveMerchantContext(
      principal,
      headerMerchantId,
    );

    const where: Prisma.LedgerEntryWhereInput = {
      transaction: { merchantId: ctx.merchantId, status: 'POSTED' },
      account: { merchantId: ctx.merchantId, isSystem: false },
      ...(filter.accountId ? { accountId: filter.accountId } : {}),
      ...(filter.direction ? { direction: filter.direction } : {}),
      ...(filter.currency ? { currency: filter.currency } : {}),
    };

    const skip = (filter.page - 1) * filter.limit;
    const [items, total] = await Promise.all([
      this.prisma.client.ledgerEntry.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        skip,
        take: filter.limit,
      }),
      this.prisma.client.ledgerEntry.count({ where }),
    ]);

    return {
      items: items.map(serializeLedgerEntry),
      pagination: {
        page: filter.page,
        limit: filter.limit,
        total,
        totalPages: Math.ceil(total / filter.limit),
      },
    };
  }
}
