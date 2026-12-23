-- Tallipay Phase 5: Payment Engine, Attempt Metadata & Idempotency Resource Link
-- Strictly incremental migration; preserves all Phase 3 & Phase 4 invariants.

ALTER TABLE "payments"
  ADD COLUMN IF NOT EXISTS "customer_email" TEXT,
  ADD COLUMN IF NOT EXISTS "customer_ref" TEXT,
  ADD COLUMN IF NOT EXISTS "idempotency_key" TEXT;

ALTER TABLE "payment_attempts"
  ADD COLUMN IF NOT EXISTS "request_metadata" JSONB,
  ADD COLUMN IF NOT EXISTS "response_metadata" JSONB,
  ADD COLUMN IF NOT EXISTS "started_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  ADD COLUMN IF NOT EXISTS "completed_at" TIMESTAMPTZ(6);

ALTER TABLE "idempotency_keys"
  ADD COLUMN IF NOT EXISTS "resource_id" UUID;

ALTER TABLE "idempotency_keys"
  ADD CONSTRAINT "chk_idempotency_expiry_after_creation"
    CHECK ("expires_at" > "created_at");

-- Hot-path index for payment expiration worker (CREATED / PENDING only)
CREATE INDEX "idx_payments_expirable"
  ON "payments" ("expires_at")
  WHERE "status" IN ('CREATED', 'PENDING') AND "expires_at" IS NOT NULL;
