import type { Refund, RefundStatus } from '@tallipay/database';

export interface SerializedRefund {
  id: string;
  paymentId: string;
  merchantId: string;
  providerId: string;
  amountMinor: number;
  currency: string;
  status: RefundStatus;
  providerRefundRef: string | null;
  reason: string | null;
  isAmbiguous: boolean;
  errorCode: string | null;
  errorMessage: string | null;
  correlationId: string;
  createdAt: string;
  updatedAt: string;
}

export function serializeRefund(refund: Refund): SerializedRefund {
  return {
    id: refund.id,
    paymentId: refund.paymentId,
    merchantId: refund.merchantId,
    providerId: refund.providerId,
    amountMinor: Number(refund.amountMinor),
    currency: refund.currency,
    status: refund.status,
    providerRefundRef: refund.providerRefundRef,
    reason: refund.reason,
    isAmbiguous: refund.isAmbiguous,
    errorCode: refund.errorCode,
    errorMessage: refund.errorMessage,
    correlationId: refund.correlationId,
    createdAt: refund.createdAt.toISOString(),
    updatedAt: refund.updatedAt.toISOString(),
  };
}
