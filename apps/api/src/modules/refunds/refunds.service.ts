import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import crypto from 'node:crypto';
import { Prisma, type PaymentStatus, type RefundStatus } from '@tallipay/database';
import type { SupportedCurrency } from '@tallipay/shared';
import { PrismaService } from '../../database/database.module';
import { AuditService } from '../audit/audit.module';
import { LedgerAccountService } from '../ledger/ledger-account.service';
import { LedgerPostingService } from '../ledger/ledger-posting.service';
import { MerchantsService } from '../merchants/merchants.service';
import {
  computeRequestFingerprint,
  PaymentIdempotencyService,
} from '../payments/payment-idempotency.service';
import { assertPaymentTransition } from '../payments/payment-state-machine';
import { ProviderRegistryService } from '../payments/providers/provider-registry.service';
import type { AuthenticatedPrincipal } from '../../common/types/auth-context';
import { assertRefundTransition } from './refund-state-machine';
import { serializeRefund, type SerializedRefund } from './types/refund.types';

export interface CreateRefundInput {
  paymentId: string;
  amountMinor: number;
  reason?: string;
  metadata?: Record<string, unknown>;
}

@Injectable()
export class RefundsService {
  private readonly logger = new Logger(RefundsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly merchantsService: MerchantsService,
    private readonly idempotencyService: PaymentIdempotencyService,
    private readonly providerRegistry: ProviderRegistryService,
    private readonly ledgerAccountService: LedgerAccountService,
    private readonly ledgerPostingService: LedgerPostingService,
    private readonly auditService: AuditService,
  ) {}

