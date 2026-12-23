-- Tallipay Phase 7: Refund Metadata & Outbox Refund Idempotency Guard
-- Strictly incremental migration; preserves all Phase 3-6 invariants.

ALTER TABLE "refunds"
  ADD COLUMN IF NOT EXISTS "metadata" JSONB;

-- Prevent duplicate payment.refunded outbox events per refund
CREATE UNIQUE INDEX "uq_outbox_payment_refunded"
  ON "outbox_events" ("aggregate_type", "aggregate_id", "event_type")
  WHERE "aggregate_type" = 'Refund' AND "event_type" = 'payment.refunded';
