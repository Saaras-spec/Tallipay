-- Phase 10: Merchant Webhooks & Reliable Event Delivery

ALTER TYPE "webhook_delivery_status" ADD VALUE IF NOT EXISTS 'PROCESSING';
ALTER TYPE "webhook_delivery_status" ADD VALUE IF NOT EXISTS 'SUCCEEDED';

ALTER TABLE "webhook_endpoints"
  ADD COLUMN IF NOT EXISTS "previous_secret_encrypted" TEXT,
  ADD COLUMN IF NOT EXISTS "previous_secret_expires_at" TIMESTAMPTZ(6);

ALTER TABLE "webhook_deliveries"
  ADD COLUMN IF NOT EXISTS "payload" JSONB,
  ADD COLUMN IF NOT EXISTS "correlation_id" TEXT,
  ADD COLUMN IF NOT EXISTS "attempt_history" JSONB NOT NULL DEFAULT '[]'::jsonb,
  ADD COLUMN IF NOT EXISTS "last_response_body" TEXT,
  ADD COLUMN IF NOT EXISTS "claimed_by" TEXT,
  ADD COLUMN IF NOT EXISTS "lease_token" UUID,
  ADD COLUMN IF NOT EXISTS "claimed_at" TIMESTAMPTZ(6),
  ADD COLUMN IF NOT EXISTS "lease_expires_at" TIMESTAMPTZ(6),
  ADD COLUMN IF NOT EXISTS "last_attempt_at" TIMESTAMPTZ(6);

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'chk_webhook_deliveries_attempt_count_non_negative'
  ) THEN
    ALTER TABLE "webhook_deliveries"
      ADD CONSTRAINT "chk_webhook_deliveries_attempt_count_non_negative"
      CHECK ("attempt_count" >= 0);
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS "webhook_deliveries_merchant_id_status_event_type_idx"
  ON "webhook_deliveries" ("merchant_id", "status", "event_type");