  async createRefund(
    principal: AuthenticatedPrincipal,
    idempotencyKey: string,
    input: CreateRefundInput,
    headerMerchantId?: string,
    correlationId?: string,
  ): Promise<{ statusCode: number; body: SerializedRefund; replayed: boolean }> {
    const corrId = correlationId ?? crypto.randomUUID();
    const ctx = await this.merchantsService.resolveMerchantContext(
      principal,
      headerMerchantId,
    );

    const requestHash = computeRequestFingerprint({
      paymentId: input.paymentId,
      amountMinor: input.amountMinor,
      reason: input.reason ?? null,
      metadata: input.metadata ?? null,
    });

    const slot = await this.idempotencyService.acquire(
      ctx.merchantId,
      'CREATE_REFUND',
      idempotencyKey,
      requestHash,
    );

    if ('acquired' in slot && !slot.acquired) {
      return {
        statusCode: slot.statusCode,
        body: slot.body as SerializedRefund,
        replayed: true,
      };
    }

    if ('recoverResource' in slot) {
      const recovered = await this.verifyRefundInternal(
        ctx.merchantId,
        slot.resourceId,
        corrId,
      );
      await this.idempotencyService.complete(
        slot.recordId,
        recovered.id,
        201,
        recovered,
      );
      return { statusCode: 201, body: recovered, replayed: true };
    }

    const requestedAmount = BigInt(input.amountMinor);
    if (requestedAmount <= 0n) {
      await this.idempotencyService.releaseOnPreProviderError(slot.recordId);
      throw new BadRequestException('Refund amountMinor must be positive');
    }

    const actorUserId = principal.authType === 'JWT' ? principal.userId : null;

    // Short DB TX #1: Mandatory 5-step atomic refund reservation
    let reservation: {
      refundId: string;
      paymentId: string;
      currency: string;
      providerCode: string;
      paymentProviderRef: string | null;
    };

    try {
      reservation = await this.prisma.client.$transaction(async (tx) => {
        // 1. Lock the payment row first (strict lock order: payments -> refunds)
        const lockedPayments = await tx.$queryRaw<
          Array<{
            id: string;
            merchant_id: string;
            status: PaymentStatus;
            amount_minor: bigint;
            refunded_minor: bigint;
            currency: string;
            provider_id: string | null;
            provider_ref: string | null;
          }>
        >`
          SELECT id, merchant_id, status, amount_minor, refunded_minor, currency, provider_id, provider_ref
          FROM payments
          WHERE id = ${input.paymentId}::uuid
            AND merchant_id = ${ctx.merchantId}::uuid
          FOR UPDATE
        `;

        const payment = lockedPayments[0];
        if (!payment) {
          throw new NotFoundException('Payment not found');
        }

        if (
          payment.status !== 'SUCCEEDED' &&
          payment.status !== 'PARTIALLY_REFUNDED'
        ) {
          throw new ConflictException(
            `Payment in status ${payment.status} is not eligible for refund`,
          );
        }

        if (!payment.provider_id) {
          throw new ConflictException('Payment has no provider assigned');
        }

        const provider = await tx.paymentProvider.findUnique({
          where: { id: payment.provider_id },
        });
        if (!provider) {
          throw new ConflictException('Payment provider record not found');
        }

        // 2. Calculate active refund reservations (PENDING, PROCESSING, UNKNOWN)
        const activeRows = await tx.$queryRaw<Array<{ reserved: bigint }>>`
          SELECT COALESCE(SUM(amount_minor), 0)::bigint AS reserved
          FROM refunds
          WHERE payment_id = ${payment.id}::uuid
            AND status IN ('PENDING', 'PROCESSING', 'UNKNOWN')
        `;
        const reserved = activeRows[0]?.reserved ?? 0n;

        // 3. Validate requested amount against remaining refundable balance
        if (payment.refunded_minor + reserved + requestedAmount > payment.amount_minor) {
          throw new ConflictException(
            `Refund amount (${requestedAmount}) exceeds remaining refundable balance (${
              payment.amount_minor - payment.refunded_minor - reserved
            })`,
          );
        }

        // 4. Insert refund reservation row
        const refund = await tx.refund.create({
          data: {
            paymentId: payment.id,
            merchantId: ctx.merchantId,
            providerId: payment.provider_id,
            amountMinor: requestedAmount,
            currency: payment.currency,
            status: 'PROCESSING',
            idempotencyKey,
            reason: input.reason ?? null,
            correlationId: corrId,
            ...(input.metadata
              ? { metadata: input.metadata as Prisma.InputJsonValue }
              : {}),
          },
        });

        await this.idempotencyService.attachResource(slot.recordId, refund.id, tx);

        await this.auditService.log(
          {
            merchantId: ctx.merchantId,
            actorUserId,
            action: 'refund.reserved',
            entityType: 'Refund',
            entityId: refund.id,
            correlationId: corrId,
            metadata: {
              paymentId: payment.id,
              amountMinor: Number(requestedAmount),
              currency: payment.currency,
            },
          },
          tx,
        );

        return {
          refundId: refund.id,
          paymentId: payment.id,
          currency: payment.currency,
          providerCode: provider.code,
          paymentProviderRef: payment.provider_ref,
        };
      });
    } catch (err: unknown) {
      await this.idempotencyService.releaseOnPreProviderError(slot.recordId);
      throw err;
    }

    this.logger.log(
      JSON.stringify({
        event: 'refund.reserved',
        refundId: reservation.refundId,
        paymentId: reservation.paymentId,
        merchantId: ctx.merchantId,
        correlationId: corrId,
      }),
    );

    // Call provider OUTSIDE any database transaction
    const adapter = this.providerRegistry.getProvider(reservation.providerCode);
    const providerIdempotencyKey = `tallipay_ref_${reservation.refundId}`;
    let providerResult;
    try {
      providerResult = await adapter.initiateRefund({
        refundId: reservation.refundId,
        paymentId: reservation.paymentId,
        merchantId: ctx.merchantId,
        paymentProviderRef: reservation.paymentProviderRef,
        amountMinor: requestedAmount,
        currency: reservation.currency,
        providerIdempotencyKey,
        correlationId: corrId,
        metadata: input.metadata,
      });
    } catch (err: unknown) {
      providerResult = {
        outcome: 'UNKNOWN' as const,
        providerRefundRef: null,
        isAmbiguous: true,
        errorCode: 'REFUND_PROVIDER_EXCEPTION',
        errorMessage:
          err instanceof Error ? err.message : 'Unexpected provider refund failure',
      };
    }

    // Short DB TX #2: Finalize outcome (strict lock order: payments -> refunds)
    const finalized = await this.prisma.client.$transaction(async (tx) => {
      await tx.$queryRaw`
        SELECT id FROM payments WHERE id = ${reservation.paymentId}::uuid FOR UPDATE
      `;
      const lockedRefund = await tx.$queryRaw<Array<{ status: RefundStatus }>>`
        SELECT status FROM refunds WHERE id = ${reservation.refundId}::uuid FOR UPDATE
      `;
      const currentStatus = lockedRefund[0]!.status;

      if (currentStatus === 'SUCCEEDED' || currentStatus === 'FAILED') {
        return tx.refund.findUniqueOrThrow({ where: { id: reservation.refundId } });
      }

      if (providerResult.outcome === 'SUCCESS') {
        return this.commitRefundSuccessInTx(tx, {
          refundId: reservation.refundId,
          paymentId: reservation.paymentId,
          merchantId: ctx.merchantId,
          providerRefundRef: providerResult.providerRefundRef,
          corrId,
        });
      }

      if (providerResult.outcome === 'FAILURE') {
        assertRefundTransition(currentStatus, 'FAILED');
        return tx.refund.update({
          where: { id: reservation.refundId },
          data: {
            status: 'FAILED',
            providerRefundRef: providerResult.providerRefundRef,
            errorCode: providerResult.errorCode ?? 'REFUND_FAILED',
            errorMessage: providerResult.errorMessage ?? 'Provider declined refund',
            isAmbiguous: false,
          },
        });
      }

      if (providerResult.outcome === 'PENDING') {
        assertRefundTransition(currentStatus, 'PENDING');
        return tx.refund.update({
          where: { id: reservation.refundId },
          data: {
            status: 'PENDING',
            providerRefundRef: providerResult.providerRefundRef,
            isAmbiguous: false,
          },
        });
      }

      // TIMEOUT | PROVIDER_ERROR | UNKNOWN -> UNKNOWN (retains reservation)
      assertRefundTransition(currentStatus, 'UNKNOWN');
      return tx.refund.update({
        where: { id: reservation.refundId },
        data: {
          status: 'UNKNOWN',
          providerRefundRef: providerResult.providerRefundRef,
          errorCode: providerResult.errorCode,
          errorMessage: providerResult.errorMessage,
          isAmbiguous: true,
        },
      });
    });

    const serialized = serializeRefund(finalized);
    await this.idempotencyService.complete(slot.recordId, finalized.id, 201, serialized);

    this.logger.log(
      JSON.stringify({
        event: `refund.${finalized.status.toLowerCase()}`,
        refundId: finalized.id,
        paymentId: finalized.paymentId,
        merchantId: ctx.merchantId,
        correlationId: corrId,
      }),
    );

    return { statusCode: 201, body: serialized, replayed: false };
  }

