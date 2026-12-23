import { Injectable } from '@nestjs/common';
import crypto from 'node:crypto';
import type {
  CancelPaymentRequest,
  InitiatePaymentRequest,
  PaymentProvider,
  ProviderOutcome,
  ProviderPaymentResult,
  VerifyPaymentRequest,
} from './payment-provider.interface';

const VALID_OUTCOMES = new Set<ProviderOutcome>([
  'SUCCESS',
  'FAILURE',
  'PENDING',
  'TIMEOUT',
  'UNKNOWN',
  'PROVIDER_ERROR',
]);

@Injectable()
export class MockPaymentProvider implements PaymentProvider {
  readonly code = 'MOCK';
  private readonly statusOverrides = new Map<string, ProviderOutcome>();

  /** Deterministic test hook to control what verifyPayment() returns for a providerRef. */
  setStatusOverride(providerRef: string, outcome: ProviderOutcome): void {
    this.statusOverrides.set(providerRef, outcome);
  }

  clearOverrides(): void {
    this.statusOverrides.clear();
  }

  async initiatePayment(req: InitiatePaymentRequest): Promise<ProviderPaymentResult> {
    const requested = req.metadata?.simulateOutcome;
    const outcome: ProviderOutcome =
      typeof requested === 'string' && VALID_OUTCOMES.has(requested as ProviderOutcome)
        ? (requested as ProviderOutcome)
        : 'SUCCESS';

    const deterministicRef = `mock_pay_${crypto
      .createHash('sha256')
      .update(`${req.paymentId}:${req.providerIdempotencyKey}`)
      .digest('hex')
      .slice(0, 20)}`;

    switch (outcome) {
      case 'SUCCESS':
        return {
          outcome: 'SUCCESS',
          providerRef: deterministicRef,
          isAmbiguous: false,
          rawResponse: { mockStatus: 'captured', ref: deterministicRef },
        };
      case 'FAILURE':
        return {
          outcome: 'FAILURE',
          providerRef: deterministicRef,
          isAmbiguous: false,
          errorCode: 'MOCK_CARD_DECLINED',
          errorMessage: 'Mock provider declined the payment',
          rawResponse: { mockStatus: 'failed', ref: deterministicRef },
        };
      case 'PENDING':
        return {
          outcome: 'PENDING',
          providerRef: deterministicRef,
          isAmbiguous: false,
          rawResponse: { mockStatus: 'pending_customer_action', ref: deterministicRef },
        };
      case 'TIMEOUT':
        return {
          outcome: 'TIMEOUT',
          providerRef: deterministicRef,
          isAmbiguous: true,
          errorCode: 'PROVIDER_TIMEOUT',
          errorMessage: 'Mock provider request timed out',
          rawResponse: { mockStatus: 'timeout' },
        };
      case 'PROVIDER_ERROR':
        return {
          outcome: 'PROVIDER_ERROR',
          providerRef: deterministicRef,
          isAmbiguous: true,
          errorCode: 'PROVIDER_503',
          errorMessage: 'Mock provider returned HTTP 503',
          rawResponse: { mockStatus: 'http_503' },
        };
      case 'UNKNOWN':
        return {
          outcome: 'UNKNOWN',
          providerRef: deterministicRef,
          isAmbiguous: true,
          errorCode: 'PROVIDER_AMBIGUOUS',
          errorMessage: 'Mock provider returned an ambiguous response',
          rawResponse: { mockStatus: 'ambiguous' },
        };
    }
  }

  async getPaymentStatus(req: VerifyPaymentRequest): Promise<ProviderPaymentResult> {
    return this.verifyPayment(req);
  }

  async verifyPayment(req: VerifyPaymentRequest): Promise<ProviderPaymentResult> {
    const override = req.providerRef
      ? this.statusOverrides.get(req.providerRef)
      : undefined;
    const metaVerify = req.metadata?.verifyOutcome;
    const resolved: ProviderOutcome =
      override ??
      (typeof metaVerify === 'string' && VALID_OUTCOMES.has(metaVerify as ProviderOutcome)
        ? (metaVerify as ProviderOutcome)
        : 'UNKNOWN');

    switch (resolved) {
      case 'SUCCESS':
        return {
          outcome: 'SUCCESS',
          providerRef: req.providerRef,
          isAmbiguous: false,
          rawResponse: { verifiedStatus: 'captured', ref: req.providerRef },
        };
      case 'FAILURE':
        return {
          outcome: 'FAILURE',
          providerRef: req.providerRef,
          isAmbiguous: false,
          errorCode: 'MOCK_VERIFIED_FAILED',
          errorMessage: 'Provider confirmed payment failed',
          rawResponse: { verifiedStatus: 'failed', ref: req.providerRef },
        };
      case 'PENDING':
        return {
          outcome: 'PENDING',
          providerRef: req.providerRef,
          isAmbiguous: false,
          rawResponse: { verifiedStatus: 'pending', ref: req.providerRef },
        };
      case 'TIMEOUT':
        return {
          outcome: 'TIMEOUT',
          providerRef: req.providerRef,
          isAmbiguous: true,
          errorCode: 'VERIFY_TIMEOUT',
          errorMessage: 'Provider verification timed out',
          rawResponse: { verifiedStatus: 'timeout', ref: req.providerRef },
        };
      case 'PROVIDER_ERROR':
        return {
          outcome: 'PROVIDER_ERROR',
          providerRef: req.providerRef,
          isAmbiguous: true,
          errorCode: 'VERIFY_503',
          errorMessage: 'Provider returned 503 during verification',
          rawResponse: { verifiedStatus: 'http_503', ref: req.providerRef },
        };
      case 'UNKNOWN':
        return {
          outcome: 'UNKNOWN',
          providerRef: req.providerRef,
          isAmbiguous: true,
          errorCode: 'STILL_UNKNOWN',
          errorMessage: 'Provider outcome remains unresolved',
          rawResponse: { verifiedStatus: 'unknown', ref: req.providerRef },
        };
    }
  }

  async cancelPayment(req: CancelPaymentRequest): Promise<ProviderPaymentResult> {
    return {
      outcome: 'FAILURE',
      providerRef: req.providerRef,
      isAmbiguous: false,
      rawResponse: { mockStatus: 'cancelled', ref: req.providerRef },
    };
  }
}
