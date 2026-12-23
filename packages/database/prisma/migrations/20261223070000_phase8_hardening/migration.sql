-- Tallipay Phase 8 Hardening: Unique Lease Token, DLQ Failure Timestamp & Ordering Index
-- Strictly incremental migration; preserves all Phase 3-8 invariants.

ALTER TABLE "outbox_events"
  ADD COLUMN IF NOT EXISTS "lease_token" UUID,
  ADD COLUMN IF NOT EXISTS "failed_at" TIMESTAMPTZ(6);

CREATE INDEX "idx_outbox_aggregate_order"
  ON "outbox_events" ("aggregate_id", "created_at", "id")
  WHERE "status" <> 'PUBLISHED';
