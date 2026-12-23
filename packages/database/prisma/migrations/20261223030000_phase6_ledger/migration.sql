-- Tallipay Phase 6: Double-Entry Ledger Account Activation, Entry Description & Outbox Capture Guard
-- Strictly incremental migration; preserves all Phase 3, 4, and 5 invariants.

-- 1. Support EQUITY account type
ALTER TYPE "ledger_account_type" ADD VALUE IF NOT EXISTS 'EQUITY';

-- 2. Add is_active to ledger_accounts (inactive accounts cannot receive new postings)
ALTER TABLE "ledger_accounts"
  ADD COLUMN IF NOT EXISTS "is_active" BOOLEAN NOT NULL DEFAULT true;

-- 3. Add optional description to ledger_entries
ALTER TABLE "ledger_entries"
  ADD COLUMN IF NOT EXISTS "description" TEXT;

-- 4. Enforce at DB level that inactive accounts cannot receive new ledger entries
CREATE OR REPLACE FUNCTION fn_reject_inactive_ledger_account_entry()
RETURNS TRIGGER AS $$
DECLARE
  v_is_active BOOLEAN;
BEGIN
  SELECT "is_active" INTO v_is_active
    FROM "ledger_accounts"
    WHERE "id" = NEW.account_id
    FOR SHARE;

  IF v_is_active IS DISTINCT FROM true THEN
    RAISE EXCEPTION 'Cannot post ledger_entry to inactive ledger_account (account_id=%)', NEW.account_id
      USING ERRCODE = 'check_violation';
  END IF;

  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER trg_reject_inactive_ledger_account_entry
  BEFORE INSERT ON "ledger_entries"
  FOR EACH ROW
  EXECUTE FUNCTION fn_reject_inactive_ledger_account_entry();

-- 5. Prevent duplicate payment.succeeded outbox events per payment
CREATE UNIQUE INDEX "uq_outbox_payment_succeeded"
  ON "outbox_events" ("aggregate_type", "aggregate_id", "event_type")
  WHERE "aggregate_type" = 'Payment' AND "event_type" = 'payment.succeeded';
