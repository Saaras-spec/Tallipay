# Tallipay Database Architecture (Phase 3 Design Proposal — Revised)

> **Status**: Final Proposal (v3) — awaiting final approval before implementing `packages/database/prisma/schema.prisma` and custom SQL migrations.

## Revision Summary (v2 → v3)

1. **Winning provider consistency**: Enforced `payments.(successful_attempt_id, id, merchant_id, provider_id, provider_ref)` composite FK against `payment_attempts` + non-null `CHECK` + immutability check on the winning attempt row.
2. **Refund reservation & transition integrity**: Documented the mandatory 5-step reservation TX, strict `payments` → `refunds` locking order across all paths (deadlock prevention), explicit terminal states (`SUCCEEDED`/`FAILED`), and no in-place retries of `FAILED` refunds.
3. **Reversal integrity**: Enforced no self-reversal (`CHECK`), single full reversal per original transaction (partial `UNIQUE`), matching `merchant_id` and `currency` (composite FK), and original-must-be-`POSTED` (trigger).
4. **Ledger account classification**: Added `CHECK` enforcing `(is_system = true AND merchant_id IS NULL) OR (is_system = false AND merchant_id IS NOT NULL)`.

## Revision Summary (v1 → v2)

1. **Strict ledger immutability**: Added `BEFORE INSERT` protection on `ledger_entries` blocking inserts into an already-`POSTED` transaction. Standardized the `DRAFT` → insert entries → `POSTED` write protocol. Explicitly prohibited `POSTED` → `DRAFT`, `UPDATE`, and `DELETE`.
2. **Dual-table deferred ledger validation**: Attached `DEFERRABLE INITIALLY DEFERRED` constraint triggers to **both** `ledger_transactions` and `ledger_entries`, validating entry count (≥ 2), debit = credit, entry currency = transaction currency, and entry currency = account currency.
3. **Extended refund lifecycle**: Added `PENDING`, `PROCESSING`, `SUCCEEDED`, `FAILED`, and `UNKNOWN` states, provider-side `idempotency_key`, reserved-amount concurrency checks, and safe `UNKNOWN` resolution.
4. **Ledger transaction reference integrity**: Added `transaction_type` enum (`PAYMENT_CAPTURE`, `REFUND`, `PROVIDER_FEE`, `REVERSAL`, `MANUAL_ADJUSTMENT`) with strict `CHECK` constraints preventing missing, wrong, or dual (`payment_id` + `refund_id`) references.
5. **Comprehensive composite foreign keys**: Extended `(id, merchant_id)` composite FKs across `payment_attempts`, `refunds`, `fraud_alerts`, `reconciliation_records`, `ledger_transactions`, `webhook_deliveries`, and enforced `ledger_entries` account-to-transaction tenant matching.
6. **Provider & winning-attempt tracking**: Separated `payments.provider_id` (active/winning provider) from `payment_attempts.provider_id` (per-attempt provider), added `payments.successful_attempt_id` composite FK, and added partial unique constraints for provider payment and refund references.

---

## 1. Design Principles

- **Primary store**: PostgreSQL 16+ accessed via Prisma ORM inside `@tallipay/database`.
- **Money representation**: Strictly `BIGINT` integer minor units (`amount_minor`, e.g., `10050` paise = ₹100.50). Zero floating-point columns for money anywhere in the schema.
- **Primary keys**: `UUID` generated with `gen_random_uuid()` (prevents sequential ID enumeration across merchants).
- **Timestamps**: `TIMESTAMPTZ` everywhere.
- **Multi-tenancy**: Every merchant-owned table carries `merchant_id`. Composite unique keys `(id, merchant_id)` enable **composite foreign keys** so PostgreSQL itself rejects cross-merchant links.
- **Custom SQL migrations**: Prisma cannot express `CHECK` constraints, partial unique indexes, deferred constraint triggers, or immutability triggers. These will live in custom Prisma migration SQL files under `packages/database/prisma/migrations/`.

---

## 2. Entity-Relationship Diagram

