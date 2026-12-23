-- Tallipay Phase 3 Custom PostgreSQL Invariants Migration
-- Enforces financial correctness, immutability, multi-tenancy, and lifecycle rules
-- directly inside PostgreSQL where Prisma schema syntax is insufficient.

-- ===========================================================================
-- 1. CHECK CONSTRAINTS
-- ===========================================================================

-- Positive money amounts & refund bounds
ALTER TABLE "payments"
  ADD CONSTRAINT "chk_payments_amount_positive"
    CHECK ("amount_minor" > 0),
  ADD CONSTRAINT "chk_payments_refunded_bounds"
    CHECK ("refunded_minor" >= 0 AND "refunded_minor" <= "amount_minor"),
  ADD CONSTRAINT "chk_payments_winning_attempt_fields"
    CHECK ("successful_attempt_id" IS NULL OR ("provider_id" IS NOT NULL AND "provider_ref" IS NOT NULL)),
  -- Safeguard 1: A SUCCEEDED (or post-capture refunded) payment MUST reference a winning attempt
  ADD CONSTRAINT "chk_payments_succeeded_requires_attempt"
    CHECK (
      "status" NOT IN ('SUCCEEDED', 'REFUND_PENDING', 'PARTIALLY_REFUNDED', 'REFUNDED')
      OR "successful_attempt_id" IS NOT NULL
    );

ALTER TABLE "payment_providers"
  ADD CONSTRAINT "chk_providers_min_amount_positive"
    CHECK ("min_amount_minor" > 0),
  ADD CONSTRAINT "chk_providers_max_amount_valid"
    CHECK ("max_amount_minor" IS NULL OR "max_amount_minor" >= "min_amount_minor");

ALTER TABLE "refunds"
  ADD CONSTRAINT "chk_refunds_amount_positive"
    CHECK ("amount_minor" > 0);

ALTER TABLE "ledger_entries"
  ADD CONSTRAINT "chk_ledger_entries_amount_positive"
    CHECK ("amount_minor" > 0);

ALTER TABLE "fraud_alerts"
  ADD CONSTRAINT "chk_fraud_alerts_risk_score_bounds"
    CHECK ("risk_score" >= 0 AND "risk_score" <= 100);

-- Ledger account classification (no contradictory system/merchant combinations)
ALTER TABLE "ledger_accounts"
  ADD CONSTRAINT "chk_ledger_accounts_classification"
    CHECK (
      ("is_system" = true  AND "merchant_id" IS NULL) OR
      ("is_system" = false AND "merchant_id" IS NOT NULL)
    );

-- Ledger transaction source-reference matrix & no self-reversal
ALTER TABLE "ledger_transactions"
  ADD CONSTRAINT "chk_ledger_tx_not_both_payment_and_refund"
    CHECK (NOT ("payment_id" IS NOT NULL AND "refund_id" IS NOT NULL)),
  ADD CONSTRAINT "chk_ledger_tx_no_self_reversal"
    CHECK ("reversal_of_id" IS NULL OR "reversal_of_id" <> "id"),
  ADD CONSTRAINT "chk_ledger_tx_source_references"
    CHECK (
      ("transaction_type" = 'PAYMENT_CAPTURE'   AND "payment_id" IS NOT NULL AND "refund_id" IS NULL     AND "reversal_of_id" IS NULL) OR
      ("transaction_type" = 'PROVIDER_FEE'      AND "payment_id" IS NOT NULL AND "refund_id" IS NULL     AND "reversal_of_id" IS NULL) OR
      ("transaction_type" = 'REFUND'            AND "payment_id" IS NULL     AND "refund_id" IS NOT NULL AND "reversal_of_id" IS NULL) OR
      ("transaction_type" = 'REVERSAL'          AND "payment_id" IS NULL     AND "refund_id" IS NULL     AND "reversal_of_id" IS NOT NULL) OR
      ("transaction_type" = 'MANUAL_ADJUSTMENT' AND "payment_id" IS NULL     AND "refund_id" IS NULL     AND "reversal_of_id" IS NULL)
    );

-- ===========================================================================
-- 2. COMPOSITE FOREIGN KEYS (not representable cleanly in Prisma)
-- ===========================================================================

-- Winning attempt must match payment id, merchant, provider_id, and provider_ref
ALTER TABLE "payments"
  ADD CONSTRAINT "fk_payments_successful_attempt"
    FOREIGN KEY ("successful_attempt_id", "id", "merchant_id", "provider_id", "provider_ref")
    REFERENCES "payment_attempts" ("id", "payment_id", "merchant_id", "provider_id", "provider_ref")
    ON DELETE RESTRICT;

