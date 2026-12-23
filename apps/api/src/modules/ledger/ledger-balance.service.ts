import { Injectable, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../../database/database.module';
import {
  isDebitNormalAccount,
  type AccountBalanceResult,
} from './types/ledger.types';

@Injectable()
export class LedgerBalanceService {
  constructor(private readonly prisma: PrismaService) {}

  async getAccountBalance(
    accountId: string,
    merchantScope?: string,
  ): Promise<AccountBalanceResult> {
    const account = await this.prisma.client.ledgerAccount.findFirst({
      where: {
        id: accountId,
        ...(merchantScope !== undefined
          ? { merchantId: merchantScope, isSystem: false }
          : {}),
      },
    });

    if (!account) {
      throw new NotFoundException('Ledger account not found');
    }

    const rows = await this.prisma.client.$queryRaw<
      Array<{ debit_total: bigint; credit_total: bigint }>
    >`
      SELECT
        COALESCE(SUM(CASE WHEN e.direction = 'DEBIT'  THEN e.amount_minor ELSE 0 END), 0)::bigint AS debit_total,
        COALESCE(SUM(CASE WHEN e.direction = 'CREDIT' THEN e.amount_minor ELSE 0 END), 0)::bigint AS credit_total
      FROM ledger_entries e
      JOIN ledger_transactions t ON t.id = e.transaction_id
      WHERE e.account_id = ${account.id}::uuid
        AND t.status = 'POSTED'
    `;

    const debitTotal = rows[0]?.debit_total ?? 0n;
    const creditTotal = rows[0]?.credit_total ?? 0n;
    const debitNormal = isDebitNormalAccount(account.accountType);
    const balance = debitNormal
      ? debitTotal - creditTotal
      : creditTotal - debitTotal;

    return {
      accountId: account.id,
      code: account.code,
      name: account.name,
      accountType: account.accountType,
      normalBalance: debitNormal ? 'DEBIT' : 'CREDIT',
      currency: account.currency,
      isSystem: account.isSystem,
      debitTotalMinor: Number(debitTotal),
      creditTotalMinor: Number(creditTotal),
      balanceMinor: Number(balance),
    };
  }

  async getMerchantBalancesByCurrency(merchantId: string) {
    const accounts = await this.prisma.client.ledgerAccount.findMany({
      where: { merchantId, isSystem: false },
      orderBy: [{ currency: 'asc' }, { code: 'asc' }],
    });

    const results: AccountBalanceResult[] = [];
    for (const acc of accounts) {
      results.push(await this.getAccountBalance(acc.id, merchantId));
    }
    return results;
  }
}
