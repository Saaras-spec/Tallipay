-- Tallipay Phase 8: Partial index for expired outbox lease recovery
CREATE INDEX "idx_outbox_lease_recovery"
  ON "outbox_events" ("lease_expires_at")
  WHERE "status" = 'PROCESSING' AND "lease_expires_at" IS NOT NULL;