-- Reversal must reference an original transaction with matching merchant_id & currency
ALTER TABLE "ledger_transactions"
  ADD CONSTRAINT "fk_ledger_tx_reversal_of"
    FOREIGN KEY ("reversal_of_id", "merchant_id", "currency")
    REFERENCES "ledger_transactions" ("id", "merchant_id", "currency")
    ON DELETE RESTRICT;

-- ===========================================================================
-- 3. PARTIAL UNIQUE & HOT-PATH INDEXES
-- ===========================================================================

-- Prevent duplicate active payments for the same merchant order
CREATE UNIQUE INDEX "uq_payments_active_merchant_order"
  ON "payments" ("merchant_id", "order_id")
  WHERE "status" NOT IN ('CANCELLED', 'FAILED', 'EXPIRED');

-- Provider references uniqueness (when present)
CREATE UNIQUE INDEX "uq_payments_provider_ref"
  ON "payments" ("provider_id", "provider_ref")
  WHERE "provider_ref" IS NOT NULL;

CREATE UNIQUE INDEX "uq_payment_attempts_provider_ref"
  ON "payment_attempts" ("provider_id", "provider_ref")
  WHERE "provider_ref" IS NOT NULL;

CREATE UNIQUE INDEX "uq_refunds_provider_refund_ref"
  ON "refunds" ("provider_id", "provider_refund_ref")
  WHERE "provider_refund_ref" IS NOT NULL;

-- Only ONE full reversal per original ledger transaction initially
CREATE UNIQUE INDEX "uq_ledger_tx_single_reversal"
  ON "ledger_transactions" ("reversal_of_id")
  WHERE "reversal_of_id" IS NOT NULL;

-- Ledger account uniqueness split cleanly for system vs. merchant accounts
CREATE UNIQUE INDEX "uq_ledger_accounts_system_code_currency"
  ON "ledger_accounts" ("code", "currency")
  WHERE "merchant_id" IS NULL;

CREATE UNIQUE INDEX "uq_ledger_accounts_merchant_code_currency"
  ON "ledger_accounts" ("merchant_id", "code", "currency")
  WHERE "merchant_id" IS NOT NULL;

-- Hot-path partial indexes for background workers
CREATE INDEX "idx_payments_unknown_updated_at"
  ON "payments" ("updated_at")
  WHERE "status" = 'UNKNOWN';

CREATE INDEX "idx_refunds_unknown_updated_at"
  ON "refunds" ("updated_at")
  WHERE "status" = 'UNKNOWN';

CREATE INDEX "idx_outbox_pending_next_retry"
  ON "outbox_events" ("status", "next_retry_at")
  WHERE "status" IN ('PENDING', 'FAILED');

CREATE INDEX "idx_webhook_deliveries_pending_next_retry"
  ON "webhook_deliveries" ("status", "next_retry_at")
  WHERE "status" IN ('PENDING', 'FAILED');

-- ===========================================================================
-- 4. IMMUTABILITY & LIFECYCLE TRIGGERS
-- ===========================================================================

-- 4a. Ledger transaction immutability (allow DRAFT -> POSTED; block everything else on POSTED & all DELETEs)
CREATE OR REPLACE FUNCTION fn_enforce_ledger_tx_immutability()
RETURNS TRIGGER AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'ledger_transactions rows cannot be deleted (id=%)', OLD.id
      USING ERRCODE = 'check_violation';
  END IF;

  IF OLD.status = 'POSTED' THEN
    RAISE EXCEPTION 'POSTED ledger_transaction is immutable and cannot be modified (id=%)', OLD.id
      USING ERRCODE = 'check_violation';
  END IF;

  IF OLD.status = 'DRAFT' AND NEW.status = 'POSTED' AND NEW.posted_at IS NULL THEN
    NEW.posted_at := now();
  END IF;

  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER trg_ledger_tx_immutability
  BEFORE UPDATE OR DELETE ON "ledger_transactions"
  FOR EACH ROW
  EXECUTE FUNCTION fn_enforce_ledger_tx_immutability();

-- 4b. Ledger entries immutability (block INSERT, UPDATE, DELETE on POSTED transactions)
CREATE OR REPLACE FUNCTION fn_enforce_ledger_entry_immutability()
RETURNS TRIGGER AS $$
DECLARE
  v_old_status ledger_transaction_status;
  v_new_status ledger_transaction_status;