```mermaid
erDiagram
    User ||--o{ MerchantUser : belongs_to
    Merchant ||--o{ MerchantUser : has_members
    Merchant ||--o{ ApiKey : owns
    Merchant ||--o{ Payment : receives
    Merchant ||--o{ LedgerAccount : owns
    Merchant ||--o{ IdempotencyKey : scopes
    Merchant ||--o{ WebhookEndpoint : configures
    Merchant ||--o{ FraudAlert : owns
    Merchant ||--o{ ReconciliationRecord : owns

    PaymentProvider ||--o{ Payment : active_provider
    PaymentProvider ||--o{ PaymentAttempt : handles
    PaymentProvider ||--o{ Refund : processes
    PaymentProvider ||--o{ ProviderEvent : emits

    Payment ||--o{ PaymentAttempt : has_attempts
    Payment ||--o| PaymentAttempt : successful_attempt
    Payment ||--o{ Refund : has_refunds
    Payment ||--o{ FraudAlert : flagged_by
    Payment ||--o{ LedgerTransaction : capture_or_fee
    Payment ||--o{ ReconciliationRecord : reconciled_in

    Refund ||--o{ LedgerTransaction : refund_posting

    LedgerAccount ||--o{ LedgerEntry : records
    LedgerTransaction ||--|{ LedgerEntry : contains
    LedgerTransaction ||--o| LedgerTransaction : reversal_of

    WebhookEndpoint ||--o{ WebhookDelivery : receives
    OutboxEvent ||--o{ WebhookDelivery : triggers

    ReconciliationRun ||--o{ ReconciliationRecord : detects

    User {
        uuid id PK
        text email UK
        text password_hash
        enum role
        boolean is_active
        timestamptz created_at
    }
    Merchant {
        uuid id PK
        text name
        text slug UK
        enum status
        text default_currency
        timestamptz created_at
    }
    MerchantUser {
        uuid id PK
        uuid merchant_id FK
        uuid user_id FK
        enum role
    }
    ApiKey {
        uuid id PK
        uuid merchant_id FK
        text name
        text key_prefix
        text key_hash UK
        text[] scopes
        timestamptz expires_at
        timestamptz revoked_at
    }
    PaymentProvider {
        uuid id PK
        text code UK
        text name
        boolean is_enabled
        text[] supported_currencies
        int priority
    }
    Payment {
        uuid id PK
        uuid merchant_id FK
        text order_id
        bigint amount_minor
        text currency
        enum status
        uuid provider_id FK
        uuid successful_attempt_id FK
        text provider_ref
        bigint refunded_minor
        text correlation_id
        int version
        text fraud_check_status
        timestamptz created_at
    }
    PaymentAttempt {
        uuid id PK
        uuid payment_id FK
        uuid merchant_id FK
        uuid provider_id FK
        int attempt_number
        enum status
        text provider_ref
        text error_code
        int latency_ms
        boolean is_ambiguous
    }
    ProviderEvent {
        uuid id PK
        uuid provider_id FK
        text provider_event_id
        text event_type
        jsonb payload
        boolean signature_verified
        enum processing_status
    }
    IdempotencyKey {
        uuid id PK
        uuid merchant_id FK
        text operation
        text key
        text request_hash
        enum status
        int response_code
        jsonb response_body
        timestamptz expires_at
    }
    LedgerAccount {
        uuid id PK
        uuid merchant_id FK
        text code
        enum account_type
        text currency
        boolean is_system
    }
    LedgerTransaction {
        uuid id PK
        uuid merchant_id FK
        uuid payment_id FK
        uuid refund_id FK
        enum transaction_type
        enum status
        text currency
        text reference UK
        uuid reversal_of_id FK
        timestamptz posted_at
    }
    LedgerEntry {
        uuid id PK
        uuid transaction_id FK
        uuid account_id FK
        enum direction
        bigint amount_minor
        text currency
        timestamptz created_at
    }
    Refund {
        uuid id PK
        uuid payment_id FK
        uuid merchant_id FK
        uuid provider_id FK
        bigint amount_minor
        text currency
        enum status
        text idempotency_key
        text provider_refund_ref
        text reason
        boolean is_ambiguous
        text correlation_id
    }
    OutboxEvent {
        uuid id PK
        text aggregate_type
        uuid aggregate_id
        text event_type
        int schema_version
        text correlation_id
        jsonb payload
        enum status
        int attempt_count
        timestamptz next_retry_at
    }
    InboxEvent {
        uuid id PK
        text consumer_group
        text event_id
        text event_type
        enum status
        timestamptz processed_at
    }
    WebhookEndpoint {
        uuid id PK
        uuid merchant_id FK
        text url
        text secret_encrypted
        int secret_version
        text[] subscribed_events
        boolean is_active
    }
    WebhookDelivery {
        uuid id PK
        uuid endpoint_id FK
        uuid merchant_id FK
        uuid outbox_event_id FK
        text event_type
        enum status
        int attempt_count
        int last_http_status
        timestamptz next_retry_at
    }
    ReconciliationRun {
        uuid id PK
        timestamptz window_start
        timestamptz window_end
        enum status
        int total_checked
        int discrepancy_count
    }
    ReconciliationRecord {
        uuid id PK
        uuid run_id FK
        uuid merchant_id FK
        uuid payment_id FK
        enum mismatch_type
        jsonb expected_value
        jsonb actual_value
        enum investigation_status
    }
    FraudAlert {
        uuid id PK
        uuid merchant_id FK
        uuid payment_id FK
        text stage
        int risk_score
        enum decision
        jsonb triggered_rules
        text model_version
        enum status
    }
    Notification {
        uuid id PK
        uuid merchant_id FK
        text channel
        text recipient
        text template
        enum status
        jsonb payload
    }
    AuditLog {
        uuid id PK
        uuid merchant_id FK
        uuid actor_user_id FK
        text action
        text entity_type
        uuid entity_id
        text correlation_id
        jsonb metadata
        timestamptz created_at
    }
```

