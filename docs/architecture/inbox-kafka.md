# Tallipay Kafka Consumers & Transactional Inbox Architecture (Phase 9)

## 1. Overview & Consumer Groups

Tallipay's Phase 9 consumer layer (`apps/workers`) consumes domain events from Apache Kafka (`payment.succeeded`, `payment.refunded`) using `KafkaJsConsumer` and processes them idempotently via `InboxService` backed by PostgreSQL (`inbox_events`).

- **Consumer groups**: Configured via `KAFKA_CONSUMER_GROUP_ID` (default `tallipay-payment-events-consumer`). Distinct logical consumer groups maintain independent offsets in Kafka and independent deduplication records in `inbox_events` via `UNIQUE (consumer_group, event_id)`.
- **Strict financial boundary**: `PaymentSucceededHandler` and `PaymentRefundedHandler` validate domain consistency and append `AuditLog` evidence inside the inbox transaction; they **never** re-post `PAYMENT_CAPTURE` or `REFUND` ledger entries or modify `payments.refunded_minor`.

## 2. Database-Backed Inbox Pattern

`inbox_events` enforces `UNIQUE (consumer_group, event_id)` at the PostgreSQL level:

1. **Envelope & payload validation**: `parseAndValidateInboxEnvelope()` validates JSON structure, required envelope fields (`eventId`, `eventType`, `aggregateType`, `aggregateId`, `occurredAt`, `schemaVersion`, `correlationId`), supported `schemaVersion` (`1`), supported `eventType`, and typed payload fields.
2. **Atomic DB transaction**:
   - `INSERT INTO inbox_events (...) ON CONFLICT (consumer_group, event_id) DO NOTHING RETURNING id`
   - If conflict occurs, `SELECT id, status, attempt_count FROM inbox_events WHERE consumer_group = $1 AND event_id = $2 FOR UPDATE` serializes concurrent deliveries.
   - If `status` is `PROCESSED` or `POISON`, the delivery is classified as `DUPLICATE` and the business handler is skipped.
   - Otherwise, the typed handler executes inside the same PostgreSQL transaction (`tx`), and `inbox_events.status` is updated to `PROCESSED` with `processed_at = now()` before `COMMIT`.

## 3. Manual Offset Commit Strategy

- `autoCommit: false` and `eachBatchAutoResolve: false` are enforced in `KafkaJsConsumer`.
- Offsets (`msgOffset + 1n`) are committed **only after** `InboxService.processRawMessage()` returns `shouldCommitOffset: true` (i.e., `PROCESSED`, `DUPLICATE`, or durably persisted `POISON`).
- If `InboxService` returns `FAILED` (e.g., PostgreSQL unavailable or transient retries exhausted), `KafkaJsConsumer` throws without committing/resolving the offset so Kafka redelivers the message.

## 4. Retry & Poison Message Handling

- **Transient failures** (`TransientInboxError`, temporary DB/lock errors): retried with bounded exponential backoff + jitter (`maxRetries`, `baseRetryMs`, `maxRetryMs`). If exhausted, recorded as `status = 'FAILED'` with `last_error` and `shouldCommitOffset: false`. On Kafka redelivery, `FAILED` rows are reclaimed up to `maxTotalAttempts`; if a persistently failing event exceeds `maxTotalAttempts`, it transitions to `status = 'POISON'` (`[MAX_RETRIES_EXCEEDED]`) and its offset is committed so the partition cannot wedge in an infinite loop.
- **Permanent / Poison messages** (`INVALID_JSON`, `INVALID_ENVELOPE`, `UNSUPPORTED_SCHEMA_VERSION`, `UNSUPPORTED_EVENT_TYPE`, `INVALID_PAYLOAD`, `PERMANENT_HANDLER_ERROR`): durably persisted with `status = 'POISON'`, `last_error`, and original `payload` (`poison:<sha256-64hex>` key if `eventId` is absent), then acknowledged (`shouldCommitOffset: true`) so poison records do not block partitions indefinitely.

## 5. Ordering & Crash Recovery

- **Ordering**: Phase 8 publishes with `aggregateId` as the Kafka partition key. `KafkaJsConsumer` processes messages sequentially per partition (`for (const message of batch.messages)`), preserving per-aggregate order within a partition without claiming global cross-partition order.
- **Crash before DB commit**: Transaction rolls back cleanly; offset is not committed; Kafka redelivers.
- **Crash after DB commit, before Kafka offset commit**: `inbox_events` already holds `PROCESSED`; on redelivery, `InboxService` detects `DUPLICATE`, skips the handler, and commits the Kafka offset safely.
- **Graceful shutdown**: On `SIGINT`/`SIGTERM`, `KafkaJsConsumer.stop()` stops accepting new messages, awaits the active batch up to `shutdownTimeoutMs`, and disconnects Kafka and Prisma cleanly.
