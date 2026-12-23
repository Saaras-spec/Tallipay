-- Tallipay Phase 4: Authentication, Refresh Token Rotation, Merchant Status & API Key Security
-- Strictly incremental migration; preserves all Phase 3 invariants.

-- 1. Extend merchant_status enum with REJECTED and default new merchants to PENDING_REVIEW
ALTER TYPE "merchant_status" ADD VALUE IF NOT EXISTS 'REJECTED';

ALTER TABLE "merchants"
  ADD COLUMN IF NOT EXISTS "contact_email" TEXT,
  ALTER COLUMN "status" SET DEFAULT 'PENDING_REVIEW';

-- 2. Add token_version to users for instant access-token revocation (logout-all / reuse detection)
ALTER TABLE "users"
  ADD COLUMN "token_version" INTEGER NOT NULL DEFAULT 0;

-- 3. Create refresh_tokens table (stores SHA-256 hash only, never plaintext)
CREATE TABLE "refresh_tokens" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "user_id" UUID NOT NULL,
  "family_id" UUID NOT NULL,
  "token_hash" TEXT NOT NULL,
  "replaced_by_token_id" UUID,
  "expires_at" TIMESTAMPTZ(6) NOT NULL,
  "revoked_at" TIMESTAMPTZ(6),
  "revoked_reason" TEXT,
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT "refresh_tokens_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "refresh_tokens_user_id_fkey"
    FOREIGN KEY ("user_id") REFERENCES "users" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "chk_refresh_tokens_expiry_after_creation"
    CHECK ("expires_at" > "created_at")
);

CREATE UNIQUE INDEX "refresh_tokens_token_hash_key" ON "refresh_tokens" ("token_hash");
CREATE INDEX "refresh_tokens_user_id_revoked_at_idx" ON "refresh_tokens" ("user_id", "revoked_at");
CREATE INDEX "refresh_tokens_family_id_idx" ON "refresh_tokens" ("family_id");
CREATE INDEX "refresh_tokens_expires_at_idx" ON "refresh_tokens" ("expires_at");

-- 4. API key lookup & tenant-composite constraints
CREATE UNIQUE INDEX "api_keys_key_prefix_key" ON "api_keys" ("key_prefix");
CREATE UNIQUE INDEX "api_keys_id_merchant_id_key" ON "api_keys" ("id", "merchant_id");
