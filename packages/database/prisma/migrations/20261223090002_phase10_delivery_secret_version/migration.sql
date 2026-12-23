-- Phase 10 Audit: Snapshot secret_version on webhook_deliveries for deterministic in-flight rotation

ALTER TABLE "webhook_deliveries"
  ADD COLUMN IF NOT EXISTS "secret_version" INTEGER;