---

## 3. Tables & Purposes

| Group | Table | Purpose & Key Columns |
| --- | --- | --- |
| **Identity & Auth** | `users` | Login accounts (`email` unique, `password_hash`, `role`: `CUSTOMER`/`MERCHANT`/`ADMIN`). |
| | `merchants` | Tenant root entity (`slug` unique, `status`, `default_currency`). |
| | `merchant_users` | Join table linking users to merchants with per-merchant roles (`OWNER`, `DEVELOPER`, `VIEWER`). |
| | `api_keys` | SHA-256 `key_hash` + displayable `key_prefix`, `scopes`, `expires_at`, `revoked_at`. Raw keys never persisted. |
| **Providers** | `payment_providers` | Registry (`MOCK`, `RAZORPAY`), enabled flag, supported currencies, deterministic priority, min/max minor limits. |
| | `provider_events` | Raw incoming provider webhook events with `signature_verified`, deduplicated by `(provider_id, provider_event_id)`. |
| **Payments** | `payments` | Core payment record (`amount_minor BIGINT`, `currency`, `status` incl. `UNKNOWN`, `provider_id` winning/active provider, `successful_attempt_id`, `provider_ref`, `refunded_minor`, optimistic `version`, `correlation_id`, `fraud_check_status`). |
| | `payment_attempts` | Append-oriented history of every outbound provider attempt (`provider_id`, `attempt_number`, `status`, `provider_ref`, `latency_ms`, `is_ambiguous`). Multiple attempts preserve full provider history. |
| | `refunds` | Full/partial refunds (`provider_id`, `amount_minor`, `currency`, `status`: `PENDING`/`PROCESSING`/`SUCCEEDED`/`FAILED`/`UNKNOWN`, `idempotency_key`, `provider_refund_ref`, `is_ambiguous`, `correlation_id`). |
| **Idempotency** | `idempotency_keys` | Unique `(merchant_id, operation, key)` with SHA-256 `request_hash`, `status` (`IN_PROGRESS`/`COMPLETED`/`FAILED`), cached `response_code`/`response_body`, `expires_at`. |
| **Double-Entry Ledger** | `ledger_accounts` | Chart of accounts (`ASSET`, `LIABILITY`, `REVENUE`, `EXPENSE`, `CLEARING`, `PAYABLE`). System accounts have `merchant_id IS NULL, is_system = true`. Exposes `currency`. |
| | `ledger_transactions` | Immutable once `POSTED`. `transaction_type` (`PAYMENT_CAPTURE`, `REFUND`, `PROVIDER_FEE`, `REVERSAL`, `MANUAL_ADJUSTMENT`), `status` (`DRAFT`/`POSTED`), `currency`, unique `reference`, `reversal_of_id` self-FK, `posted_at`. |
| | `ledger_entries` | Immutable once parent transaction is `POSTED`. `direction` (`DEBIT`/`CREDIT`), `amount_minor BIGINT > 0`, `currency`. |
| **Messaging** | `outbox_events` | Staged domain events written in the same DB transaction as state changes (`PENDING`/`PUBLISHED`/`FAILED`/`DLQ`, `attempt_count`, `next_retry_at`). |
| | `inbox_events` | Consumer deduplication unique on `(consumer_group, event_id)`. |
| **Webhooks** | `webhook_endpoints` | Merchant outgoing webhook URLs, AES-256-GCM `secret_encrypted`, `secret_version` for rotation, subscribed events. |
| | `webhook_deliveries` | Attempt log per `(endpoint_id, outbox_event_id)` with HTTP status, retry count, `next_retry_at`, sanitized error. |
| **Ops & Compliance** | `reconciliation_runs` | Batch execution record with time window and summary counts. |
| | `reconciliation_records` | Detected mismatches (`MISSING_PAYMENT`, `AMOUNT_MISMATCH`, `STATUS_MISMATCH`, `DUPLICATE_PROVIDER_REF`, `MISSING_LEDGER_POSTING`, `LEDGER_IMBALANCE`, `REFUND_MISMATCH`). |
| | `fraud_alerts` | Stage 1 rule-based and Stage 2 ML assessments (`risk_score`, `triggered_rules`, `model_version`, `decision`: `ALLOW`/`FLAG`/`SKIPPED`). |
| | `notifications` | Decoupled async notification queue/history. |
| | `audit_logs` | Append-only audit trail for financial, config, and admin actions. |

