-- Tallipay Phase 3 Hardening Migration
-- Addresses:
--   1. Concurrent ledger posting vs. entry modification race (row locking + disallow transaction_id change)
--   2. Ledger account historical integrity (lock currency, merchant_id, is_system once entries exist)
--   3. Outbox merchant ownership (nullable merchant_id + composite FK from webhook_deliveries)
--   4. Terminal refund immutability (DB-level safeguard)

-- ===========================================================================
-- 1. CONCURRENT LEDGER MODIFICATION RACE FIX
-- ===========================================================================

CREATE OR REPLACE FUNCTION fn_enforce_ledger_entry_immutability()
RETURNS TRIGGER AS $$
DECLARE
  v_tx_status ledger_transaction_status;
BEGIN
  IF TG_OP = 'UPDATE' THEN
    -- Prohibit moving an entry to a different transaction to eliminate dual-row deadlock risk
    IF NEW.transaction_id IS DISTINCT FROM OLD.transaction_id THEN
      RAISE EXCEPTION 'Cannot change ledger_entry.transaction_id (entry_id=%)', OLD.id
        USING ERRCODE = 'check_violation';
    END IF;

    -- Acquire exclusive row lock on parent transaction BEFORE reading status
    SELECT "status"
      INTO v_tx_status
      FROM "ledger_transactions"
      WHERE "id" = OLD.transaction_id
      FOR UPDATE;

    IF v_tx_status = 'POSTED' THEN
      RAISE EXCEPTION 'Cannot UPDATE ledger_entry belonging to a POSTED ledger_transaction (entry_id=%)', OLD.id
        USING ERRCODE = 'check_violation';
    END IF;

    -- Serialize against concurrent ledger_accounts attribute mutations if account changes
    IF NEW.account_id IS DISTINCT FROM OLD.account_id THEN
      PERFORM 1 FROM "ledger_accounts" WHERE "id" = NEW.account_id FOR SHARE;
    END IF;

    RETURN NEW;
  END IF;

  IF TG_OP = 'DELETE' THEN
    -- Acquire exclusive row lock on parent transaction BEFORE reading status
    SELECT "status"
      INTO v_tx_status
      FROM "ledger_transactions"
      WHERE "id" = OLD.transaction_id
      FOR UPDATE;

    IF v_tx_status = 'POSTED' THEN
      RAISE EXCEPTION 'Cannot DELETE ledger_entry from POSTED ledger_transaction (tx_id=%)', OLD.transaction_id
        USING ERRCODE = 'check_violation';
    END IF;

    RETURN OLD;
  END IF;

  -- INSERT: Acquire exclusive row lock on parent transaction BEFORE reading status
  SELECT "status"
    INTO v_tx_status
    FROM "ledger_transactions"
    WHERE "id" = NEW.transaction_id
    FOR UPDATE;

  IF v_tx_status = 'POSTED' THEN
    RAISE EXCEPTION 'Cannot INSERT ledger_entry into POSTED ledger_transaction (tx_id=%)', NEW.transaction_id
      USING ERRCODE = 'check_violation';
  END IF;

  -- Serialize first entry INSERT against concurrent ledger_accounts attribute updates
  PERFORM 1 FROM "ledger_accounts" WHERE "id" = NEW.account_id FOR SHARE;

  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

-- Also take a share lock when validating the original transaction for a reversal
CREATE OR REPLACE FUNCTION fn_validate_ledger_reversal()
RETURNS TRIGGER AS $$
DECLARE
  v_orig_status ledger_transaction_status;
  v_orig_type   ledger_transaction_type;
BEGIN
  IF NEW.reversal_of_id IS NULL THEN
    RETURN NEW;
  END IF;

  SELECT "status", "transaction_type"
    INTO v_orig_status, v_orig_type
    FROM "ledger_transactions"
    WHERE "id" = NEW.reversal_of_id
    FOR SHARE;

  IF v_orig_status IS NULL THEN
    RAISE EXCEPTION 'Original transaction not found for reversal (reversal_of_id=%)', NEW.reversal_of_id
      USING ERRCODE = 'foreign_key_violation';
  END IF;

  IF v_orig_status <> 'POSTED' THEN
    RAISE EXCEPTION 'Only POSTED ledger transactions can be reversed (reversal_of_id=%, status=%)', NEW.reversal_of_id, v_orig_status
      USING ERRCODE = 'check_violation';
  END IF;

  IF v_orig_type = 'REVERSAL' THEN
    RAISE EXCEPTION 'A REVERSAL transaction cannot itself be reversed (reversal_of_id=%)', NEW.reversal_of_id
      USING ERRCODE = 'check_violation';
  END IF;

  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

