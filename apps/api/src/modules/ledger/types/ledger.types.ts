import type {
  LedgerAccountType,
  LedgerEntry,
  LedgerEntryDirection,
  LedgerTransaction,
  LedgerTransactionType,
} from '@tallipay/database';

export interface PostLedgerEntryInput {
  ledgerAccountId: string;
  direction: LedgerEntryDirection;
  amountMinor: bigint;
  description?: string;
}

export interface PostLedgerTransactionInput {
  merchantId: string;
  transactionType: LedgerTransactionType;
  reference: string;
  currency: string;
  paymentId?: string;
  refundId?: string;
  reversalOfId?: string;
  description?: string;
  correlationId?: string;
  entries: PostLedgerEntryInput[];
}

export interface AccountBalanceResult {
  accountId: string;
  code: string;
  name: string;
  accountType: LedgerAccountType;
  normalBalance: 'DEBIT' | 'CREDIT';
  currency: string;
  isSystem: boolean;
  debitTotalMinor: number;
  creditTotalMinor: number;
  balanceMinor: number;
}

export function isDebitNormalAccount(type: LedgerAccountType): boolean {
  return type === 'ASSET' || type === 'EXPENSE' || type === 'CLEARING';
}

export function serializeLedgerEntry(entry: LedgerEntry) {
  return {
    id: entry.id,
    transactionId: entry.transactionId,
    accountId: entry.accountId,
    direction: entry.direction,
    amountMinor: Number(entry.amountMinor),
    currency: entry.currency,
    description: entry.description,
    createdAt: entry.createdAt.toISOString(),
  };
}

export function serializeLedgerTransaction(
  tx: LedgerTransaction & { entries?: LedgerEntry[] },
) {
  return {
    id: tx.id,
    merchantId: tx.merchantId,
    paymentId: tx.paymentId,
    refundId: tx.refundId,
    transactionType: tx.transactionType,
    status: tx.status,
    currency: tx.currency,
    reference: tx.reference,
    description: tx.description,
    reversalOfId: tx.reversalOfId,
    correlationId: tx.correlationId,
    postedAt: tx.postedAt ? tx.postedAt.toISOString() : null,
    createdAt: tx.createdAt.toISOString(),
    ...(tx.entries ? { entries: tx.entries.map(serializeLedgerEntry) } : {}),
  };
}