---

## 4. Database Constraints & Custom SQL Enforcement

### 4.1 Positive Amount Checks
- `payments`: `CHECK (amount_minor > 0 AND refunded_minor >= 0 AND refunded_minor <= amount_minor)`
- `refunds`: `CHECK (amount_minor > 0)`
- `ledger_entries`: `CHECK (amount_minor > 0)`

### 4.2 Strict Ledger Immutability (Amendment #1)
- **`ledger_transactions` (`BEFORE UPDATE OR DELETE` trigger)**:
  - `DELETE`: always rejected.
  - `UPDATE` when `OLD.status = 'POSTED'`: always rejected (explicitly blocks `POSTED → DRAFT` and any metadata/amount/reference edit).
  - `UPDATE` when `OLD.status = 'DRAFT'` and `NEW.status = 'POSTED'`: **allowed** (sets `posted_at = COALESCE(NEW.posted_at, now())`).
  - `UPDATE` changing `merchant_id`, `currency`, `transaction_type`, `payment_id`, `refund_id`, `reversal_of_id` on `DRAFT` rows: permitted only while still `DRAFT` (or recommended to lock `merchant_id`/`currency` once entries exist).
- **`ledger_entries` (`BEFORE INSERT OR UPDATE OR DELETE` trigger)**:
  - Looks up parent `ledger_transactions.status` (`SELECT status FROM ledger_transactions WHERE id = COALESCE(NEW.transaction_id, OLD.transaction_id)`).
  - If parent `status = 'POSTED'`, **reject `INSERT`, `UPDATE`, and `DELETE`**.
  - On `UPDATE`, also reject changing `transaction_id` from a `DRAFT` row to a `POSTED` row or vice versa.
- **Required Write Protocol**:
  1. `INSERT INTO ledger_transactions (..., status = 'DRAFT')`
  2. `INSERT INTO ledger_entries (...)` (≥ 2 balanced rows)
  3. `UPDATE ledger_transactions SET status = 'POSTED', posted_at = now() WHERE id = ...`
  *Why*: Because `BEFORE INSERT` on `ledger_entries` blocks inserts into an already-`POSTED` transaction, inserting a transaction directly as `POSTED` would prevent inserting its own entries. Promoting `DRAFT → POSTED` at the end guarantees atomicity inside one DB transaction and permanently freezes the transaction immediately afterward.

### 4.3 Dual-Table Deferred Ledger Validation (Amendment #2)
- Attach a `CONSTRAINT TRIGGER ... DEFERRABLE INITIALLY DEFERRED` to **both**:
  - `ledger_transactions`: `AFTER INSERT OR UPDATE OF status, currency`
  - `ledger_entries`: `AFTER INSERT OR UPDATE OR DELETE`
- At `COMMIT`, for the affected `transaction_id`, if `ledger_transactions.status = 'POSTED'`:
  1. **Entry count**: `COUNT(*) >= 2`
  2. **Balanced**: `SUM(CASE WHEN direction = 'DEBIT' THEN amount_minor ELSE 0 END) = SUM(CASE WHEN direction = 'CREDIT' THEN amount_minor ELSE 0 END)`
  3. **Entry currency = transaction currency**: zero rows where `e.currency <> t.currency`
  4. **Entry currency = account currency**: zero rows where `e.currency <> a.currency`
  5. **Tenant consistency**: zero rows where `a.merchant_id IS NOT NULL AND a.merchant_id <> t.merchant_id`
