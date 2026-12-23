export type ProviderOutcome =
  | 'SUCCESS'
  | 'FAILURE'
  | 'PENDING'
  | 'TIMEOUT'
  | 'UNKNOWN'
  | 'PROVIDER_ERROR';

export interface InitiatePaymentRequest {
  paymentId: string;
  merchantId: string;
  orderId: string;
  amountMinor: bigint;
  currency: string;
  providerIdempotencyKey: string;
  correlationId: string;
  metadata?: Record<string, unknown>;
}

export interface VerifyPaymentRequest {
  paymentId: string;
  providerRef: string | null;
  providerIdempotencyKey: string;
  correlationId: string;
  metadata?: Record<string, unknown>;
}

export interface CancelPaymentRequest {
  paymentId: string;
  providerRef: string | null;
  correlationId: string;
}

export interface ProviderPaymentResult {
  outcome: ProviderOutcome;
  providerRef: string | null;
  isAmbiguous: boolean;
  errorCode?: string;
  errorMessage?: string;
  rawResponse?: Record<string, unknown>;
}

export interface PaymentProvider {
  readonly code: string;
  initiatePayment(req: InitiatePaymentRequest): Promise<ProviderPaymentResult>;
  getPaymentStatus(req: VerifyPaymentRequest): Promise<ProviderPaymentResult>;
  verifyPayment(req: VerifyPaymentRequest): Promise<ProviderPaymentResult>;
  cancelPayment(req: CancelPaymentRequest): Promise<ProviderPaymentResult>;
}
