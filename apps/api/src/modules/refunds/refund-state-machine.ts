import { ConflictException } from '@nestjs/common';
import type { RefundStatus } from '@tallipay/database';

/**
 * Centralized Refund Lifecycle State Machine.
 * - SUCCEEDED and FAILED are terminal (also enforced in PostgreSQL by trg_protect_terminal_refund).
 * - FAILED refunds cannot be retried in place; a new refund with a new Idempotency-Key is required.
 */
export const ALLOWED_REFUND_TRANSITIONS: Record<
  RefundStatus,
  readonly RefundStatus[]
> = {
  PENDING: ['PROCESSING', 'FAILED', 'SUCCEEDED'],
  PROCESSING: ['SUCCEEDED', 'FAILED', 'UNKNOWN', 'PENDING'],
  UNKNOWN: ['SUCCEEDED', 'FAILED', 'PROCESSING'],
  SUCCEEDED: [],
  FAILED: [],
};

export function canTransitionRefund(
  from: RefundStatus,
  to: RefundStatus,
): boolean {
  return ALLOWED_REFUND_TRANSITIONS[from].includes(to);
}

export function assertRefundTransition(
  from: RefundStatus,
  to: RefundStatus,
): void {
  if (!canTransitionRefund(from, to)) {
    throw new ConflictException(
      `Illegal refund state transition: ${from} -> ${to}`,
    );
  }
}
