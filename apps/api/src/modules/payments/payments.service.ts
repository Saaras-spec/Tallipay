import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import crypto from 'node:crypto';
import { Prisma, type PaymentStatus } from '@tallipay/database';
import type { SupportedCurrency } from '@tallipay/shared';
import { PrismaService } from '../../database/database.module';
import { AuditService } from '../audit/audit.module';
import { LedgerAccountService } from '../ledger/ledger-account.service';
import { LedgerPostingService } from '../ledger/ledger-posting.service';
import { MerchantsService } from '../merchants/merchants.service';
import type { AuthenticatedPrincipal } from '../../common/types/auth-context';
import {
  computeRequestFingerprint,
  PaymentIdempotencyService,
} from './payment-idempotency.service';
import { assertPaymentTransition } from './payment-state-machine';
import { ProviderRegistryService } from './providers/provider-registry.service';
import { serializePayment, type SerializedPayment } from './types/payment.types';

export interface CreatePaymentInput {
  orderId: string;
  amountMinor: number;
  currency: SupportedCurrency;
  description?: string;
  customerEmail?: string;
  customerRef?: string;
  providerCode: 'MOCK';
  expiresInSeconds: number;
  metadata?: Record<string, unknown>;
}

export interface ListPaymentsFilter {
  status?: PaymentStatus;
  currency?: SupportedCurrency;
  orderId?: string;
  from?: string;
  to?: string;
  page: number;
  limit: number;
}

@Injectable()
export class PaymentsService {
  private readonly logger = new Logger(PaymentsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly merchantsService: MerchantsService,
    private readonly idempotencyService: PaymentIdempotencyService,
    private readonly providerRegistry: ProviderRegistryService,
    private readonly ledgerAccountService: LedgerAccountService,
    private readonly ledgerPostingService: LedgerPostingService,
    private readonly auditService: AuditService,
  ) {}