  async verifyRefund(
    principal: AuthenticatedPrincipal,
    refundId: string,
    headerMerchantId?: string,
    correlationId?: string,
  ): Promise<SerializedRefund> {
    const corrId = correlationId ?? crypto.randomUUID();
    const ctx = await this.merchantsService.resolveMerchantContext(
      principal,
      headerMerchantId,
    );
    return this.verifyRefundInternal(ctx.merchantId, refundId, corrId);
  }

  async verifyRefundInternal(
    merchantId: string,
    refundId: string,
    corrId: string,
  ): Promise<SerializedRefund> {
    const refund = await this.prisma.client.refund.findFirst({
      where: { id: refundId, merchantId },
      include: { provider: true },
    });

    if (!refund) {
      throw new NotFoundException('Refund not found');
    }

    if (refund.status === 'SUCCEEDED' || refund.status === 'FAILED') {
      return serializeRefund(refund);
    }

    const adapter = this.providerRegistry.getProvider(refund.provider.code);
    const providerIdempotencyKey = `tallipay_ref_${refund.id}`;
    const expectedRef =
      refund.providerRefundRef ??
      `mock_rf_${crypto
        .createHash('sha256')
        .update(`${refund.id}:${providerIdempotencyKey}`)
        .digest('hex')
        .slice(0, 20)}`;

    let result;
    try {
      result = await adapter.verifyRefund({
        refundId: refund.id,
        paymentId: refund.paymentId,
        providerRefundRef: expectedRef,
        providerIdempotencyKey,
        correlationId: corrId,
        metadata: (refund.metadata as Record<string, unknown> | null) ?? undefined,
      });
    } catch (err: unknown) {
      result = {
        outcome: 'UNKNOWN' as const,
        providerRefundRef: expectedRef,
        isAmbiguous: true,
        errorCode: 'REFUND_VERIFY_EXCEPTION',
        errorMessage:
          err instanceof Error ? err.message : 'Refund verification call failed',
      };
    }

    const updated = await this.prisma.client.$transaction(async (tx) => {
      await tx.$queryRaw`
        SELECT id FROM payments WHERE id = ${refund.paymentId}::uuid FOR UPDATE
      `;
      const locked = await tx.$queryRaw<Array<{ status: RefundStatus }>>`
        SELECT status FROM refunds WHERE id = ${refund.id}::uuid FOR UPDATE
      `;
      const currentStatus = locked[0]!.status;

      if (currentStatus === 'SUCCEEDED' || currentStatus === 'FAILED') {
        return tx.refund.findUniqueOrThrow({ where: { id: refund.id } });
      }

      if (result.outcome === 'SUCCESS') {
        return this.commitRefundSuccessInTx(tx, {
          refundId: refund.id,
          paymentId: refund.paymentId,
          merchantId: refund.merchantId,
          providerRefundRef: result.providerRefundRef ?? expectedRef,
          corrId,
        });
      }

      if (result.outcome === 'FAILURE') {
        assertRefundTransition(currentStatus, 'FAILED');
        return tx.refund.update({
          where: { id: refund.id },
          data: {
            status: 'FAILED',
            errorCode: result.errorCode,
            errorMessage: result.errorMessage,
            isAmbiguous: false,
          },
        });
      }

      if (result.outcome === 'PENDING') {
        if (currentStatus === 'PROCESSING') {
          assertRefundTransition('PROCESSING', 'PENDING');
          return tx.refund.update({
            where: { id: refund.id },
            data: { status: 'PENDING', providerRefundRef: expectedRef, isAmbiguous: false },
          });
        }
        return tx.refund.findUniqueOrThrow({ where: { id: refund.id } });
      }

      // TIMEOUT | PROVIDER_ERROR | UNKNOWN -> transition PROCESSING->UNKNOWN or keep UNKNOWN
      if (currentStatus === 'PROCESSING') {
        assertRefundTransition('PROCESSING', 'UNKNOWN');
        return tx.refund.update({
          where: { id: refund.id },
          data: {
            status: 'UNKNOWN',
            providerRefundRef: expectedRef,
            errorCode: result.errorCode,
            errorMessage: result.errorMessage,
            isAmbiguous: true,
          },
        });
      }

      return tx.refund.findUniqueOrThrow({ where: { id: refund.id } });
    });

    return serializeRefund(updated);
  }

