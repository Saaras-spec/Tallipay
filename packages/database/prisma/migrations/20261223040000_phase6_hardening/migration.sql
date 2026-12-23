-- Tallipay Phase 6 Hardening Migration
-- Extends inactive ledger_account protection to UPDATE OF account_id
-- while preserving FOR SHARE row locking and all Phase 3-6 invariants.

DROP TRIGGER IF EXISTS trg_reject_inactive_ledger_account_entry ON "ledger_entries";

CREATE OR REPLACE FUNCTION fn_reject_inactive_ledger_account_entry()
RETURNS TRIGGER AS $$
DECLARE
  v_is_active BOOLEAN;
BEGIN
  IF TG_OP = 'UPDATE' AND NEW.account_id IS NOT DISTINCT FROM OLD.account_id THEN
    RETURN NEW;
  END IF;

  -- Acquire FOR SHARE lock on target account to serialize with concurrent deactivation
  SELECT "is_active" INTO v_is_active
    FROM "ledger_accounts"
    WHERE "id" = NEW.account_id
    FOR SHARE;

  IF v_is_active IS DISTINCT FROM true THEN
    RAISE EXCEPTION 'Cannot post or reassign ledger_entry to inactive ledger_account (account_id=%)', NEW.account_id
      USING ERRCODE = 'check_violation';
  END IF;

  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER trg_reject_inactive_ledger_account_entry
  BEFORE INSERT OR UPDATE OF "account_id" ON "ledger_entries"
  FOR EACH ROW
  EXECUTE FUNCTION fn_reject_inactive_ledger_account_entry();
