import { ConflictException } from '@nestjs/common';
import type { PaymentStatus } from '@tallipay/database';

/**
 * Centralized Payment Lifecycle State Machine.
 * - SUCCEEDED, FAILED, CANCELLED, EXPIRED are terminal in Phase 5.
 * - UNKNOWN can only resolve via authoritative provider verification.
 */
export const ALLOWED_PAYMENT_TRANSITIONS: Record<
  PaymentStatus,
  readonly PaymentStatus[]
> = {
  CREATED: ['PENDING', 'CANCELLED', 'EXPIRED'],
  PENDING: ['PROCESSING', 'CANCELLED', 'EXPIRED'],
  // PROCESSING -> PENDING is used when a provider explicitly returns an async PENDING outcome (e.g., 3DS/UPI collect)
  PROCESSING: ['PENDING', 'SUCCEEDED', 'FAILED', 'UNKNOWN'],
  AUTHORIZED: ['PROCESSING', 'SUCCEEDED', 'FAILED', 'UNKNOWN', 'CANCELLED'],
  UNKNOWN: ['SUCCEEDED', 'FAILED', 'PROCESSING'],
  SUCCEEDED: ['PARTIALLY_REFUNDED', 'REFUNDED'],
  FAILED: [],
  CANCELLED: [],
  EXPIRED: [],
  REFUND_PENDING: ['PARTIALLY_REFUNDED', 'REFUNDED', 'SUCCEEDED'],
  PARTIALLY_REFUNDED: ['PARTIALLY_REFUNDED', 'REFUNDED'],
  REFUNDED: [],
};

export function canTransitionPayment(
  from: PaymentStatus,
  to: PaymentStatus,
): boolean {
  return ALLOWED_PAYMENT_TRANSITIONS[from].includes(to);
}

export function assertPaymentTransition(
  from: PaymentStatus,
  to: PaymentStatus,
): void {
  if (!canTransitionPayment(from, to)) {
    throw new ConflictException(
      `Illegal payment state transition: ${from} -> ${to}`,
    );
  }
}