  /**
   * Atomically finalizes a SUCCEEDED refund, increments payments.refundedMinor,
   * updates payment status (PARTIALLY_REFUNDED | REFUNDED), posts balanced REFUND
   * ledger entries (DEBIT Merchant Payable / CREDIT Payment Clearing), and creates
   * the payment.refunded OutboxEvent inside ONE PostgreSQL transaction.
   *
   * Caller MUST already hold FOR UPDATE locks on payments (first) and refunds (second).
   */
  private async commitRefundSuccessInTx(
    tx: Prisma.TransactionClient,
    params: {
      refundId: string;
      paymentId: string;
      merchantId: string;
      providerRefundRef: string | null;
      corrId: string;
    },
  ) {
    const refund = await tx.refund.findUniqueOrThrow({
      where: { id: params.refundId },
    });
    if (refund.status === 'SUCCEEDED') {
      return refund;
    }

    assertRefundTransition(refund.status, 'SUCCEEDED');

    const payment = await tx.payment.findUniqueOrThrow({
      where: { id: params.paymentId },
    });

    const newRefundedMinor = payment.refundedMinor + refund.amountMinor;
    if (newRefundedMinor > payment.amountMinor) {
      throw new ConflictException('Refund exceeds captured payment amount');
    }

    const nextPaymentStatus: PaymentStatus =
      newRefundedMinor === payment.amountMinor ? 'REFUNDED' : 'PARTIALLY_REFUNDED';
    assertPaymentTransition(payment.status, nextPaymentStatus);

    const updatedRefund = await tx.refund.update({
      where: { id: refund.id },
      data: {
        status: 'SUCCEEDED',
        providerRefundRef: params.providerRefundRef,
        isAmbiguous: false,
      },
    });

    await tx.payment.update({
      where: { id: payment.id },
      data: {
        refundedMinor: newRefundedMinor,
        status: nextPaymentStatus,
        version: { increment: 1 },
      },
    });

    const merchantPayable =
      await this.ledgerAccountService.getOrCreateMerchantPayableAccount(
        tx,
        params.merchantId,
        refund.currency,
      );
    const clearingAccount =
      await this.ledgerAccountService.getOrCreateSystemClearingAccount(
        tx,
        refund.currency,
      );

    const { transaction: ledgerTx, duplicate } =
      await this.ledgerPostingService.postInTransaction(tx, {
        merchantId: params.merchantId,
        refundId: refund.id,
        transactionType: 'REFUND',
        reference: `refund:${refund.id}`,
        currency: refund.currency,
        description: `Refund for payment ${payment.id}`,
        correlationId: params.corrId,
        entries: [
          {
            ledgerAccountId: merchantPayable.id,
            direction: 'DEBIT',
            amountMinor: refund.amountMinor,
            description: `Merchant payable debit for refund ${refund.id}`,
          },
          {
            ledgerAccountId: clearingAccount.id,
            direction: 'CREDIT',
            amountMinor: refund.amountMinor,
            description: `Payment clearing credit for refund ${refund.id}`,
          },
        ],
      });

    if (!duplicate) {
      await tx.outboxEvent.create({
        data: {
          merchantId: params.merchantId,
          aggregateType: 'Refund',
          aggregateId: refund.id,
          eventType: 'payment.refunded',
          correlationId: params.corrId,
          payload: {
            refundId: refund.id,
            paymentId: payment.id,
            merchantId: params.merchantId,
            ledgerTransactionId: ledgerTx.id,
            amountMinor: Number(refund.amountMinor),
            currency: refund.currency,
            providerRefundRef: params.providerRefundRef,
          },
        },
      });
    }

    return updatedRefund;
  }

