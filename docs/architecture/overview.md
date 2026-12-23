# Tallipay Architecture Overview

## 1. System Style

Tallipay uses a **modular monolith** (`@tallipay/api`) paired with **independent background workers** (`@tallipay/workers`) and a separate **Python ML fraud service** (`apps/fraud-ml`). All JavaScript/TypeScript packages are organized in a **Turborepo + npm workspaces** monorepo under the `@tallipay/` namespace.

## 2. Package Dependency Graph (Acyclic)

```mermaid
flowchart BT
    TS["@tallipay/typescript-config"]
    ES["@tallipay/eslint-config"]
    SH["@tallipay/shared"]
    VA["@tallipay/validation"]
    CF["@tallipay/config"]
    LG["@tallipay/logger"]
    OB["@tallipay/observability"]
    DB["@tallipay/database"]

    API["@tallipay/api"]
    WRK["@tallipay/workers"]
    WEB["@tallipay/web"]

    VA --> SH
    LG --> CF
    OB --> LG
    DB --> SH

    API --> DB
    API --> VA
    API --> CF
    API --> LG
    API --> OB
    API --> SH

    WRK --> DB
    WRK --> CF
    WRK --> LG
    WRK --> OB
    WRK --> SH

    WEB --> VA
    WEB --> SH
```

**Rule**: No circular dependencies between `@tallipay/*` packages. `shared` has zero internal runtime dependencies.

## 3. Core Invariants

1. **Single-transaction capture**: Payment transition to `SUCCEEDED`, balanced double-entry `LedgerTransaction` + `LedgerEntry` rows, and the `OutboxEvent` row commit in **one PostgreSQL transaction**. Kafka consumers never perform initial ledger posting.
2. **Database-enforced ledger integrity**: Custom SQL migrations enforce integer minor units (`BIGINT`), `amount_minor > 0`, a deferred constraint trigger asserting `SUM(debits) = SUM(credits)` at commit, and immutability triggers blocking `UPDATE`/`DELETE` on posted ledger rows.
3. **Explicit `UNKNOWN` payment state**: Provider timeouts and ambiguous responses transition payments to `UNKNOWN` (never `FAILED`). Automatic failover to a second charge is forbidden. Resolution happens via background `provider.fetchPayment()` polling, verified incoming provider webhooks, or reconciliation escalation.
4. **Idempotency built with the payment engine**: PostgreSQL unique constraint `(merchant_id, operation, idempotency_key)` + SHA-256 request fingerprint.
5. **Fail-open fraud detection**: If `apps/fraud-ml` is unavailable or times out, payments continue, the failure is logged and recorded (`SKIPPED`), and ML models are never presented as validated unless trained on representative data.

## 4. Planned Logical Modules (`apps/api`)

1. `auth` — JWT, password hashing, RBAC (`CUSTOMER`, `MERCHANT`, `ADMIN`)
2. `users` — User accounts and profiles
3. `merchants` — Merchant onboarding and tenant isolation
4. `api-keys` — Hashed scoped API keys, rotation, revocation
5. `payments` — Payment lifecycle state machine (including `UNKNOWN`)
6. `providers` — `PaymentProvider` interface, `MockPaymentProvider`, `RazorpayPaymentProvider`
7. `routing` — Deterministic provider routing; blocks failover on `UNKNOWN`
8. `ledger` — Double-entry accounts, transactions, entries, balances, reversals
9. `idempotency` — Key persistence, request fingerprinting, concurrency safety
10. `webhooks` — Incoming provider verification + outgoing HMAC-signed delivery with SSRF guard
11. `events` — Transactional Outbox, Inbox deduplication, Kafka producers/consumers, DLQ
12. `reconciliation` — Internal vs. provider vs. ledger checks and discrepancy review
13. `refunds` — Full/partial refund workflow and ledger reversals
14. `fraud` — Stage 1 rule-based scoring + Stage 2 fail-open client to `apps/fraud-ml`
15. `notifications` — Async notifications decoupled from payment success
16. `reporting` — Paginated read models and statements
17. `audit` — Append-only audit log
18. `monitoring` — Structured logging, OpenTelemetry tracing, Prometheus metrics

## 5. High-Level Payment Flow

```mermaid
flowchart LR
    M["Merchant / Checkout"] -->|"REST + Idempotency-Key"| API["@tallipay/api"]
    API -->|"Atomic TX: payment + ledger + outbox"| PG[("PostgreSQL")]
    API -->|"Rate limit / cache"| RD[("Redis")]
    API -->|"Fail-open scoring"| ML["apps/fraud-ml (FastAPI)"]
    API -->|"Adapter"| PR["Mock / Razorpay Provider"]
    PR -->|"Signed Webhook"| API

    OW["Outbox Publisher"] --> PG
    OW --> KF["Apache Kafka"]
    KF --> KW["@tallipay/workers"]
    KW -->|"Inbox dedup"| PG
    KW -->|"HMAC webhooks"| MW["Merchant Endpoint"]
    UR["UNKNOWN Resolver"] -->|"fetchPayment() w/ backoff"| PR
```