  async createPayment(
    principal: AuthenticatedPrincipal,
    idempotencyKey: string,
    input: CreatePaymentInput,
    headerMerchantId?: string,
    correlationId?: string,
  ): Promise<{ statusCode: number; body: SerializedPayment; replayed: boolean }> {
    const corrId = correlationId ?? crypto.randomUUID();
    const ctx = await this.merchantsService.resolveMerchantContext(
      principal,
      headerMerchantId,
    );

    const merchant = await this.prisma.client.merchant.findUnique({
      where: { id: ctx.merchantId },
      select: { id: true, status: true },
    });
    if (!merchant || merchant.status !== 'ACTIVE') {
      throw new ForbiddenException(
        'Merchant account must be ACTIVE to create payments',
      );
    }

    const requestHash = computeRequestFingerprint({
      orderId: input.orderId,
      amountMinor: input.amountMinor,
      currency: input.currency,
      description: input.description ?? null,
      customerEmail: input.customerEmail ?? null,
      customerRef: input.customerRef ?? null,
      providerCode: input.providerCode,
      metadata: input.metadata ?? null,
    });

    const slot = await this.idempotencyService.acquire(
      ctx.merchantId,
      'CREATE_PAYMENT',
      idempotencyKey,
      requestHash,
    );

    if ('acquired' in slot && !slot.acquired) {
      return {
        statusCode: slot.statusCode,
        body: slot.body as SerializedPayment,
        replayed: true,
      };
    }

    if ('recoverResource' in slot) {
      const recovered = await this.verifyPaymentInternal(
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
      return {
        statusCode: 201,
        body: recovered,
        replayed: true,
      };
    }

    // Resolve provider adapter & DB provider config
    const providerAdapter = this.providerRegistry.getProvider(input.providerCode);
    const dbProvider = await this.prisma.client.paymentProvider.findUnique({
      where: { code: input.providerCode },
    });
    if (!dbProvider || !dbProvider.isEnabled) {
      await this.idempotencyService.releaseOnPreProviderError(slot.recordId);
      throw new BadRequestException(
        `Payment provider ${input.providerCode} is not enabled`,
      );
    }
    if (!dbProvider.supportedCurrencies.includes(input.currency)) {
      await this.idempotencyService.releaseOnPreProviderError(slot.recordId);
      throw new BadRequestException(
        `Provider ${input.providerCode} does not support currency ${input.currency}`,
      );
    }

    const amountBigInt = BigInt(input.amountMinor);
    if (
      amountBigInt < dbProvider.minAmountMinor ||
      (dbProvider.maxAmountMinor !== null && amountBigInt > dbProvider.maxAmountMinor)
    ) {
      await this.idempotencyService.releaseOnPreProviderError(slot.recordId);
      throw new BadRequestException('Payment amount is outside provider limits');
    }

    const actorUserId = principal.authType === 'JWT' ? principal.userId : null;
    const expiresAt = new Date(Date.now() + input.expiresInSeconds * 1000);

    // Short DB TX #1: create Payment (CREATED -> PENDING) & Attempt #1 (PROCESSING)
    let createdPaymentId: string;
    let createdAttemptId: string;
    try {
      const tx1 = await this.prisma.client.$transaction(async (tx) => {
        const payment = await tx.payment.create({
          data: {
            merchantId: ctx.merchantId,
            orderId: input.orderId,
            amountMinor: amountBigInt,
            currency: input.currency,
            status: 'CREATED',
            providerId: dbProvider.id,
            correlationId: corrId,
            description: input.description,
            customerEmail: input.customerEmail,
            customerRef: input.customerRef,
            idempotencyKey,
            expiresAt,
            ...(input.metadata
              ? { metadata: input.metadata as Prisma.InputJsonValue }
              : {}),
          },
        });

        assertPaymentTransition(payment.status, 'PENDING');
        assertPaymentTransition('PENDING', 'PROCESSING');
        await tx.payment.update({
          where: { id: payment.id },
          data: { status: 'PROCESSING', version: { increment: 1 } },
        });

        await this.idempotencyService.attachResource(slot.recordId, payment.id, tx);

        const attempt = await tx.paymentAttempt.create({
          data: {
            paymentId: payment.id,
            merchantId: ctx.merchantId,
            providerId: dbProvider.id,
            attemptNumber: 1,
            status: 'PROCESSING',
            startedAt: new Date(),
            requestMetadata: {
              providerCode: input.providerCode,
              amountMinor: input.amountMinor,
              currency: input.currency,
            },
          },
        });

        await this.auditService.log(
          {
            merchantId: ctx.merchantId,
            actorUserId,
            action: 'payment.created',
            entityType: 'Payment',
            entityId: payment.id,
            correlationId: corrId,
            metadata: {
              orderId: input.orderId,
              amountMinor: input.amountMinor,
              currency: input.currency,
              providerCode: input.providerCode,
            },
          },
          tx,
        );

        return { paymentId: payment.id, attemptId: attempt.id };
      });
      createdPaymentId = tx1.paymentId;
      createdAttemptId = tx1.attemptId;
    } catch (err: unknown) {
      await this.idempotencyService.releaseOnPreProviderError(slot.recordId);
      if (
        typeof err === 'object' &&
        err !== null &&
        'code' in err &&
        err.code === 'P2002'
      ) {
        throw new ConflictException(
          'An active payment already exists for this orderId',
        );
      }
      throw err;
    }

    this.logLifecycle('payment.created', {
      paymentId: createdPaymentId,
      merchantId: ctx.merchantId,
      attemptId: createdAttemptId,
      correlationId: corrId,
    });

    // Call provider OUTSIDE any database transaction
    const startedMs = Date.now();
    this.logLifecycle('payment.attempt.started', {
      paymentId: createdPaymentId,
      merchantId: ctx.merchantId,
      attemptId: createdAttemptId,
      correlationId: corrId,
    });

    const providerIdempotencyKey = `tallipay_pay_${createdPaymentId}_att_1`;
    let providerResult;
    try {
      providerResult = await providerAdapter.initiatePayment({
        paymentId: createdPaymentId,
        merchantId: ctx.merchantId,
        orderId: input.orderId,
        amountMinor: amountBigInt,
        currency: input.currency,
        providerIdempotencyKey,
        correlationId: corrId,
        metadata: input.metadata,
      });
    } catch (err: unknown) {
      // Unexpected provider exception -> treat as ambiguous UNKNOWN, never FAILED
      providerResult = {
        outcome: 'UNKNOWN' as const,
        providerRef: null,
        isAmbiguous: true,
        errorCode: 'PROVIDER_EXCEPTION',
        errorMessage:
          err instanceof Error ? err.message : 'Unexpected provider failure',
      };
    }
    const latencyMs = Date.now() - startedMs;

    this.logLifecycle('payment.provider.responded', {
      paymentId: createdPaymentId,
      merchantId: ctx.merchantId,
      attemptId: createdAttemptId,
      correlationId: corrId,
      outcome: providerResult.outcome,
      latencyMs,
    });

    // Short DB TX #2: persist attempt & transition payment status
    const finalized = await this.prisma.client.$transaction(async (tx) => {
      const locked = await tx.$queryRaw<Array<{ status: PaymentStatus }>>`
        SELECT status FROM payments WHERE id = ${createdPaymentId}::uuid FOR UPDATE
      `;
      const currentStatus = locked[0]!.status;
      const completedAt = new Date();
      const responseMeta = (providerResult.rawResponse ?? {}) as Prisma.InputJsonValue;

      if (providerResult.outcome === 'SUCCESS') {
        assertPaymentTransition(currentStatus, 'SUCCEEDED');
        return this.commitPaymentCaptureInTx(tx, {
          paymentId: createdPaymentId,
          attemptId: createdAttemptId,
          merchantId: ctx.merchantId,
          orderId: input.orderId,
          amountMinor: amountBigInt,
          currency: input.currency,
          providerRef: providerResult.providerRef,
          latencyMs,
          responseMeta,
          corrId,
        });
      }

      if (providerResult.outcome === 'FAILURE') {
        assertPaymentTransition(currentStatus, 'FAILED');

        await tx.paymentAttempt.update({
          where: { id: createdAttemptId },
          data: {
            status: 'FAILED',
            providerRef: providerResult.providerRef,
            errorCode: providerResult.errorCode,
            errorMessage: providerResult.errorMessage,
            isAmbiguous: false,
            latencyMs,
            responseMetadata: responseMeta,
            completedAt,
          },
        });

        return tx.payment.update({
          where: { id: createdPaymentId },
          data: {
            status: 'FAILED',
            providerRef: providerResult.providerRef,
            version: { increment: 1 },
          },
          include: { attempts: { orderBy: { attemptNumber: 'asc' } } },
        });
      }

      if (providerResult.outcome === 'PENDING') {
        assertPaymentTransition(currentStatus, 'PENDING');

        await tx.paymentAttempt.update({
          where: { id: createdAttemptId },
          data: {
            status: 'PENDING',
            providerRef: providerResult.providerRef,
            isAmbiguous: false,
            latencyMs,
            responseMetadata: responseMeta,
            completedAt,
          },
        });

        return tx.payment.update({
          where: { id: createdPaymentId },
          data: {
            status: 'PENDING',
            providerRef: providerResult.providerRef,
            version: { increment: 1 },
          },
          include: { attempts: { orderBy: { attemptNumber: 'asc' } } },
        });
      }

      // TIMEOUT | PROVIDER_ERROR | UNKNOWN -> Payment enters UNKNOWN (never FAILED)
      assertPaymentTransition(currentStatus, 'UNKNOWN');

      await tx.paymentAttempt.update({
        where: { id: createdAttemptId },
        data: {
          status: 'UNKNOWN',
          providerRef: providerResult.providerRef,
          errorCode: providerResult.errorCode,
          errorMessage: providerResult.errorMessage,
          isAmbiguous: true,
          latencyMs,
          responseMetadata: responseMeta,
          completedAt,
        },
      });

      return tx.payment.update({
        where: { id: createdPaymentId },
        data: {
          status: 'UNKNOWN',
          providerRef: providerResult.providerRef,
          version: { increment: 1 },
        },
        include: { attempts: { orderBy: { attemptNumber: 'asc' } } },
      });
    });

    this.logLifecycle(`payment.${finalized.status.toLowerCase()}`, {
      paymentId: finalized.id,
      merchantId: ctx.merchantId,
      attemptId: createdAttemptId,
      correlationId: corrId,
    });

    const serialized = serializePayment(finalized);
    await this.idempotencyService.complete(slot.recordId, finalized.id, 201, serialized);

    return { statusCode: 201, body: serialized, replayed: false };
  }

  async verifyPayment(
    principal: AuthenticatedPrincipal,
    paymentId: string,
    headerMerchantId?: string,
    correlationId?: string,
  ): Promise<SerializedPayment> {
    const corrId = correlationId ?? crypto.randomUUID();
    const ctx = await this.merchantsService.resolveMerchantContext(
      principal,
      headerMerchantId,
    );
    return this.verifyPaymentInternal(ctx.merchantId, paymentId, corrId);
  }

  private async verifyPaymentInternal(
    merchantId: string,
    paymentId: string,
    corrId: string,
  ): Promise<SerializedPayment> {
    const payment = await this.prisma.client.payment.findFirst({
      where: { id: paymentId, merchantId },
      include: {
        provider: true,
        attempts: { orderBy: { attemptNumber: 'desc' }, take: 1 },
      },
    });

    if (!payment) {
      throw new NotFoundException('Payment not found');
    }

    // Terminal states do not re-query provider
    if (
      payment.status === 'SUCCEEDED' ||
      payment.status === 'FAILED' ||
      payment.status === 'CANCELLED' ||
      payment.status === 'EXPIRED'
    ) {
      return serializePayment(payment);
    }

    const latestAttempt = payment.attempts[0];
    if (!payment.provider || !latestAttempt) {
      throw new ConflictException('Payment has no provider attempt to verify');
    }

    const adapter = this.providerRegistry.getProvider(payment.provider.code);
    const providerIdempotencyKey = `tallipay_pay_${payment.id}_att_${latestAttempt.attemptNumber}`;
    const expectedRef =
      payment.providerRef ??
      latestAttempt.providerRef ??
      `mock_pay_${crypto
        .createHash('sha256')
        .update(`${payment.id}:${providerIdempotencyKey}`)
        .digest('hex')
        .slice(0, 20)}`;

    let result;
    try {
      result = await adapter.verifyPayment({
        paymentId: payment.id,
        providerRef: expectedRef,
        providerIdempotencyKey,
        correlationId: corrId,
        metadata: (payment.metadata as Record<string, unknown> | null) ?? undefined,
      });
    } catch (err: unknown) {
      result = {
        outcome: 'UNKNOWN' as const,
        providerRef: expectedRef,
        isAmbiguous: true,
        errorCode: 'VERIFY_EXCEPTION',
        errorMessage:
          err instanceof Error ? err.message : 'Verification call threw an error',
      };
    }

    const updated = await this.prisma.client.$transaction(async (tx) => {
      const locked = await tx.$queryRaw<Array<{ status: PaymentStatus }>>`
        SELECT status FROM payments WHERE id = ${payment.id}::uuid FOR UPDATE
      `;
      const currentStatus = locked[0]!.status;

      if (
        currentStatus === 'SUCCEEDED' ||
        currentStatus === 'FAILED' ||
        currentStatus === 'CANCELLED' ||
        currentStatus === 'EXPIRED'
      ) {
        return tx.payment.findUniqueOrThrow({
          where: { id: payment.id },
          include: { attempts: { orderBy: { attemptNumber: 'asc' } } },
        });
      }

      if (result.outcome === 'SUCCESS') {
        if (currentStatus === 'PENDING') {
          assertPaymentTransition('PENDING', 'PROCESSING');
          assertPaymentTransition('PROCESSING', 'SUCCEEDED');
        } else {
          assertPaymentTransition(currentStatus, 'SUCCEEDED');
        }

        const resolvedRef = result.providerRef ?? expectedRef;
        return this.commitPaymentCaptureInTx(tx, {
          paymentId: payment.id,
          attemptId: latestAttempt.id,
          merchantId: payment.merchantId,
          orderId: payment.orderId,
          amountMinor: payment.amountMinor,
          currency: payment.currency,
          providerRef: resolvedRef,
          corrId,
        });
      }

      if (result.outcome === 'FAILURE') {
        if (currentStatus === 'PENDING') {
          assertPaymentTransition('PENDING', 'PROCESSING');
          assertPaymentTransition('PROCESSING', 'FAILED');
        } else {
          assertPaymentTransition(currentStatus, 'FAILED');
        }

        await tx.paymentAttempt.update({
          where: { id: latestAttempt.id },
          data: {
            status: 'FAILED',
            errorCode: result.errorCode,
            errorMessage: result.errorMessage,
            isAmbiguous: false,
            completedAt: new Date(),
          },
        });

        return tx.payment.update({
          where: { id: payment.id },
          data: {
            status: 'FAILED',
            version: { increment: 1 },
          },
          include: { attempts: { orderBy: { attemptNumber: 'asc' } } },
        });
      }

      if (result.outcome === 'PENDING') {
        if (currentStatus === 'PROCESSING') {
          assertPaymentTransition('PROCESSING', 'PENDING');
          await tx.paymentAttempt.update({
            where: { id: latestAttempt.id },
            data: { status: 'PENDING', providerRef: result.providerRef ?? expectedRef, isAmbiguous: false },
          });
          return tx.payment.update({
            where: { id: payment.id },
            data: { status: 'PENDING', providerRef: result.providerRef ?? expectedRef, version: { increment: 1 } },
            include: { attempts: { orderBy: { attemptNumber: 'asc' } } },
          });
        }
        // PENDING stays PENDING; UNKNOWN stays UNKNOWN
        return tx.payment.findUniqueOrThrow({
          where: { id: payment.id },
          include: { attempts: { orderBy: { attemptNumber: 'asc' } } },
        });
      }

      // TIMEOUT | PROVIDER_ERROR | UNKNOWN -> transition PROCESSING->UNKNOWN or keep UNKNOWN
      if (currentStatus === 'PROCESSING') {
        assertPaymentTransition('PROCESSING', 'UNKNOWN');
        await tx.paymentAttempt.update({
          where: { id: latestAttempt.id },
          data: {
            status: 'UNKNOWN',
            providerRef: result.providerRef ?? expectedRef,
            errorCode: result.errorCode,
            errorMessage: result.errorMessage,
            isAmbiguous: true,
            completedAt: new Date(),
          },
        });
        return tx.payment.update({
          where: { id: payment.id },
          data: {
            status: 'UNKNOWN',
            providerRef: result.providerRef ?? expectedRef,
            version: { increment: 1 },
          },
          include: { attempts: { orderBy: { attemptNumber: 'asc' } } },
        });
      }

      return tx.payment.findUniqueOrThrow({
        where: { id: payment.id },
        include: { attempts: { orderBy: { attemptNumber: 'asc' } } },
      });
    });

    this.logLifecycle('payment.verified', {
      paymentId: updated.id,
      merchantId,
      attemptId: latestAttempt.id,
      correlationId: corrId,
      status: updated.status,
    });

    return serializePayment(updated);
  }

  async getPaymentById(
    principal: AuthenticatedPrincipal,
    paymentId: string,
    headerMerchantId?: string,
  ): Promise<SerializedPayment> {
    const ctx = await this.merchantsService.resolveMerchantContext(
      principal,
      headerMerchantId,
    );

    const payment = await this.prisma.client.payment.findFirst({
      where: { id: paymentId, merchantId: ctx.merchantId },
      include: { attempts: { orderBy: { attemptNumber: 'asc' } } },
    });

    if (!payment) {
      throw new NotFoundException('Payment not found');
    }

    return serializePayment(payment);
  }

  async getPaymentByOrderId(
    principal: AuthenticatedPrincipal,
    orderId: string,
    headerMerchantId?: string,
  ): Promise<SerializedPayment> {
    const ctx = await this.merchantsService.resolveMerchantContext(
      principal,
      headerMerchantId,
    );

    const payment = await this.prisma.client.payment.findFirst({
      where: { orderId, merchantId: ctx.merchantId },
      orderBy: { createdAt: 'desc' },
      include: { attempts: { orderBy: { attemptNumber: 'asc' } } },
    });

    if (!payment) {
      throw new NotFoundException('Payment not found');
    }

    return serializePayment(payment);
  }

  async listPayments(
    principal: AuthenticatedPrincipal,
    filter: ListPaymentsFilter,
    headerMerchantId?: string,
  ) {
    const ctx = await this.merchantsService.resolveMerchantContext(
      principal,
      headerMerchantId,
    );

    const where: Prisma.PaymentWhereInput = {
      merchantId: ctx.merchantId,
      ...(filter.status ? { status: filter.status } : {}),
      ...(filter.currency ? { currency: filter.currency } : {}),
      ...(filter.orderId ? { orderId: filter.orderId } : {}),
      ...(filter.from || filter.to
        ? {
            createdAt: {
              ...(filter.from ? { gte: new Date(filter.from) } : {}),
              ...(filter.to ? { lte: new Date(filter.to) } : {}),
            },
          }
        : {}),
    };

    const skip = (filter.page - 1) * filter.limit;
    const [items, total] = await Promise.all([
      this.prisma.client.payment.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        skip,
        take: filter.limit,
      }),
      this.prisma.client.payment.count({ where }),
    ]);

