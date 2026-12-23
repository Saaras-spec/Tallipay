# Architecture Decisions Log

All significant architectural and engineering decisions for **Tallipay** are recorded here in lightweight ADR format.

---

## ADR-001: Modular Monolith with Independent Background Workers
- **Date**: 2026-12-22
- **Status**: Accepted (Phase 1)
- **Context**: A distributed payment platform needs strong transactional guarantees across payments, ledger, idempotency, and outbox records while still demonstrating asynchronous processing (Kafka, outbox publisher, webhook delivery, reconciliation, ML fraud scoring).
- **Decision**: Build the core backend (`apps/api`) as a NestJS modular monolith with strict module boundaries and dependency-injected interfaces. Run asynchronous workloads in separate worker entry points (`apps/workers`) sharing the same workspace packages. Keep the Python ML fraud service (`apps/fraud-ml`) separate because it uses the Python/FastAPI/Scikit-learn ecosystem.
- **Alternatives Rejected**:
  - *Many independent microservices from day 1*: Adds network failure modes, distributed transaction complexity, and deployment overhead without solving a real scaling bottleneck yet.
  - *Single process running API + all consumers*: Couples API latency and crash blast radius to background jobs.

---

## ADR-002: Atomic Single-Transaction Commit for Payment Capture, Ledger Posting, and Outbox
- **Date**: 2026-12-22
- **Status**: Accepted (Phase 1 — Override #2)
- **Context**: If a payment is marked `SUCCEEDED` in one transaction and the ledger posting happens later via a Kafka consumer, a crash or lag creates a window where the payment appears succeeded with no accounting record.
- **Decision**: Commit three things atomically inside **one PostgreSQL transaction**:
  1. Payment status transition (e.g., to `SUCCEEDED`)
  2. Balanced double-entry `LedgerTransaction` + `LedgerEntry` rows
  3. Corresponding `OutboxEvent` row (e.g., `payment.succeeded`, `ledger.posted`)
  Kafka consumers are used for downstream asynchronous work—never for the initial ledger posting.
- **Alternatives Rejected**:
  - *Eventual-consistency ledger posting via Kafka consumer*: Introduces drift between payment truth and ledger truth.
  - *Dual writes (DB write + direct Kafka publish)*: Fails if the process crashes between DB commit and Kafka ack.

---

## ADR-003: Explicit `UNKNOWN` Payment State for Unresolved Provider Outcomes
- **Date**: 2026-12-22
- **Status**: Accepted (Phase 1 — Override #1)
- **Context**: Network timeouts or 5xx responses from a payment provider do not prove whether the customer was charged. Retrying by creating a new charge risks double-charging.
- **Decision**: Add `UNKNOWN` to the payment lifecycle state machine. Any timeout or ambiguous provider response transitions the payment to `UNKNOWN` (not `FAILED`). Automatic failover to a second provider is strictly forbidden from `UNKNOWN`.
- **Resolution Path**:
  1. Background verification worker polls `provider.fetchPayment()` using exponential backoff with jitter.
  2. Incoming verified provider webhooks resolve `UNKNOWN` -> `SUCCEEDED` or `FAILED` idempotently.
  3. If unresolved past the configured window, a reconciliation discrepancy is raised for manual/admin investigation.
- **Alternatives Rejected**:
  - *Treat timeout as `FAILED`*: Risks double-charging if the provider actually captured the funds.
  - *Automatic failover to another provider on timeout*: Causes duplicate charges across providers.

---

## ADR-004: Database-Enforced Ledger Balance and Immutability
- **Date**: 2026-12-22
- **Status**: Accepted (Phase 1 — Override #3)
- **Context**: Application-level checks alone can be bypassed by bugs, race conditions, or manual SQL scripts.
- **Decision**: Enforce financial invariants in PostgreSQL using custom SQL migrations alongside Prisma (inside `packages/database`):
  - Monetary amounts stored strictly as integer minor units (`BIGINT`, e.g., paise for INR).
  - `CHECK (amount_minor > 0)` on `ledger_entries`.
  - **Deferred constraint trigger** on `ledger_entries` verifying at commit that every posted `ledger_transaction` has `SUM(debits) = SUM(credits)` and at least two entries.
  - Triggers blocking `UPDATE` and `DELETE` on posted `ledger_transactions` and `ledger_entries`.
- **Alternatives Rejected**:
  - *Application-only validation*: Fails to protect against direct SQL updates or partial inserts.
  - *Floating-point math in JS*: Rounding bugs; integer minor units eliminate precision errors.

---

## ADR-005: Idempotency Built with Payment Engine
- **Date**: 2026-12-22
- **Status**: Accepted (Phase 1 — Override #4)
- **Context**: Retrofitting idempotency onto an existing payment engine risks leaving non-idempotent race windows.
- **Decision**: Implement PostgreSQL-backed idempotency (`IdempotencyKey` table with unique `(merchantId, operation, key)` constraint, request SHA-256 fingerprint, response snapshot, and expiration) alongside the payment engine. Concurrency conflicts are serialized via unique constraint + row-level state (`IN_PROGRESS` / `COMPLETED`).
- **Alternatives Rejected**:
  - *Redis-only idempotency*: Vulnerable to eviction, restart loss, or non-atomic split from PostgreSQL.
  - *Deferring idempotency until after the payment engine*: Violates correctness-first priority.

---

## ADR-006: Fail-Open Fraud Service & Honest ML Claims
- **Date**: 2026-12-22
- **Status**: Accepted (Phase 1 — Override #5)
- **Context**: An unavailable ML sidecar must not cause total payment outage, and models trained on unrelated public datasets cannot be claimed as production-validated for Tallipay traffic.
- **Decision**: Wrap calls to `apps/fraud-ml` with strict timeouts. If unavailable, log the failure, emit a metric, record `fraud_check_status = SKIPPED`, and allow payment processing to continue (fail-open). Stage 2 ML scores flag transactions for review rather than auto-rejecting. Documentation will explicitly state dataset provenance and limitations.
- **Alternatives Rejected**:
  - *Fail-closed fraud check*: Creates a hard dependency between checkout availability and the ML service.
  - *Auto-blocking on unvalidated ML model*: Risks rejecting legitimate payments.

---

## ADR-007: Incremental Infrastructure & Tests in Every Phase
- **Date**: 2026-12-22
- **Status**: Accepted (Phase 1 — Override #4)
- **Context**: Waiting until the end for tests or Docker Compose slows feedback and risks broken migrations.
- **Decision**:
  - Add PostgreSQL to `docker-compose.yml` during foundation setup.
  - Write unit and/or integration tests in **every phase**.
  - Add Redis, Kafka, Prometheus, Grafana, API, web, and fraud-ml services incrementally as their phases arrive.
- **Alternatives Rejected**:
  - *SQLite or mocked DB for early phases*: Hides PostgreSQL-specific constraints and deferred triggers.
  - *Deferring all testing until the end*: High regression risk.

---

## ADR-008: Finalized Brand Identity — Tallipay
- **Date**: 2026-12-22
- **Status**: Accepted
- **Context**: Initial prompt referenced two names; the repository is named `Tallipay`.
- **Decision**: Standardize all documentation, package scopes (`@tallipay/*`), Docker container names, and code references on **Tallipay**. Do not use any alternate project name.

---

## ADR-009: Turborepo + npm Workspaces Monorepo
- **Date**: 2026-12-22
- **Status**: Accepted
- **Context**: Splitting shared types, validation schemas, database schema, config, logger, observability, and lint/TS configs into dedicated workspace packages prevents coupling and enables clean task orchestration across `apps/web`, `apps/api`, and `apps/workers`.
- **Decision**:
  - Use **Turborepo + npm workspaces** for all JS/TS apps and packages under `@tallipay/*`.
  - Keep `apps/fraud-ml` inside `apps/` with its own independent Python environment (`pyproject.toml` / `requirements.txt`).
  - Keep the Prisma schema and migrations inside `packages/database` (`@tallipay/database`).
  - Enforce a strict acyclic dependency graph between shared packages.
- **Alternatives Rejected**:
  - *Flat npm workspaces without Turborepo*: Loses dependency-aware task pipelines (`^build`) and caching across growing packages.
  - *Putting `prisma/` at the repo root*: Breaks encapsulation; `packages/database` owns the schema, generated client, and DB helpers cleanly.
  - *Separate `services/` top-level folder for Python*: Unifies all deployable apps cleanly under `apps/` as requested.

---

## ADR-010: Refresh Token Family Rotation & Coexisting JWT / API Key Contexts
- **Date**: 2026-12-23
- **Status**: Accepted (Phase 4)
- **Context**: Bearer JWTs and merchant API keys serve different callers (human dashboard sessions vs. server-to-server merchant integrations) and must never confuse authorization contexts or allow silent refresh-token replay.
- **Decision**:
  - Store only SHA-256 hashes of CSPRNG refresh tokens in `refresh_tokens` grouped by `family_id`. Lock rows with `SELECT ... FOR UPDATE` on `/auth/refresh`; if a previously rotated or revoked token is replayed, revoke the entire `family_id`, increment `users.token_version` (invalidating active access JWTs immediately), and record `auth.refresh.reuse_detected`.
  - Authenticate API keys (`tp_live_<12-hex-prefix>_<48-hex-secret>`) via `x-api-key` lookup on unique `key_prefix` + `crypto.timingSafeEqual` on SHA-256 `key_hash`. Reject requests sending both `Authorization` and `x-api-key`. Opt routes into API key auth explicitly via `@AllowApiKey()` + `@Scopes(...)`.
- **Alternatives Rejected**:
  - *Stateless JWT refresh tokens*: Cannot detect replay or revoke compromised sessions before expiry.
  - *Scanning all API keys with Argon2/bcrypt*: O(N) CPU cost per API request; prefix-indexed lookup + SHA-256 + `timingSafeEqual` on 192-bit CSPRNG secrets is O(log N) and brute-force resistant.

---

## ADR-011: Short DB Transactions Around Provider Calls & Two-Layer Idempotency
- **Date**: 2026-12-23
- **Status**: Accepted (Phase 5)
- **Context**: Holding a PostgreSQL transaction open while calling an external payment provider exhausts connection pools and amplifies lock contention. Additionally, API-level idempotency (preventing duplicate `Payment` rows from merchant retries) is distinct from provider-side idempotency (preventing duplicate charges on outbound provider calls).
- **Decision**:
  - Split payment creation into **two short DB transactions** (TX #1 creates `Payment` + `PaymentAttempt #1`; external `provider.initiatePayment()` runs outside any DB TX; TX #2 locks `payments` `FOR UPDATE` and persists the state transition).
  - Scope API idempotency by `(merchant_id, operation, key)` in `idempotency_keys` with canonical SHA-256 fingerprinting and `409` on payload mismatch.
  - Pass a deterministic `providerIdempotencyKey` (`tallipay_pay_<paymentId>_att_<attemptNumber>`) to the provider adapter.
- **Alternatives Rejected**:
  - *Single long DB transaction wrapping the HTTP provider call*: Holds row locks and pool connections across network latency/timeouts.
  - *In-memory idempotency map*: Fails across restarts and concurrent instances.

---

## ADR-012: Stale `IN_PROGRESS` Idempotency Recovery & In-Flight `PROCESSING` Lock
- **Date**: 2026-12-23
- **Status**: Accepted (Phase 5 Hardening)
- **Context**: If the API process crashes after creating `Payment` + `PaymentAttempt` (and after the provider captures funds) but before updating `idempotency_keys` to `COMPLETED`, a client retry with the same `Idempotency-Key` must recover safely without creating a second payment or blindly initiating a second provider attempt. Additionally, an expiration worker must never expire a payment whose provider call is actively in flight.
- **Decision**:
  - Attach `idempotency_keys.resource_id = payment.id` inside DB TX #1 alongside `Payment` creation.
  - Transition `Payment` to `PROCESSING` inside DB TX #1 before calling the external provider; only transition `PROCESSING -> PENDING` if the provider explicitly returns an async `PENDING` status. Thus `PaymentExpirationService` (`WHERE status IN ('CREATED', 'PENDING')`) never races with in-flight provider calls.
  - When a retry encounters an `IN_PROGRESS` key past `IDEMPOTENCY_STALE_MS`, atomically claim recovery via `UPDATE idempotency_keys SET updated_at = now() WHERE id = $1 AND status = 'IN_PROGRESS' AND updated_at <= $cutoff RETURNING id, resource_id`. The single winner calls `verifyPaymentInternal()` on the existing `resource_id` (never creating a new payment or attempt) and completes the idempotency record.
- **Alternatives Rejected**:
  - *Infinite polling on `IN_PROGRESS`*: Deadlocks retries permanently after a process crash.
  - *Deleting stale `IN_PROGRESS` rows blindly*: Causes duplicate payments and double charges if the original payment was already sent to the provider.

---

## ADR-013: Atomic Capture + Ledger + Outbox & Ledger-Posting Idempotency
- **Date**: 2026-12-23
- **Status**: Accepted (Phase 6)
- **Context**: Payment capture must never leave `payments.status = 'SUCCEEDED'` without balanced ledger entries and a `payment.succeeded` outbox event. Furthermore, API-level idempotency (`idempotency_keys`) protects `POST /api/payments`, whereas `POST /api/payments/:id/verify` or concurrent callbacks can still invoke capture confirmation.
- **Decision**:
  - Execute `PaymentAttempt` update, `Payment` `SUCCEEDED` update, `LedgerTransaction` (`DRAFT` → entries → `POSTED`), and `OutboxEvent` (`payment.succeeded`) inside **one PostgreSQL transaction** (`commitPaymentCaptureInTx`).
  - Enforce **ledger-posting idempotency** via `ledger_transactions.reference` (`payment_capture:<paymentId>`) + `uq_outbox_payment_succeeded` partial unique index, distinct from API request idempotency (`idempotency_keys`).
  - Distinguish internal `PAYMENT_CLEARING` recognition from bank settlement; `AUTHORIZED` holds never trigger ledger posting.
- **Alternatives Rejected**:
  - *Async ledger posting via Kafka consumer*: Introduces a window where `SUCCEEDED` payments lack ledger records.
  - *Application-only balance calculation in memory*: Fails under large ledger volumes; PostgreSQL `SUM(...)` aggregation on `POSTED` transactions scales cleanly.

---

## ADR-014: Inactive Account `UPDATE` Protection, `FOR SHARE` Locking & Clearing Guard
- **Date**: 2026-12-23
- **Status**: Accepted (Phase 6 Hardening)
- **Context**: An `INSERT`-only trigger on `ledger_entries` could be bypassed by inserting a `DRAFT` entry on an active account and updating `account_id` to an inactive account, or raced by concurrent deactivation. Furthermore, accidentally deactivating a system `PAYMENT_CLEARING` account would break all captures in that currency.
- **Decision**:
  - Extend `trg_reject_inactive_ledger_account_entry` to `BEFORE INSERT OR UPDATE OF account_id` with `SELECT is_active ... FOR SHARE` on `ledger_accounts`.
  - Block deactivating active system `PAYMENT_CLEARING` accounts in `LedgerAccountService.setAccountActiveStatusAdmin()`.
- **Alternatives Rejected**:
  - *Application-only `isActive` check*: Vulnerable to concurrent deactivation races between `findMany` and `createMany`.

---

## ADR-015: Atomic Refund Reservation, Strict Lock Ordering & `REFUND` Ledger Posting
- **Date**: 2026-12-23
- **Status**: Accepted (Phase 7)
- **Context**: Concurrent partial refunds against a captured payment must never exceed `payments.amount_minor`, external provider refund calls must not hold DB transactions open, and `UNKNOWN` refunds must block overlapping over-refunds until resolved.
- **Decision**:
  - Enforce strict lock order **`payments` (`FOR UPDATE`) → `refunds` (`FOR UPDATE`)** across all refund reservation, finalization, and verification paths.
  - Reserve `amount_minor` in DB TX #1 by summing `refunded_minor` + active `PENDING`/`PROCESSING`/`UNKNOWN` refunds before calling `provider.initiateRefund()` outside any DB TX.
  - Retain `UNKNOWN` reservations until `verifyRefund()` resolves them; release only on definitive `FAILED`.
  - Finalize `SUCCEEDED` refunds atomically in one PostgreSQL transaction (`refunds` `SUCCEEDED` + `payments.refunded_minor` & status + `REFUND` ledger posting `DEBIT Merchant Payable / CREDIT Payment Clearing` + `payment.refunded` `OutboxEvent`).
- **Alternatives Rejected**:
  - *Posting ledger entries on refund initiation (`PENDING`)*: Creates ghost ledger reversals if the provider declines the refund.
  - *Allowing in-place retries of `FAILED` refunds*: Violates terminal immutability and risks confusing provider idempotency keys.

---

## ADR-016: Lease-Based Outbox Claiming & At-Least-Once Kafka Publishing
- **Date**: 2026-12-23
- **Status**: Accepted (Phase 8)
- **Context**: Multiple outbox publisher worker instances must publish `outbox_events` to Kafka concurrently without holding PostgreSQL transactions open during broker network I/O, while recovering safely from mid-flight worker crashes.
- **Decision**:
  - Claim events in a short PostgreSQL TX using `FOR UPDATE SKIP LOCKED` and transition them to `PROCESSING` with `claimed_by` and `lease_expires_at`.
  - Publish outside any DB transaction using `kafkajs` with `idempotent: true` and `acks = -1`, using `aggregateId` as the partition key.
  - Mark `PUBLISHED` only *after* broker ack. Reclaim expired `PROCESSING` leases automatically.
  - Explicitly design for **at-least-once** delivery (a crash between Kafka ack and DB `PUBLISHED` update causes a duplicate publish on recovery; Phase 9 consumers deduplicate via `inbox_events`).
- **Alternatives Rejected**:
  - *Holding `FOR UPDATE` across Kafka `producer.send()`*: Exhausts PostgreSQL connection pools and blocks concurrent workers during broker latency.
  - *Claiming exactly-once end-to-end delivery without consumer deduplication*: Unsound across independent PostgreSQL and Kafka failure domains.

---

## ADR-017: Outbox `lease_token`, Per-Aggregate FIFO Ordering & Bounded Shutdown
- **Date**: 2026-12-23
- **Status**: Accepted (Phase 8 Hardening)
- **Context**: `claimed_by` alone cannot prevent a restarted or slow worker from overwriting a newer worker's `PUBLISHED`, `FAILED`, or `DLQ` state after lease expiry; Kafka partition keys only guarantee partition order once published, not multi-worker claim order; and `SIGINT`/`SIGTERM` must drain in-flight work within a bounded timeout.
- **Decision**:
  - Add `lease_token` (UUID generated per claim) and `failed_at` (`TIMESTAMPTZ`) on `outbox_events`. Every `PUBLISHED`, `FAILED`, and `DLQ` update requires `(id, status = 'PROCESSING', claimed_by, lease_token)`.
  - Enforce strict per-aggregate FIFO claiming via a `NOT EXISTS` head-of-line check in `claimBatch()` backed by partial index `idx_outbox_aggregate_order` (`(aggregate_id, created_at, id) WHERE status <> 'PUBLISHED'`).
  - Extract `OutboxWorkerRunner` to stop new claims on `SIGINT`/`SIGTERM`, await the active sweep up to `shutdownTimeoutMs`, and disconnect Kafka and Prisma cleanly.
- **Alternatives Rejected**:
  - *Global single-worker serialization*: Sacrifices horizontal throughput for unrelated aggregates.
  - *Unbounded shutdown wait*: Risks hanging container termination if a Kafka broker call stalls indefinitely.

---

## ADR-018: Database-Backed Transactional Inbox & Manual Kafka Offset Commits
- **Date**: 2026-12-23
- **Status**: Accepted (Phase 9)
- **Context**: Phase 8 guarantees at-least-once Kafka delivery, meaning consumers will receive duplicate deliveries on restarts, rebalances, or crashes between DB commit and offset commit. Consumers also must separate transient failures from permanently invalid poison messages without duplicating Phase 6/7 financial ledger writes.
- **Decision**:
  - Extend `inbox_events` (`UNIQUE (consumer_group, event_id)`) with `POISON` status, `aggregate_type`, `aggregate_id`, `merchant_id`, `schema_version`, `correlation_id`, `payload`, `attempt_count`, and timestamps.
  - Use `INSERT ... ON CONFLICT DO NOTHING` + `SELECT ... FOR UPDATE` inside a single PostgreSQL transaction alongside downstream `AuditLog` writes.
  - Disable KafkaJS `autoCommit` (`autoCommit: false`, `eachBatchAutoResolve: false`) and commit offsets strictly after DB commit (`PROCESSED`, `DUPLICATE`, or durably stored `POISON`), never on `FAILED`.
  - Keep `PaymentSucceededHandler` and `PaymentRefundedHandler` non-financial (audit/validation only) so Phase 6/7 ledger postings are never duplicated.
- **Alternatives Rejected**:
  - *In-memory Set or Redis-only deduplication*: Fails across restarts and breaks atomicity with PostgreSQL state.
  - *KafkaJS `autoCommit: true`*: Can advance offsets before PostgreSQL commits or during crashes, causing silent event loss.

---

## ADR-019: Atomic Inbox Webhook Scheduling, AES-256-GCM Secrets & Pinned-IP SSRF Guard
- **Date**: 2026-12-23
- **Status**: Accepted (Phase 10)
- **Context**: Merchant webhook endpoints are untrusted network destinations that must never block payment capture, leak signing secrets, or allow SSRF/DNS rebinding into internal or cloud-metadata networks.
- **Decision**:
  - Schedule `webhook_deliveries` inside the `InboxService` PostgreSQL transaction (`ON CONFLICT (endpoint_id, outbox_event_id) DO NOTHING`) with zero HTTP calls inside DB transactions.
  - Encrypt endpoint signing secrets with AES-256-GCM (`WEBHOOK_SECRET_ENCRYPTION_KEY`) and return plaintext secrets only once on creation/rotation.
  - Use `FOR UPDATE SKIP LOCKED` with `lease_token` for concurrent webhook delivery workers.
  - Mitigate DNS rebinding by validating `dns.lookup({ all: true })` pre-flight and pinning the validated IP in a per-request `http.Agent`/`https.Agent` `lookup` callback with redirects disabled.
- **Alternatives Rejected**:
  - *Calling merchant URLs synchronously from Kafka inbox handlers*: Couples consumer throughput and offset commits to slow/down merchant endpoints.
  - *URL-string-only SSRF validation*: Vulnerable to DNS rebinding and IPv4-mapped IPv6 bypasses.

---

## ADR-020: Delivery-Level Encrypted Signing-Secret Snapshots
- **Date**: 2026-12-23
- **Status**: Accepted (Phase 10 Final Hardening)
- **Context**: Storing only `secretEncrypted` and one `previousSecretEncrypted` on `webhook_endpoints` breaks deterministic signing if a merchant rotates twice (`v1 -> v2 -> v3`) while a `v1` delivery is still in-flight or retrying.
- **Decision**:
  - Snapshot `secret_version` and AES-256-GCM `signing_secret_encrypted` onto `webhook_deliveries` atomically during `scheduleWebhookDeliveriesInTx()`.
  - Use `row.signing_secret_encrypted` for every automatic retry of that delivery, and clear `signing_secret_encrypted = NULL` once `SUCCEEDED` for minimal secret retention.
  - Refresh `secret_version` and `signing_secret_encrypted` from the endpoint's current active secret on explicit manual redelivery (`POST /api/webhooks/deliveries/:id/redeliver`).
- **Alternatives Rejected**:
  - *Maintaining an unbounded `webhook_endpoint_secrets` history table*: Increases secret sprawl and requires separate retention sweeping.