- `DRAFT` transactions skip the final balance invariant until promoted to `POSTED`.
- **How ordering behaves**:
  - *Standard flow (`DRAFT` → insert entries → `POSTED`)*: Entry triggers see `DRAFT` (no-op); promotion trigger queues the transaction for commit-time check; at `COMMIT`, all 5 invariants are verified.
  - *Direct `INSERT` as `POSTED`*: Subsequent entry `INSERT` is blocked immediately by the `BEFORE INSERT` immutability trigger. Even if no entries were attempted, the deferred trigger on `ledger_transactions` catches `COUNT(*) < 2` at `COMMIT` and rolls back.

### 4.4 Ledger Transaction Source-Reference & Reversal Rules
Supported `transaction_type` values and enforced PostgreSQL `CHECK` constraint:

| `transaction_type` | `payment_id` | `refund_id` | `reversal_of_id` | Notes |
| --- | :---: | :---: | :---: | --- |
| `PAYMENT_CAPTURE` | **REQUIRED** | NULL | NULL | `reference = 'payment_capture:<payment_id>'` |
| `PROVIDER_FEE` | **REQUIRED** | NULL | NULL | `reference = 'provider_fee:<payment_id>'` |
| `REFUND` | NULL | **REQUIRED** | NULL | `reference = 'refund:<refund_id>'` |
| `REVERSAL` | NULL | NULL | **REQUIRED** | Points to original `POSTED` `ledger_transaction`; `reference = 'reversal:<orig_tx_id>'` |
| `MANUAL_ADJUSTMENT` | NULL | NULL | NULL | Requires `audit_logs` record & `ADMIN` approval |

Explicit `CHECK` ensures:
- `NOT (payment_id IS NOT NULL AND refund_id IS NOT NULL)` (never both payment and refund).
- Every `transaction_type` satisfies its exact NULL/NOT NULL column pattern above.
- System-level `MANUAL_ADJUSTMENT` requires an explicit `merchant_id` when affecting a merchant account.

**Strict Reversal Integrity (v3):**
- `CHECK (reversal_of_id IS NULL OR reversal_of_id <> id)` — a transaction cannot reverse itself.
- `UNIQUE (reversal_of_id) WHERE reversal_of_id IS NOT NULL` — allows at most **one** full reversal per original transaction initially; duplicate reversal requests fail cleanly at the DB level.
- Composite FK `(reversal_of_id, merchant_id, currency)` → `ledger_transactions(id, merchant_id, currency)` *(requires `UNIQUE (id, merchant_id, currency)` on `ledger_transactions`)* — guarantees reversal merchant and currency match the original transaction.
- `BEFORE INSERT OR UPDATE OF reversal_of_id, status` trigger on `ledger_transactions` — verifies the referenced original transaction exists and has `status = 'POSTED'` (cannot reverse a `DRAFT` transaction).
- Deterministic `reference = 'reversal:<original_tx_id>'` provides a secondary idempotency guard.

### 4.4b Ledger Account Classification (v3)
- `ledger_accounts`: `CHECK ((is_system = true AND merchant_id IS NULL) OR (is_system = false AND merchant_id IS NOT NULL))`
  - System accounts (e.g., Payment Clearing, Provider Fees) must have `merchant_id IS NULL` and `is_system = true`.
  - Merchant-owned accounts (e.g., Merchant Payable) must have a non-null `merchant_id` and `is_system = false`.
  - Contradictory combinations are impossible at the database level.

### 4.4c Winning Provider Consistency (v3)
`payments` keeps `provider_id`, `provider_ref`, and `successful_attempt_id` so hot-path reads and incoming webhook lookups (`WHERE provider_id = $1 AND provider_ref = $2`) avoid joining `payment_attempts`. To eliminate any possibility of drift between `payments` and `payment_attempts`:
- `payment_attempts` exposes `UNIQUE (id, payment_id, merchant_id, provider_id, provider_ref)`.
- `payments` adds `CHECK (successful_attempt_id IS NULL OR (provider_id IS NOT NULL AND provider_ref IS NOT NULL))`.
- `payments` adds composite FK `(successful_attempt_id, id, merchant_id, provider_id, provider_ref)` → `payment_attempts(id, payment_id, merchant_id, provider_id, provider_ref)`.
- Trigger on `payment_attempts` (`BEFORE UPDATE OF provider_id, provider_ref, status`) prevents mutating the winning attempt's `provider_id`/`provider_ref` or leaving `SUCCEEDED` once referenced by `payments.successful_attempt_id`.
- **Why this choice**: Preserves fast single-table webhook/read performance while letting PostgreSQL enforce mathematical equality with zero background sync jobs.