    return {
      items: items.map((p) => serializePayment(p)),
      pagination: {
        page: filter.page,
        limit: filter.limit,
        total,
        totalPages: Math.ceil(total / filter.limit),
      },
    };
  }

  /**
   * Commits payment SUCCEEDED status, balanced double-entry ledger posting
   * (DEBIT Payment Clearing / CREDIT Merchant Payable), and payment.succeeded
   * OutboxEvent atomically inside ONE PostgreSQL transaction.
   */
  private async commitPaymentCaptureInTx(
    tx: Prisma.TransactionClient,
    params: {
      paymentId: string;
      attemptId: string;
      merchantId: string;
      orderId: string;
      amountMinor: bigint;
      currency: string;
      providerRef: string | null;
      latencyMs?: number;
      responseMeta?: Prisma.InputJsonValue;
      corrId: string;
    },
  ) {
    const completedAt = new Date();

    await tx.paymentAttempt.update({
      where: { id: params.attemptId },
      data: {
        status: 'SUCCEEDED',
        providerRef: params.providerRef,
        isAmbiguous: false,
        ...(params.latencyMs !== undefined ? { latencyMs: params.latencyMs } : {}),
        ...(params.responseMeta !== undefined
          ? { responseMetadata: params.responseMeta }
          : {}),
        completedAt,
      },
    });

    const updatedPayment = await tx.payment.update({
      where: { id: params.paymentId },
      data: {
        status: 'SUCCEEDED',
        successfulAttemptId: params.attemptId,
        providerRef: params.providerRef,
        version: { increment: 1 },
      },
      include: { attempts: { orderBy: { attemptNumber: 'asc' } } },
    });

    const clearingAccount =
      await this.ledgerAccountService.getOrCreateSystemClearingAccount(
        tx,
        params.currency,
      );
    const merchantPayableAccount =
      await this.ledgerAccountService.getOrCreateMerchantPayableAccount(
        tx,
        params.merchantId,
        params.currency,
      );

    const { transaction: ledgerTx, duplicate } =
      await this.ledgerPostingService.postInTransaction(tx, {
        merchantId: params.merchantId,
        paymentId: params.paymentId,
        transactionType: 'PAYMENT_CAPTURE',
        reference: `payment_capture:${params.paymentId}`,
        currency: params.currency,
        description: `Payment capture for order ${params.orderId}`,
        correlationId: params.corrId,
        entries: [
          {
            ledgerAccountId: clearingAccount.id,
            direction: 'DEBIT',
            amountMinor: params.amountMinor,
            description: `Clearing debit for payment ${params.paymentId}`,
          },
          {
            ledgerAccountId: merchantPayableAccount.id,
            direction: 'CREDIT',
            amountMinor: params.amountMinor,
            description: `Merchant payable credit for payment ${params.paymentId}`,
          },
        ],
      });

    if (duplicate) {
      this.logLifecycle('payment.capture.duplicate_detected', {
        paymentId: params.paymentId,
        merchantId: params.merchantId,
        ledgerTransactionId: ledgerTx.id,
        correlationId: params.corrId,
      });
    } else {
      await tx.outboxEvent.create({
        data: {
          merchantId: params.merchantId,
          aggregateType: 'Payment',
          aggregateId: params.paymentId,
          eventType: 'payment.succeeded',
          correlationId: params.corrId,
          payload: {
            paymentId: params.paymentId,
            merchantId: params.merchantId,
            ledgerTransactionId: ledgerTx.id,
            amountMinor: Number(params.amountMinor),
            currency: params.currency,
            providerRef: params.providerRef,
          },
        },
      });

      this.logLifecycle('payment.capture.committed', {
        paymentId: params.paymentId,
        merchantId: params.merchantId,
        ledgerTransactionId: ledgerTx.id,
        correlationId: params.corrId,
      });
    }

    return updatedPayment;
  }

  private logLifecycle(event: string, fields: Record<string, unknown>): void {
    this.logger.log(JSON.stringify({ event, ...fields }));
  }
}
