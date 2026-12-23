# Tallipay Project Progress

> Track phase status, deliverables, and verification here.

| Phase | Title | Status | Notes |
| --- | --- | --- | --- |
| 1 | Workspace inspection, architecture, naming & docs | **Done** | Finalized as `Tallipay`, Turborepo + npm workspaces, `@tallipay/*` |
| 2 | Repository & monorepo foundation setup | **Done (In Review)** | Root configs, 11 JS/TS workspaces, `apps/fraud-ml`, Postgres Docker Compose; `build` & `typecheck` pass |
| 3 | Database design, Prisma schema & custom SQL migrations | **Done** | 22 tables, 3 migrations (incl. Phase 3 hardening), Postgres 16 on 5433, seed idempotent, **22/22** integrity tests pass |
| 4 | Authentication, RBAC, merchant & API key management | **Done** | Argon2id, JWT + refresh rotation w/ reuse detection, RBAC guards, tenant isolation, API keys, Swagger, **7/7** tests pass |
| 5 | Core payment engine, lifecycle & MockPaymentProvider | **Done** | State machine (incl. `UNKNOWN` & `AUTHORIZED` docs), crash-recoverable idempotency, `MockPaymentProvider`, expiration worker, **8/8** payment tests pass |
| 6 | Double-entry ledger & atomic payment capture | **Done** | `LedgerModule` (accounts, posting, balances, reversals, APIs), atomic capture+ledger+outbox TX, inactive `INSERT`/`UPDATE` + `FOR SHARE` locking, **7/7** ledger tests pass |
| 7 | Refund management & lifecycle | **Done** | 5-step reservation, `MockPaymentProvider` refunds, atomic `REFUND` ledger + outbox, `UNKNOWN` retention & `/verify`, **5/5** refund suites pass |
| 8 | Transactional Outbox publisher & Kafka infrastructure | **Done (In Review)** | Apache Kafka 3.9 KRaft Docker, `OutboxPublisherService` (`FOR UPDATE SKIP LOCKED` + lease recovery), `KafkaJsProducer`, **5/5** live worker/Kafka tests pass |
| 9 | Kafka & background workers | Pending | `apps/workers` entry points |
| 10 | Retries, DLQ & failure recovery | Pending | Exponential backoff w/ jitter + `UNKNOWN` resolver |
| 11 | Razorpay Test Mode integration | Pending | Signature & webhook verification |
| 12 | Signed outgoing webhooks & SSRF protection | Pending | HMAC + timestamp + secret rotation |
| 13 | Reconciliation & refund management | Pending | Mismatch detection + partial/full refunds |
| 14 | Rule-based fraud detection | Pending | Explainable risk score |
| 15 | Python FastAPI ML fraud service (`apps/fraud-ml`) | Pending | Fail-open integration + documented limitations |
| 16 | Observability & monitoring | Pending | Pino, OpenTelemetry, Prometheus, Grafana |
| 17 | Rate limiting & security hardening | Pending | Redis-backed limits + audit hardening |
| 18 | Automated failure testing expansion | Pending | Full failure-scenario suite |
| 19 | Full Docker Compose & GitHub Actions CI | Pending | Build, lint, typecheck, test pipelines |
| 20 | Load testing (k6), docs & final integration | Pending | Measured benchmarks + README evidence |