### 4.5 Multi-Tenant Composite Foreign Keys
Every merchant-owned parent exposes `UNIQUE (id, merchant_id)`. Child tables reference the composite pair so PostgreSQL rejects cross-merchant links:

| Child Table | Composite FK | Target |
| --- | --- | --- |
| `payment_attempts` | `(payment_id, merchant_id)` | `payments(id, merchant_id)` |
| `payments` | `(successful_attempt_id, id, merchant_id, provider_id, provider_ref)` | `payment_attempts(id, payment_id, merchant_id, provider_id, provider_ref)` |
| `refunds` | `(payment_id, merchant_id)` | `payments(id, merchant_id)` |
| `fraud_alerts` | `(payment_id, merchant_id)` | `payments(id, merchant_id)` |
| `reconciliation_records` | `(payment_id, merchant_id)` | `payments(id, merchant_id)` *(checked when `payment_id IS NOT NULL`)* |
| `ledger_transactions` | `(payment_id, merchant_id)` | `payments(id, merchant_id)` *(when `payment_id IS NOT NULL`)* |
| `ledger_transactions` | `(refund_id, merchant_id)` | `refunds(id, merchant_id)` *(when `refund_id IS NOT NULL`)* |
| `ledger_transactions` | `(reversal_of_id, merchant_id, currency)` | `ledger_transactions(id, merchant_id, currency)` *(when `reversal_of_id IS NOT NULL`)* |
| `ledger_entries` | Trigger check | `ledger_accounts.merchant_id IS NULL OR ledger_accounts.merchant_id = ledger_transactions.merchant_id` |
| `webhook_deliveries` | `(endpoint_id, merchant_id)` | `webhook_endpoints(id, merchant_id)` |

### 4.6 Unique & Partial Unique Indexes (incl. Provider References — Amendment #6)
- `payments`: `UNIQUE (merchant_id, order_id) WHERE status NOT IN ('CANCELLED', 'FAILED', 'EXPIRED')`
- `payments`: `UNIQUE (provider_id, provider_ref) WHERE provider_ref IS NOT NULL`
- `payment_attempts`: `UNIQUE (payment_id, attempt_number)`
- `payment_attempts`: `UNIQUE (provider_id, provider_ref) WHERE provider_ref IS NOT NULL`
- `refunds`: `UNIQUE (provider_id, provider_refund_ref) WHERE provider_refund_ref IS NOT NULL`
- `refunds`: `UNIQUE (merchant_id, idempotency_key)`
- `idempotency_keys`: `UNIQUE (merchant_id, operation, key)`
- `provider_events`: `UNIQUE (provider_id, provider_event_id)`
- `inbox_events`: `UNIQUE (consumer_group, event_id)`
- `ledger_transactions`: `UNIQUE (reference)`
- `ledger_accounts`: partial unique `(code, currency) WHERE merchant_id IS NULL` and `(merchant_id, code, currency) WHERE merchant_id IS NOT NULL`

### 4.7 Audit Log Immutability & Hot-Path Indexes
- `audit_logs`: `BEFORE UPDATE OR DELETE` trigger raising an exception.
- Hot-path indexes:
  - `payments (merchant_id, status, created_at DESC)`
  - `payments (status, updated_at) WHERE status = 'UNKNOWN'`
  - `refunds (status, updated_at) WHERE status = 'UNKNOWN'`
  - `outbox_events (status, next_retry_at) WHERE status IN ('PENDING', 'FAILED')`
  - `webhook_deliveries (status, next_retry_at) WHERE status IN ('PENDING', 'FAILED')`
  - `ledger_entries (account_id, created_at DESC)`
  - `idempotency_keys (expires_at)`

---

## 5. Payment, Ledger & Refund Flows

