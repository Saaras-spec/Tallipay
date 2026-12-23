-- Phase 10 Final Hardening: Snapshot encrypted signing secret on webhook_deliveries

ALTER TABLE "webhook_deliveries"
  ADD COLUMN IF NOT EXISTS "signing_secret_encrypted" TEXT;