  async getRefundById(
    principal: AuthenticatedPrincipal,
    refundId: string,
    headerMerchantId?: string,
  ): Promise<SerializedRefund> {
    const ctx = await this.merchantsService.resolveMerchantContext(
      principal,
      headerMerchantId,
    );
    const refund = await this.prisma.client.refund.findFirst({
      where: { id: refundId, merchantId: ctx.merchantId },
    });
    if (!refund) {
      throw new NotFoundException('Refund not found');
    }
    return serializeRefund(refund);
  }

  async getRefundStatus(
    principal: AuthenticatedPrincipal,
    refundId: string,
    headerMerchantId?: string,
  ) {
    const refund = await this.getRefundById(principal, refundId, headerMerchantId);
    return {
      id: refund.id,
      paymentId: refund.paymentId,
      status: refund.status,
      isAmbiguous: refund.isAmbiguous,
      amountMinor: refund.amountMinor,
      currency: refund.currency,
      providerRefundRef: refund.providerRefundRef,
      updatedAt: refund.updatedAt,
    };
  }

  async listRefundsForPayment(
    principal: AuthenticatedPrincipal,
    paymentId: string,
    headerMerchantId?: string,
  ) {
    const ctx = await this.merchantsService.resolveMerchantContext(
      principal,
      headerMerchantId,
    );
    const payment = await this.prisma.client.payment.findFirst({
      where: { id: paymentId, merchantId: ctx.merchantId },
      select: { id: true },
    });
    if (!payment) {
      throw new NotFoundException('Payment not found');
    }

    const refunds = await this.prisma.client.refund.findMany({
      where: { paymentId, merchantId: ctx.merchantId },
      orderBy: { createdAt: 'desc' },
    });
    return refunds.map(serializeRefund);
  }

  async listRefunds(
    principal: AuthenticatedPrincipal,
    filter: {
      paymentId?: string;
      status?: RefundStatus;
      currency?: SupportedCurrency;
      page: number;
      limit: number;
    },
    headerMerchantId?: string,
  ) {
    const ctx = await this.merchantsService.resolveMerchantContext(
      principal,
      headerMerchantId,
    );
    const where: Prisma.RefundWhereInput = {
      merchantId: ctx.merchantId,
      ...(filter.paymentId ? { paymentId: filter.paymentId } : {}),
      ...(filter.status ? { status: filter.status } : {}),
      ...(filter.currency ? { currency: filter.currency } : {}),
    };

    const skip = (filter.page - 1) * filter.limit;
    const [items, total] = await Promise.all([
      this.prisma.client.refund.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        skip,
        take: filter.limit,
      }),
      this.prisma.client.refund.count({ where }),
    ]);

    return {
      items: items.map(serializeRefund),
      pagination: {
        page: filter.page,
        limit: filter.limit,
        total,
        totalPages: Math.ceil(total / filter.limit),
      },
    };
  }
}
