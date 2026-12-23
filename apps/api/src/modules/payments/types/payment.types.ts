import type { Payment, PaymentAttempt, PaymentStatus } from '@tallipay/database';

export interface SerializedPaymentAttempt {
  id: string;
  attemptNumber: number;
  providerId: string;
  status: string;
  providerRef: string | null;
  errorCode: string | null;
  errorMessage: string | null;
  latencyMs: number | null;
  isAmbiguous: boolean;
  startedAt: string;
  completedAt: string | null;
}

export interface SerializedPayment {
  id: string;
  merchantId: string;
  orderId: string;
  amountMinor: number;
  currency: string;
  status: PaymentStatus;
  providerId: string | null;
  successfulAttemptId: string | null;
  providerRef: string | null;
  refundedMinor: number;
  correlationId: string;
  description: string | null;
  customerEmail: string | null;
  customerRef: string | null;
  expiresAt: string | null;
  createdAt: string;
  updatedAt: string;
  attempts?: SerializedPaymentAttempt[];
}

export function serializePayment(
  payment: Payment & { attempts?: PaymentAttempt[] },
): SerializedPayment {
  return {
    id: payment.id,
    merchantId: payment.merchantId,
    orderId: payment.orderId,
    amountMinor: Number(payment.amountMinor),
    currency: payment.currency,
    status: payment.status,
    providerId: payment.providerId,
    successfulAttemptId: payment.successfulAttemptId,
    providerRef: payment.providerRef,
    refundedMinor: Number(payment.refundedMinor),
    correlationId: payment.correlationId,
    description: payment.description,
    customerEmail: payment.customerEmail,
    customerRef: payment.customerRef,
    expiresAt: payment.expiresAt ? payment.expiresAt.toISOString() : null,
    createdAt: payment.createdAt.toISOString(),
    updatedAt: payment.updatedAt.toISOString(),
    ...(payment.attempts
      ? {
          attempts: payment.attempts.map((a) => ({
            id: a.id,
            attemptNumber: a.attemptNumber,
            providerId: a.providerId,
            status: a.status,
            providerRef: a.providerRef,
            errorCode: a.errorCode,
            errorMessage: a.errorMessage,
            latencyMs: a.latencyMs,
            isAmbiguous: a.isAmbiguous,
            startedAt: a.startedAt.toISOString(),
            completedAt: a.completedAt ? a.completedAt.toISOString() : null,
          })),
        }
      : {}),
  };
}