BEGIN
  IF TG_OP = 'INSERT' THEN
    SELECT "status" INTO v_new_status FROM "ledger_transactions" WHERE "id" = NEW.transaction_id;
    IF v_new_status = 'POSTED' THEN
      RAISE EXCEPTION 'Cannot INSERT ledger_entry into POSTED ledger_transaction (tx_id=%)', NEW.transaction_id
        USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
  END IF;

  IF TG_OP = 'DELETE' THEN
    SELECT "status" INTO v_old_status FROM "ledger_transactions" WHERE "id" = OLD.transaction_id;
    IF v_old_status = 'POSTED' THEN
      RAISE EXCEPTION 'Cannot DELETE ledger_entry from POSTED ledger_transaction (tx_id=%)', OLD.transaction_id
        USING ERRCODE = 'check_violation';
    END IF;
    RETURN OLD;
  END IF;

  -- UPDATE
  SELECT "status" INTO v_old_status FROM "ledger_transactions" WHERE "id" = OLD.transaction_id;
  SELECT "status" INTO v_new_status FROM "ledger_transactions" WHERE "id" = NEW.transaction_id;
  IF v_old_status = 'POSTED' OR v_new_status = 'POSTED' THEN
    RAISE EXCEPTION 'Cannot UPDATE ledger_entry belonging to a POSTED ledger_transaction (entry_id=%)', OLD.id
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER trg_ledger_entry_immutability
  BEFORE INSERT OR UPDATE OR DELETE ON "ledger_entries"
  FOR EACH ROW
  EXECUTE FUNCTION fn_enforce_ledger_entry_immutability();

-- 4c. Reversal rules: original MUST be POSTED and MUST NOT itself be a REVERSAL (Safeguard 2)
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
    WHERE "id" = NEW.reversal_of_id;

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

CREATE TRIGGER trg_validate_ledger_reversal
  BEFORE INSERT OR UPDATE OF "reversal_of_id", "transaction_type", "status" ON "ledger_transactions"
  FOR EACH ROW
  EXECUTE FUNCTION fn_validate_ledger_reversal();

-- 4d. Protect winning payment_attempt from mutation once referenced by payments.successful_attempt_id
CREATE OR REPLACE FUNCTION fn_protect_winning_payment_attempt()
RETURNS TRIGGER AS $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM "payments" WHERE "successful_attempt_id" = OLD.id
  ) THEN
    IF NEW.provider_id IS DISTINCT FROM OLD.provider_id
       OR NEW.provider_ref IS DISTINCT FROM OLD.provider_ref
       OR NEW.status <> 'SUCCEEDED' THEN
      RAISE EXCEPTION 'Cannot mutate winning payment_attempt referenced by payments (attempt_id=%)', OLD.id
        USING ERRCODE = 'check_violation';
    END IF;
  END IF;

  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER trg_protect_winning_payment_attempt
  BEFORE UPDATE OF "provider_id", "provider_ref", "status" ON "payment_attempts"
  FOR EACH ROW
  EXECUTE FUNCTION fn_protect_winning_payment_attempt();

-- 4e. Winning attempt status must be SUCCEEDED when linked from payments
CREATE OR REPLACE FUNCTION fn_validate_payment_winning_attempt_status()
RETURNS TRIGGER AS $$
DECLARE
  v_attempt_status payment_attempt_status;
BEGIN
  IF NEW.successful_attempt_id IS NULL THEN
    RETURN NEW;
  END IF;

  SELECT "status" INTO v_attempt_status
    FROM "payment_attempts"
    WHERE "id" = NEW.successful_attempt_id;

  IF v_attempt_status IS DISTINCT FROM 'SUCCEEDED' THEN
    RAISE EXCEPTION 'payments.successful_attempt_id must reference a SUCCEEDED attempt (attempt_id=%, status=%)',
      NEW.successful_attempt_id, v_attempt_status
      USING ERRCODE = 'check_violation';
  END IF;

  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER trg_validate_payment_winning_attempt_status
  BEFORE INSERT OR UPDATE OF "successful_attempt_id" ON "payments"
  FOR EACH ROW
  EXECUTE FUNCTION fn_validate_payment_winning_attempt_status();

-- 4f. Audit logs are append-only
CREATE OR REPLACE FUNCTION fn_audit_logs_immutable()
RETURNS TRIGGER AS $$
BEGIN
  RAISE EXCEPTION 'audit_logs are append-only and cannot be modified or deleted (id=%)', OLD.id
    USING ERRCODE = 'check_violation';
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER trg_audit_logs_immutable
  BEFORE UPDATE OR DELETE ON "audit_logs"
  FOR EACH ROW
  EXECUTE FUNCTION fn_audit_logs_immutable();

-- ===========================================================================
-- 5. DUAL-TABLE DEFERRED LEDGER VALIDATION (COMMIT-TIME)
-- ===========================================================================

