-- Phase 10 follow-up: Partial index using newly committed PROCESSING enum value

CREATE INDEX IF NOT EXISTS "idx_webhook_deliveries_claimable"
  ON "webhook_deliveries" ("status", "next_retry_at", "lease_expires_at", "created_at")
  WHERE "status" IN ('PENDING', 'PROCESSING');
