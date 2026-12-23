-- Tallipay Phase 8: Add PROCESSING status and lease columns to outbox_events
-- Enum value must be committed in its own migration before indexing on it (PG 55P04).

ALTER TYPE "outbox_status" ADD VALUE IF NOT EXISTS 'PROCESSING';

ALTER TABLE "outbox_events"
  ADD COLUMN IF NOT EXISTS "claimed_by" TEXT,
  ADD COLUMN IF NOT EXISTS "claimed_at" TIMESTAMPTZ(6),
  ADD COLUMN IF NOT EXISTS "lease_expires_at" TIMESTAMPTZ(6);