## Phase 1 Summary (2026-12-22)
- Finalized project identity as **Tallipay** (`@tallipay/*` namespace). Zero occurrences of old name remain.
- Updated architecture to **Turborepo + npm workspaces** with `apps/`, `packages/`, `infrastructure/`, `docs/`, `scripts/`.
- Recorded ADRs (`ADR-001` through `ADR-009`) in [decisions.md](file:///d:/PROJECTS/Tallipay/docs/decisions.md).
- Created [architecture/overview.md](file:///d:/PROJECTS/Tallipay/docs/architecture/overview.md) and updated [README.md](file:///d:/PROJECTS/Tallipay/README.md).

## Phase 2 Summary (2026-12-22)
- Configured root `package.json`, `turbo.json`, `.gitignore`, `.env.example`, and `docker-compose.yml` (PostgreSQL 16-alpine with healthcheck).
- Scaffolded 8 shared packages under `@tallipay/*`: `typescript-config`, `eslint-config`, `shared`, `validation`, `config`, `logger`, `observability`, `database`.
- Scaffolded 3 JS/TS apps (`@tallipay/api`, `@tallipay/workers`, `@tallipay/web`) and independent Python manifest (`apps/fraud-ml/pyproject.toml`).
- Created `infrastructure/{docker,kafka,prometheus,grafana}/`, `docs/api/`, and `scripts/`.
- Ran `npm install` (generated `package-lock.json`, 27 packages audited).
- Verified `npm run build` (9/9 tasks passed in 2.512s) and `npm run typecheck` (15/15 tasks passed in 1.426s, 6 cached).
## Phase 3 Summary (2026-12-22)
- Implemented complete Prisma schema (`packages/database/prisma/schema.prisma`) with 22 tables, 17 enums, `BIGINT` minor units, `TIMESTAMPTZ`, and composite unique keys.
- Generated base init migration (`20261222000000_init`) and authored custom PostgreSQL invariants migration (`20261222000001_tallipay_invariants`) with CHECKs, composite FKs, partial unique indexes, immutability triggers, dual-table deferred ledger validation triggers, and both final safeguards (`SUCCEEDED` requires `successful_attempt_id`; `REVERSAL` cannot be reversed).
- Started PostgreSQL 16-alpine via Docker Compose on host port `5433` (avoided conflict with existing local port `5432`).
- Deployed both migrations cleanly (`Database schema is up to date!`).
- Ran deterministic seed script twice to confirm idempotency.
- Verified **22/22** automated PostgreSQL integrity tests passing against live PostgreSQL 16 (`633.14ms`).
- Full workspace `npm run typecheck` passed (`15/15` tasks, `3.195s`).

### Phase 3 Hardening Corrections (2026-12-23)
- Added incremental migration `20261223000000_phase3_hardening`:
  1. **Concurrent ledger modification race**: updated `fn_enforce_ledger_entry_immutability()` to lock parent `ledger_transactions` with `SELECT ... FOR UPDATE` before checking status, prohibited changing `ledger_entry.transaction_id` (eliminates dual-row deadlock risk), and added `FOR SHARE` lock on `ledger_accounts` during entry `INSERT`/`UPDATE`. Also added `FOR SHARE` in `fn_validate_ledger_reversal()`.
  2. **Ledger account historical integrity**: added `trg_protect_ledger_account_history` blocking changes to `currency`, `merchant_id`, or `is_system` once any `ledger_entries` row exists.
  3. **Outbox merchant ownership**: added nullable `outbox_events.merchant_id`, `UNIQUE (id, merchant_id)`, and replaced `webhook_deliveries`'s FK with composite FK `(outbox_event_id, merchant_id) -> outbox_events(id, merchant_id)` (rejects both cross-merchant and system-wide `NULL` events).
  4. **Terminal refund immutability**: added `trg_protect_terminal_refund` blocking `UPDATE`/`DELETE` of `SUCCEEDED` refunds and in-place retry of `FAILED` refunds.
- Added 7 new integrity/concurrency tests covering every correction and clearly separating DB-level guarantees from application-level transaction protocol tests.

## Phase 4 Summary (2026-12-23)
- Added incremental Prisma migration `20261223010000_phase4_auth_security` (`refresh_tokens` table, `users.token_version`, `merchants.contact_email` + `REJECTED` status + `PENDING_REVIEW` default, `api_keys` prefix & composite unique indexes).
- Implemented NestJS modular monolith security foundation in `apps/api`:
  - `AuthModule`: Argon2id password hashing, HS256 access JWT (`iss`/`aud`/`exp`/`tv`), CSPRNG refresh tokens with `FOR UPDATE` family rotation, reuse detection, `logout`, `logout-all`.
  - `UsersModule`: safe user projection (`toSafeUser`, never exposing `passwordHash`).
  - `MerchantsModule`: onboarding (`PENDING_REVIEW`), admin status transitions, merchant-user memberships, strict `resolveMerchantContext()` tenant isolation.
  - `ApiKeysModule`: `tp_live_<prefix>_<secret>` generation (plaintext returned once), SHA-256 + `timingSafeEqual` verification, scope enforcement, rotation, revocation, expiration.
  - `AuditModule`: recursive credential scrubbing (`scrubSensitiveMetadata`) into append-only `audit_logs`.
  - Global `ThrottlerGuard` (with stricter limits on `/auth/register`, `/auth/login`, `/auth/refresh`), `AuthGuard`, `RolesGuard`, `ScopesGuard`, `CorrelationIdInterceptor`, `HttpExceptionFilter`, and Swagger/OpenAPI at `/api/docs`.
- Verified **7/7** Phase 4 unit & live PostgreSQL integration tests, **22/22** Phase 3 DB integrity tests, **9/9** `npm run build`, and **15/15** `npm run typecheck`.

## Phase 5 Summary (2026-12-23)
- Added incremental Prisma migration `20261223020000_phase5_payments` (`customer_email`, `customer_ref`, `idempotency_key` on `payments`; `request_metadata`, `response_metadata`, `started_at`, `completed_at` on `payment_attempts`; `resource_id` + expiry `CHECK` on `idempotency_keys`; partial `idx_payments_expirable`).
- Implemented centralized `PaymentStateMachine`, `PaymentIdempotencyService` (SHA-256 canonical fingerprint, `409` on mismatch, concurrent `IN_PROGRESS` deduplication), `PaymentProvider` interface + `ProviderRegistryService`, deterministic `MockPaymentProvider` (`SUCCESS`, `FAILURE`, `PENDING`, `TIMEOUT`, `UNKNOWN`, `PROVIDER_ERROR`), `PaymentsService` (short DB TXs around external provider calls, `UNKNOWN` handling & `verify()`), `PaymentsController`, and `PaymentExpirationService` + `apps/workers/src/payment-expiration.worker.ts` (`FOR UPDATE SKIP LOCKED`).
- Verified **15/15** `@tallipay/api` tests (7 Phase 4 + 8 Phase 5 incl. crash recovery & all 7 `/verify` outcomes), **22/22** `@tallipay/database` integrity tests, **9/9** `npm run build`, and **15/15** `npm run typecheck`.
- Added [payment-state-machine.md](file:///d:/PROJECTS/Tallipay/docs/architecture/payment-state-machine.md) documenting `AUTHORIZED` vs. `SUCCEEDED` and why `AUTHORIZED` never triggers ledger posting.
- Recorded `ADR-012` in [decisions.md](file:///d:/PROJECTS/Tallipay/docs/decisions.md) for stale `IN_PROGRESS` crash recovery and `PROCESSING` lock during provider calls.

## Phase 6 Summary (2026-12-23)
- Added incremental Prisma migration `20261223030000_phase6_ledger` (`EQUITY` account type, `ledger_accounts.is_active` + `trg_reject_inactive_ledger_account_entry` DB trigger, `ledger_entries.description`, `uq_outbox_payment_succeeded`).
- Implemented `LedgerModule` (`LedgerAccountService`, `LedgerPostingService`, `LedgerBalanceService`, `LedgerReversalService`, `LedgerService`, `LedgerController`) with PostgreSQL `BIGINT` aggregations, debit/credit-normal balance rules, multi-entry fee-split support, controlled reversals, and merchant tenant isolation.
- Integrated atomic single-transaction capture in `PaymentsService.commitPaymentCaptureInTx()` (`Payment SUCCEEDED` + `LedgerTransaction POSTED` + `OutboxEvent payment.succeeded`).
- Added [ledger-accounting.md](file:///d:/PROJECTS/Tallipay/docs/architecture/ledger-accounting.md) and `ADR-013`.
- Verified **22/22** `@tallipay/api` tests (7 Phase 4 + 8 Phase 5 + 7 Phase 6 incl. 5-point failure-injection rollback & clearing guard), **24/24** `@tallipay/database` integrity tests (incl. inactive `UPDATE` & concurrent deactivation `FOR SHARE`), **9/9** `npm run build`, and **15/15** `npm run typecheck`.

## Phase 7 Summary (2026-12-23)
- Added incremental Prisma migration `20261223050000_phase7_refunds` (`refunds.metadata`, `uq_outbox_payment_refunded`).
- Extended `PaymentProvider` and `MockPaymentProvider` with `initiateRefund()`, `getRefundStatus()`, `verifyRefund()` supporting `SUCCESS`, `FAILURE`, `PENDING`, `TIMEOUT`, `PROVIDER_ERROR`, `UNKNOWN`.
- Updated `PaymentStateMachine` (`SUCCEEDED` / `PARTIALLY_REFUNDED` transitions) and added `RefundStateMachine`.
- Implemented `RefundsModule` (`RefundsService`, `RefundsController`) with 5-step `FOR UPDATE` reservation, `CREATE_REFUND` idempotency + crash recovery, atomic `REFUND` ledger posting (`DEBIT Merchant Payable / CREDIT Payment Clearing`) + `payment.refunded` outbox event, and `POST /api/refunds/:refundId/verify`.
- Added [refund-lifecycle.md](file:///d:/PROJECTS/Tallipay/docs/architecture/refund-lifecycle.md) and `ADR-015`.
- Verified **27/27** `@tallipay/api` tests (7 Phase 4 + 8 Phase 5 + 7 Phase 6 + 5 Phase 7 suites incl. 5-point atomic rollback & crash recovery), **24/24** `@tallipay/database` integrity tests, **9/9** `npm run build`, and **15/15** `npm run typecheck`.

## Phase 8 Summary (2026-12-23)
- Added Apache Kafka 3.9.0 (KRaft single-broker) to `docker-compose.yml` with persistent volume and healthcheck, plus `infrastructure/kafka/create-topics.ps1`.
- Added incremental Prisma migrations `20261223060000_phase8_outbox_leases` (`PROCESSING` enum, `claimed_by`, `claimed_at`, `lease_expires_at`) and `20261223060001_phase8_outbox_lease_index` (`idx_outbox_lease_recovery`).
- Updated `@tallipay/config` (`loadKafkaConfig`, `loadOutboxWorkerConfig`), `@tallipay/logger` (`createStructuredLogger` with credential redaction), and `@tallipay/observability` (`MetricsRegistry`).
- Implemented `KafkaJsProducer` (`idempotent: true`, `acks: -1`), explicit topic mapping (`payment.succeeded`, `payment.refunded`), `buildOutboxEnvelope()`, `OutboxPublisherService` (short claim TX with `FOR UPDATE SKIP LOCKED`, lease recovery, jittered exponential backoff, DLQ), and runnable `apps/workers/src/outbox-publisher.worker.ts`.
- Verified **5/5** `@tallipay/workers` live PostgreSQL + Kafka integration tests (including 2-worker contention, expired lease recovery, broker failure -> DLQ, malformed event -> DLQ, DB down, and crash-after-Kafka-ack at-least-once recovery), **24/24** DB integrity tests, **27/27** API tests, **9/9** `npm run build`, and **15/15** `npm run typecheck`.
- **Phase 8 Hardening (2026-12-23)**:
  - Added incremental migration `20261223070000_phase8_hardening` (`lease_token UUID`, `failed_at TIMESTAMPTZ`, partial `idx_outbox_aggregate_order`).
  - Guarded all `PUBLISHED`/`FAILED`/`DLQ` finalizations by `(id, status='PROCESSING', claimed_by, lease_token)` with `tallipay_outbox_stale_worker_ignored_total` metric.
  - Enforced per-aggregate FIFO head-of-line claiming in `claimBatch()` while keeping unrelated aggregates parallel.
  - Extracted `OutboxWorkerRunner` with bounded `shutdownTimeoutMs` on `SIGINT`/`SIGTERM` and clean Kafka/Prisma disconnect.
  - Updated [outbox-kafka.md](file:///d:/PROJECTS/Tallipay/docs/architecture/outbox-kafka.md) and added `ADR-017` in [decisions.md](file:///d:/PROJECTS/Tallipay/docs/decisions.md).
  - Verified **8/8** `@tallipay/workers` tests, **24/24** DB integrity tests, **27/27** API tests, **9/9** `npm run build`, and **15/15** `npm run typecheck`.

## Phase 9 Summary (2026-12-23)
- Added incremental Prisma migration `20261223080000_phase9_inbox_events` (`POISON` status, `aggregate_type`, `aggregate_id`, `merchant_id`, `schema_version`, `correlation_id`, `payload`, `attempt_count`, `created_at`, `updated_at`, indexes, and `chk_inbox_attempt_count_non_negative` preserving `UNIQUE (consumer_group, event_id)`).
- Added `KafkaConsumerConfig` / `loadKafkaConsumerConfig` in `@tallipay/config`.
- Implemented `KafkaJsConsumer` (`autoCommit: false`, `eachBatchAutoResolve: false`, manual partition offset commit after DB commit, rebalance/heartbeat/crash listeners, lag gauge, bounded shutdown) and runnable `apps/workers/src/inbox-consumer.worker.ts` (`start:inbox`).
- Implemented `parseAndValidateInboxEnvelope`, `InboxService` (`ON CONFLICT DO NOTHING` + `FOR UPDATE` concurrency deduplication, bounded jittered retries, durable `POISON` classification), and typed `PaymentSucceededHandler` / `PaymentRefundedHandler` (non-financial `AuditLog` persistence).
- Added [inbox-kafka.md](file:///d:/PROJECTS/Tallipay/docs/architecture/inbox-kafka.md), `ADR-018` in [decisions.md](file:///d:/PROJECTS/Tallipay/docs/decisions.md), and `start:inbox` instructions in [README.md](file:///d:/PROJECTS/Tallipay/README.md).
- Verified **6/6** Phase 9 inbox consumer tests + **8/8** Phase 8 outbox tests (**14/14** `@tallipay/workers`), **24/24** DB integrity tests, **27/27** API tests, **9/9** `npm run build`, and **15/15** `npm run typecheck`.

## Phase 10 Summary (2026-12-23)
- Added incremental Prisma migrations `20261223090000_phase10_webhooks` and `20261223090001_phase10_webhook_index` (`PROCESSING`/`SUCCEEDED` delivery statuses, `previous_secret_encrypted`/`previous_secret_expires_at`, delivery lease columns, `attempt_history`, and partial `idx_webhook_deliveries_claimable`).
- Implemented `@tallipay/shared` HMAC-SHA256 signing/verification (`signWebhookPayload`, `verifyWebhookSignature`), AES-256-GCM secret encryption (`encryptWebhookSecret`, `decryptWebhookSecret`), and SSRF/DNS-rebinding validator (`resolveAndValidateWebhookTarget`), plus `WEBHOOKS_READ`/`WEBHOOKS_WRITE` scopes.
- Implemented `WebhooksModule` (`POST/GET/PATCH/DELETE /api/webhooks/endpoints`, `POST /api/webhooks/endpoints/:id/rotate-secret`, `GET /api/webhooks/deliveries`, `GET /api/webhooks/deliveries/:id`, `POST /api/webhooks/deliveries/:id/redeliver`) with tenant isolation and AuditLog tracking.
- Integrated atomic `scheduleWebhookDeliveriesInTx()` into `PaymentSucceededHandler` and `PaymentRefundedHandler`, and implemented `WebhookDeliveryService` + `apps/workers/src/webhook-delivery.worker.ts` (`start:webhooks`) with pinned-IP HTTP delivery, jittered retries, lease recovery, and bounded shutdown.
- Added [phase10-webhooks.md](file:///d:/PROJECTS/Tallipay/docs/architecture/phase10-webhooks.md) and `ADR-019` in [decisions.md](file:///d:/PROJECTS/Tallipay/docs/decisions.md).
- Verified **30/30** `@tallipay/api` tests (+3 Phase 10 webhook suites), **20/20** `@tallipay/workers` tests (+5 Phase 10 webhook delivery/SSRF/HMAC suites), **24/24** DB integrity tests, **9/9** `npm run build`, and **15/15** `npm run typecheck`.