### Flow A: Payment Capture (Single Atomic Transaction — ADR-002)
Inside **one** PostgreSQL transaction:
1. `SELECT ... FROM payments WHERE id = $1 FOR UPDATE`.
2. Validate transition (`PROCESSING`/`AUTHORIZED`/`UNKNOWN` → `SUCCEEDED`).
3. Update `payment_attempts` row for the winning attempt to `SUCCEEDED` with `provider_ref`.
4. Update `payments SET status = 'SUCCEEDED', provider_id = attempt.provider_id, successful_attempt_id = attempt.id, provider_ref = attempt.provider_ref, version = version + 1`.
5. Insert `ledger_transactions` with `status = 'DRAFT'`, `transaction_type = 'PAYMENT_CAPTURE'`, `payment_id = payment.id`, `refund_id = NULL`, `reference = 'payment_capture:' || payment.id`.
6. Insert balanced `ledger_entries` (`DEBIT` Payment Clearing, `CREDIT` Merchant Payable, matching currency).
7. `UPDATE ledger_transactions SET status = 'POSTED', posted_at = now()`.
8. Insert `outbox_events` (`event_type = 'payment.succeeded'`, `aggregate_id = payment.id`).
9. At `COMMIT`, the deferred validation trigger verifies all 5 ledger invariants. Failure rolls back the entire transaction atomically.

### Flow B: Uncertain Payment Outcome (`UNKNOWN` — ADR-003)
1. Provider call times out or returns 5xx.
2. Insert/update `payment_attempts` with `is_ambiguous = true`.
3. Transition `payments.status` → `UNKNOWN` (never `FAILED`). No ledger entry is posted.
4. No automatic failover to another provider.
5. Background `unknown-resolver` worker polls `provider.fetchPayment()`, and either runs **Flow A**, transitions `UNKNOWN → FAILED`, or raises a `reconciliation_records` entry past TTL.

### Flow C: Refund Lifecycle & Reservation Integrity (v3)

**Mandatory Lock Ordering (Deadlock Prevention):** Every refund creation, update, webhook, and `UNKNOWN`-resolution transaction **must lock `payments` first (`FOR UPDATE`), then `refunds` (`FOR UPDATE`)**.

**Permitted Refund State Transitions:**
- `PENDING → PROCESSING` (immediately before outbound provider call)
- `PROCESSING → SUCCEEDED | FAILED | UNKNOWN`
- `UNKNOWN → SUCCEEDED | FAILED`
- `SUCCEEDED` and `FAILED` are **terminal** (no in-place retry of `FAILED` refunds).
- **Retry policy**: A `FAILED` refund is never transitioned back to `PENDING` or `PROCESSING`. After a *definitive* provider failure, a merchant must submit a **new** refund request with a **new** `idempotency_key` (creating a fresh reservation row). An `UNKNOWN` refund **blocks** creating a replacement refund for the same captured balance until resolved via `provider.fetchRefund()`, verified webhook, or reconciliation.