-- ===========================================================================
-- 2. LEDGER ACCOUNT HISTORICAL INTEGRITY
-- ===========================================================================

CREATE OR REPLACE FUNCTION fn_protect_ledger_account_history()
RETURNS TRIGGER AS $$
BEGIN
  IF NEW.currency IS DISTINCT FROM OLD.currency
     OR NEW.merchant_id IS DISTINCT FROM OLD.merchant_id
     OR NEW.is_system IS DISTINCT FROM OLD.is_system THEN
    IF EXISTS (
      SELECT 1 FROM "ledger_entries" WHERE "account_id" = OLD.id
    ) THEN
      RAISE EXCEPTION 'Cannot modify currency, merchant_id, or is_system of a ledger_account with existing entries (account_id=%)', OLD.id
        USING ERRCODE = 'check_violation';
    END IF;
  END IF;

  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER trg_protect_ledger_account_history
  BEFORE UPDATE OF "currency", "merchant_id", "is_system" ON "ledger_accounts"
  FOR EACH ROW
  EXECUTE FUNCTION fn_protect_ledger_account_history();

-- ===========================================================================
-- 3. OUTBOX MERCHANT OWNERSHIP & COMPOSITE FK FROM WEBHOOK_DELIVERIES
-- ===========================================================================

ALTER TABLE "outbox_events"
  ADD COLUMN "merchant_id" UUID;

ALTER TABLE "outbox_events"
  ADD CONSTRAINT "outbox_events_merchant_id_fkey"
    FOREIGN KEY ("merchant_id")
    REFERENCES "merchants" ("id")
    ON DELETE RESTRICT
    ON UPDATE CASCADE;

-- Enables composite FK from webhook_deliveries.
-- NOTE: Because webhook_deliveries.merchant_id is NOT NULL and NULL never matches
-- a UNIQUE value in PostgreSQL FK checks, BOTH cross-merchant events AND
-- system-wide (merchant_id IS NULL) events are strictly rejected for webhook_deliveries.
CREATE UNIQUE INDEX "outbox_events_id_merchant_id_key"
  ON "outbox_events" ("id", "merchant_id");

CREATE INDEX "outbox_events_merchant_id_created_at_idx"
  ON "outbox_events" ("merchant_id", "created_at" DESC);

ALTER TABLE "webhook_deliveries"
  DROP CONSTRAINT "webhook_deliveries_outbox_event_id_fkey";

ALTER TABLE "webhook_deliveries"
  ADD CONSTRAINT "webhook_deliveries_outbox_event_id_merchant_id_fkey"
    FOREIGN KEY ("outbox_event_id", "merchant_id")
    REFERENCES "outbox_events" ("id", "merchant_id")
    ON DELETE RESTRICT
    ON UPDATE CASCADE;

-- ===========================================================================
-- 4. TERMINAL REFUND IMMUTABILITY (DB-LEVEL SAFEGUARD)
-- ===========================================================================

CREATE OR REPLACE FUNCTION fn_protect_terminal_refund()
RETURNS TRIGGER AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF OLD.status = 'SUCCEEDED' THEN
      RAISE EXCEPTION 'Cannot DELETE a terminal SUCCEEDED refund (refund_id=%)', OLD.id
        USING ERRCODE = 'check_violation';
    END IF;
    RETURN OLD;
  END IF;

  IF OLD.status = 'SUCCEEDED' THEN
    RAISE EXCEPTION 'Cannot UPDATE a terminal SUCCEEDED refund (refund_id=%)', OLD.id
      USING ERRCODE = 'check_violation';
  END IF;

  IF OLD.status = 'FAILED' AND NEW.status <> 'FAILED' THEN
    RAISE EXCEPTION 'A terminal FAILED refund cannot be retried in place (refund_id=%)', OLD.id
      USING ERRCODE = 'check_violation';
  END IF;

  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER trg_protect_terminal_refund
  BEFORE UPDATE OR DELETE ON "refunds"
  FOR EACH ROW
  EXECUTE FUNCTION fn_protect_terminal_refund();