CREATE OR REPLACE FUNCTION fn_validate_posted_ledger_tx(p_tx_id UUID)
RETURNS VOID AS $$
DECLARE
  v_tx_status      ledger_transaction_status;
  v_tx_currency    TEXT;
  v_tx_merchant_id UUID;
  v_entry_count    BIGINT;
  v_debit_sum      NUMERIC;
  v_credit_sum     NUMERIC;
  v_bad_currency   BIGINT;
  v_bad_acct_curr  BIGINT;
  v_bad_tenant     BIGINT;
BEGIN
  SELECT "status", "currency", "merchant_id"
    INTO v_tx_status, v_tx_currency, v_tx_merchant_id
    FROM "ledger_transactions"
    WHERE "id" = p_tx_id;

  -- Transaction deleted or still DRAFT: no final invariant required yet
  IF v_tx_status IS NULL OR v_tx_status <> 'POSTED' THEN
    RETURN;
  END IF;

  SELECT
    COUNT(*),
    COALESCE(SUM(CASE WHEN e."direction" = 'DEBIT'  THEN e."amount_minor" ELSE 0 END), 0),
    COALESCE(SUM(CASE WHEN e."direction" = 'CREDIT' THEN e."amount_minor" ELSE 0 END), 0),
    COALESCE(SUM(CASE WHEN e."currency" <> v_tx_currency THEN 1 ELSE 0 END), 0),
    COALESCE(SUM(CASE WHEN e."currency" <> a."currency"  THEN 1 ELSE 0 END), 0),
    COALESCE(SUM(CASE WHEN a."merchant_id" IS NOT NULL AND a."merchant_id" <> v_tx_merchant_id THEN 1 ELSE 0 END), 0)
  INTO v_entry_count, v_debit_sum, v_credit_sum, v_bad_currency, v_bad_acct_curr, v_bad_tenant
  FROM "ledger_entries" e
  JOIN "ledger_accounts" a ON a."id" = e."account_id"
  WHERE e."transaction_id" = p_tx_id;

  IF v_entry_count < 2 THEN
    RAISE EXCEPTION 'POSTED ledger_transaction must have at least 2 entries (tx_id=%, count=%)', p_tx_id, v_entry_count
      USING ERRCODE = 'check_violation';
  END IF;

  IF v_debit_sum <> v_credit_sum THEN
    RAISE EXCEPTION 'POSTED ledger_transaction is unbalanced (tx_id=%, debits=%, credits=%)', p_tx_id, v_debit_sum, v_credit_sum
      USING ERRCODE = 'check_violation';
  END IF;

  IF v_bad_currency > 0 THEN
    RAISE EXCEPTION 'Ledger entry currency does not match transaction currency (tx_id=%, expected=%)', p_tx_id, v_tx_currency
      USING ERRCODE = 'check_violation';
  END IF;

  IF v_bad_acct_curr > 0 THEN
    RAISE EXCEPTION 'Ledger entry currency does not match ledger account currency (tx_id=%)', p_tx_id
      USING ERRCODE = 'check_violation';
  END IF;

  IF v_bad_tenant > 0 THEN
    RAISE EXCEPTION 'Ledger entry references an account belonging to a different merchant (tx_id=%)', p_tx_id
      USING ERRCODE = 'check_violation';
  END IF;
END;
$$ LANGUAGE plpgsql;

CREATE OR REPLACE FUNCTION fn_trg_validate_ledger_from_tx()
RETURNS TRIGGER AS $$
BEGIN
  PERFORM fn_validate_posted_ledger_tx(NEW.id);
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE OR REPLACE FUNCTION fn_trg_validate_ledger_from_entry()
RETURNS TRIGGER AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    PERFORM fn_validate_posted_ledger_tx(OLD.transaction_id);
  ELSE
    PERFORM fn_validate_posted_ledger_tx(NEW.transaction_id);
    IF TG_OP = 'UPDATE' AND OLD.transaction_id <> NEW.transaction_id THEN
      PERFORM fn_validate_posted_ledger_tx(OLD.transaction_id);
    END IF;
  END IF;
  RETURN NULL;
END;
$$ LANGUAGE plpgsql;

CREATE CONSTRAINT TRIGGER trg_deferred_validate_ledger_tx
  AFTER INSERT OR UPDATE OF "status", "currency" ON "ledger_transactions"
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW
  EXECUTE FUNCTION fn_trg_validate_ledger_from_tx();

CREATE CONSTRAINT TRIGGER trg_deferred_validate_ledger_entry
  AFTER INSERT OR UPDATE OR DELETE ON "ledger_entries"
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW
  EXECUTE FUNCTION fn_trg_validate_ledger_from_entry();
