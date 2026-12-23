-- Phase 9: Extend inbox_events for durable idempotent Kafka consumption and poison message tracking

ALTER TYPE "inbox_status" ADD VALUE IF NOT EXISTS 'POISON';

ALTER TABLE "inbox_events"
  ADD COLUMN IF NOT EXISTS "aggregate_type" TEXT,
  ADD COLUMN IF NOT EXISTS "aggregate_id" TEXT,
  ADD COLUMN IF NOT EXISTS "merchant_id" UUID,
  ADD COLUMN IF NOT EXISTS "schema_version" INTEGER,
  ADD COLUMN IF NOT EXISTS "correlation_id" TEXT,
  ADD COLUMN IF NOT EXISTS "payload" JSONB,
  ADD COLUMN IF NOT EXISTS "attempt_count" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT now(),
  ADD COLUMN IF NOT EXISTS "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT now();

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'chk_inbox_attempt_count_non_negative'
  ) THEN
    ALTER TABLE "inbox_events"
      ADD CONSTRAINT "chk_inbox_attempt_count_non_negative"
      CHECK ("attempt_count" >= 0);
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS "inbox_events_consumer_group_status_idx"
  ON "inbox_events" ("consumer_group", "status");

CREATE INDEX IF NOT EXISTS "inbox_events_aggregate_type_aggregate_id_idx"
  ON "inbox_events" ("aggregate_type", "aggregate_id");

CREATE INDEX IF NOT EXISTS "inbox_events_merchant_id_idx"
  ON "inbox_events" ("merchant_id");
