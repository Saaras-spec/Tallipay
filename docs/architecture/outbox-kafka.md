# Tallipay Transactional Outbox & Kafka Architecture (Phase 8)

## 1. Transactional Outbox Pattern

In Phases 6 and 7, domain state changes (`Payment` `SUCCEEDED`, `Refund` `SUCCEEDED`) and their `OutboxEvent` rows are committed inside **one PostgreSQL transaction**. The `apps/workers` Outbox Publisher polls `outbox_events` and publishes them to Apache Kafka asynchronously.

## 2. Publishing Flow (At-Least-Once Guarantee)

1. **Claim (short DB TX #1)**: `SELECT ... FROM outbox_events o WHERE ... AND NOT EXISTS (...) FOR UPDATE OF o SKIP LOCKED` claims up to `batchSize` eligible head-of-line rows (`PENDING`, due `FAILED`, or expired `PROCESSING` leases) and sets `status = 'PROCESSING'`, `claimed_by`, `lease_token = gen_random_uuid()`, `claimed_at`, and `lease_expires_at = now() + leaseMs`.
2. **Commit claim** so no PostgreSQL transaction or row lock is held during Kafka network I/O.
3. **Publish to Kafka**: `KafkaJsProducer.publish()` sends the structured `OutboxMessageEnvelope` with `idempotent: true` and `acks = -1` (all ISRs), using `aggregateId` as the Kafka partition key.
4. **Wait for broker acknowledgement**.
5. **Finalize under Lease Ownership Guard (short DB TX #2)**: Every `PUBLISHED`, `FAILED`, and `DLQ` transition executes `updateMany` guarded by `WHERE id = $1 AND status = 'PROCESSING' AND claimed_by = $2 AND lease_token = $3`. If `count === 0` (meaning the lease expired and another worker reclaimed/resolved the event), the stale worker logs `outbox.claim.stale_worker_ignored`, increments `tallipay_outbox_stale_worker_ignored_total`, and does not overwrite the newer state.

> **Critical Delivery Guarantee**: An event is **never** marked `PUBLISHED` before Kafka acknowledges it. If the worker crashes between step 4 (Kafka ack) and step 5 (DB update), the lease expires and a restarted worker re-publishes the event. Downstream Kafka consumers (Phase 9+) **must** be idempotent using `inbox_events` (`UNIQUE (consumer_group, event_id)`).

## 3. Stale Worker Protection (`lease_token`)

`claimed_by` alone is insufficient if the same worker ID restarts or reclaims an event after a lease expiry. Each claim generates a fresh UUID `lease_token` (`outbox_events.lease_token`). All state-finalization updates (`PUBLISHED`, `FAILED`, `DLQ`) require an exact match on `(id, status = 'PROCESSING', claimed_by, lease_token)`.

## 4. Per-Aggregate FIFO Ordering

Using `aggregateId` as the Kafka partition key guarantees partition affinity once messages reach Kafka, **not** publication order across multiple concurrent workers. To prevent Worker 2 from publishing event `E2` for `aggregateId = X` while an earlier event `E1` for `X` is still `PENDING`, `FAILED`, `PROCESSING`, or `DLQ`, `claimBatch()` enforces a head-of-line `NOT EXISTS` predicate backed by partial index `idx_outbox_aggregate_order` (`(aggregate_id, created_at, id) WHERE status <> 'PUBLISHED'`):

- Only the oldest unpublished event per `aggregate_id` is eligible for claiming.
- Unrelated aggregates remain completely parallel across workers.
- **Limitation**: If an earlier event `E1` for `aggregateId = X` enters `DLQ`, subsequent events for `X` remain blocked behind `E1` until `E1` is resolved/published, preserving strict per-aggregate causality.

## 5. Retry Policy & DLQ Integrity

- **Transient failures** (broker unavailable, network timeout): increments `attempt_count`, records `last_error` and `failed_at`, schedules `next_retry_at` using exponential backoff with jitter (`baseRetryMs * 2^(attempt-1)` capped at `maxRetryMs`), and sets `status = 'FAILED'`.
- **Terminal / Malformed events** (`attempt_count >= maxRetries` or `MalformedOutboxEventError`): moves to `status = 'DLQ'` while preserving the original `id`, `payload`, `event_type`, `aggregate_id`, `attempt_count`, `last_error`, and `failed_at`. Stale workers cannot overwrite `DLQ` rows because `lease_token` and `status = 'PROCESSING'` no longer match.

## 6. Graceful Shutdown

`OutboxWorkerRunner` handles `SIGINT` and `SIGTERM`:
1. Sets `stopping = true` so no new poll cycle or `claimBatch()` begins.
2. Awaits any in-flight `activeSweep` up to a bounded `shutdownTimeoutMs` (`Promise.race`).
3. Disconnects Kafka (`KafkaJsProducer.disconnect()`) and PostgreSQL (`disconnectPrisma()`).
4. Any unfinished claim whose sweep exceeds `shutdownTimeoutMs` safely recovers automatically via `lease_expires_at` on another worker.

## 7. Kafka Topic Mapping

| Outbox `event_type` | Kafka Topic | Partition Key | Message Key |
| --- | --- | --- | --- |
| `payment.succeeded` | `payment.succeeded` | `aggregateId` (`paymentId`) | `aggregateId` |
| `payment.refunded` | `payment.refunded` | `aggregateId` (`refundId`) | `aggregateId` |