**Step 1 — Mandatory 5-Step Reservation Transaction (DB TX #1):**
1. Lock the `payments` row (`SELECT ... FROM payments WHERE id = $1 FOR UPDATE`).
2. Calculate completed refunds (`payment.refunded_minor`) and active refund reservations (`SUM(amount_minor) FROM refunds WHERE payment_id = $1 AND status IN ('PENDING', 'PROCESSING', 'UNKNOWN')`).
3. Validate `payment.status IN ('SUCCEEDED', 'PARTIALLY_REFUNDED')` and `payment.refunded_minor + reserved + requested_amount <= payment.amount_minor`.
4. Insert the `refunds` reservation row (`status = 'PENDING'`, `provider_id = payment.provider_id`, unique `(merchant_id, idempotency_key)`).
5. Commit. *(No ledger entry is posted yet.)*

**Step 2 — Call Provider (outside DB TX):**
1. Transition `refunds.status` → `PROCESSING`.
2. Call `provider.initiateRefund(..., { idempotencyKey })`.
3. **If timeout / 5xx / ambiguous**: set `refunds.status = 'UNKNOWN'`, `is_ambiguous = true`. Do **not** post ledger entries and do **not** retry blindly. Resolve via `provider.fetchRefund()` or verified webhook.
4. **If definitive failure**: set `refunds.status = 'FAILED'` (releases the reserved amount automatically).

**Step 3 — Authoritative Refund Confirmation (Single Atomic DB TX #2):**
1. Lock `payments` row (`FOR UPDATE`), then lock `refunds` row (`FOR UPDATE`) — same locking order as Step 1.
2. Confirm refund is not already `SUCCEEDED` (idempotent no-op if duplicate callback).
3. Update `refunds.status = 'SUCCEEDED'`, `provider_refund_ref = $ref`.
4. Increment `payments.refunded_minor += refund.amount_minor` and set `payments.status` to `PARTIALLY_REFUNDED` or `REFUNDED`.
5. Insert `ledger_transactions` as `DRAFT` (`transaction_type = 'REFUND'`, `refund_id = refund.id`, `payment_id = NULL`, `reference = 'refund:' || refund.id`).
6. Insert balanced reversal `ledger_entries` (`DEBIT` Merchant Payable, `CREDIT` Payment Clearing).
7. `UPDATE ledger_transactions SET status = 'POSTED', posted_at = now()`.
8. Insert `outbox_events` (`event_type = 'payment.refunded'`).
9. At `COMMIT`, deferred trigger validates balance, currencies, and tenant consistency.

---

## 6. Multi-Tenancy & PostgreSQL RLS Trade-Offs

- **Primary defense**: Mandatory `merchant_id` scoping in services/repositories + **comprehensive composite FKs** (Section 4.5) + automated cross-merchant tests.
- **PostgreSQL RLS trade-offs**: Adds connection-pooling complexity (`SET LOCAL app.current_merchant_id`) and friction for cross-merchant workers/reconciliation/admin jobs. Deferred as an optional Phase 17 hardening step.

---

## 7. Race Conditions & Mitigations

| Race Condition | Mitigation |
| --- | --- |
| Concurrent `POST /api/payments` with same `Idempotency-Key` | `UNIQUE (merchant_id, operation, key)` serializes inserts; returns `409` if `IN_PROGRESS` or cached response if `COMPLETED`. |
| Duplicate provider webhook (5× simultaneously) | `provider_events` unique `(provider_id, provider_event_id)` + `FOR UPDATE` on `payments`/`refunds` + unique `ledger_transactions.reference`. |
| Webhook & `UNKNOWN` resolver race on payment | Both lock `payments` with `FOR UPDATE`; first commits capture, second exits idempotently. |
| Webhook & `UNKNOWN` resolver race on refund | Both lock `payments` and `refunds` with `FOR UPDATE`; unique `reference = 'refund:<id>'` prevents duplicate ledger posting. |
| Two concurrent partial refunds exceeding captured amount | `FOR UPDATE` on `payments` + reservation sum across `PENDING`/`PROCESSING`/`UNKNOWN` + DB `CHECK (refunded_minor <= amount_minor)`. |
| Inserting entries into an already-`POSTED` ledger transaction | `BEFORE INSERT` trigger on `ledger_entries` rejects immediately. |
| Direct `POSTED` insert skipping entries / unbalanced entries | Dual-table `DEFERRABLE INITIALLY DEFERRED` constraint triggers reject commit if `< 2` entries, unbalanced, or currency/tenant mismatch. |
| Cross-merchant FK spoofing (refund/alert/ledger/webhook) | Composite FKs `(id, merchant_id)` reject mismatch at PostgreSQL level. |
| Outbox multi-worker contention | `FOR UPDATE SKIP LOCKED` on `outbox_events`. |
| Kafka crash after DB commit, before ack | `inbox_events` unique `(consumer_group, event_id)` deduplicates redeliveries. |

---

## 8. Alternatives Rejected & Interview Questions

- **Alternatives rejected**:
  - *Allowing direct `INSERT` with `status = 'POSTED'`*: Conflicts with strict `BEFORE INSERT` immutability on `ledger_entries`; `DRAFT → entries → POSTED` inside one transaction is airtight.
  - *Posting refund ledger entries when refund is requested (`PENDING`)*: Risks ghost accounting if the provider rejects the refund; only authoritative confirmation posts entries.
  - *Checking only `refunded_minor` without reserving in-flight refunds*: Allows two concurrent partial refunds to both pass validation and over-refund at the provider.
  - *Single `provider_id` on `payments` without `successful_attempt_id`*: Loses lineage of which attempt actually processed the payment.
- **Likely interview questions**:
  1. *Why does blocking `INSERT` on `ledger_entries` for `POSTED` transactions require a `DRAFT → entries → POSTED` write protocol?*
  2. *Why attach deferred constraint triggers to both `ledger_transactions` and `ledger_entries`?*
  3. *How do you prevent two concurrent partial refunds from over-refunding when the provider call happens outside the DB transaction?*
  4. *Why enforce `NOT (payment_id IS NOT NULL AND refund_id IS NOT NULL)` in SQL rather than only in TypeScript?*
  5. *How does `successful_attempt_id` preserve provider history when multiple attempts exist?*
