# Tallipay Refund Lifecycle & Accounting Architecture

## 1. Refund States & Permitted Transitions

- `PENDING → PROCESSING | FAILED | SUCCEEDED`
- `PROCESSING → SUCCEEDED | FAILED | UNKNOWN | PENDING`
- `UNKNOWN → SUCCEEDED | FAILED | PROCESSING`
- `SUCCEEDED` and `FAILED` are **terminal** (also enforced in PostgreSQL by `trg_protect_terminal_refund`).
- A `FAILED` refund is never retried in place; retrying after a definitive provider failure requires a new refund request with a new `Idempotency-Key`.

## 2. Concurrency & 5-Step Atomic Reservation Protocol

Every refund creation and verification transaction follows the strict lock order **`payments` (`FOR UPDATE`) → `refunds` (`FOR UPDATE`)** to prevent deadlocks:

1. Lock `payments` row (`FOR UPDATE`).
2. Verify `payment.status IN ('SUCCEEDED', 'PARTIALLY_REFUNDED')`.
3. Sum active reservations: `SUM(amount_minor) FROM refunds WHERE payment_id = $1 AND status IN ('PENDING', 'PROCESSING', 'UNKNOWN')`.
4. Validate `payment.refunded_minor + reserved + requested_amount <= payment.amount_minor`.
5. Insert `refunds` reservation row (`status = 'PROCESSING'`) and attach `idempotency_keys.resource_id = refund.id` before committing DB TX #1.

The outbound `provider.initiateRefund()` call executes **outside** any database transaction using `providerIdempotencyKey = tallipay_ref_<refundId>`.

- **Provider `FAILURE`**: Transitions `refunds.status → FAILED`, releasing the reservation.
- **Provider `TIMEOUT` / `PROVIDER_ERROR` / `UNKNOWN`**: Transitions `refunds.status → UNKNOWN` (`is_ambiguous = true`), **retaining the reservation** until resolved via `POST /api/refunds/:refundId/verify`.

## 3. Atomic Refund Finalization & Double-Entry Accounting

On authoritative `SUCCESS` (in `createRefund` or `verifyRefund`), **one PostgreSQL transaction** commits:
1. `refunds.status = 'SUCCEEDED'`, `provider_refund_ref`.
2. `payments.refunded_minor += refund.amount_minor`, `payments.status` → `PARTIALLY_REFUNDED` or `REFUNDED`.
3. New `REFUND` `LedgerTransaction` (`reference = 'refund:<refundId>'`, `DRAFT → entries → POSTED`):
   - `DEBIT` `MERCHANT_PAYABLE` (`amount_minor`)
   - `CREDIT` `PAYMENT_CLEARING` (`amount_minor`)
4. `OutboxEvent` (`aggregate_type = 'Refund'`, `event_type = 'payment.refunded'`, guarded by `uq_outbox_payment_refunded`).

The original `PAYMENT_CAPTURE` ledger transaction remains immutable.
