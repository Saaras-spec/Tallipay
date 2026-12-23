# Tallipay Transactional Outbox & Kafka Architecture (Phase 8)

## 1. Transactional Outbox Pattern

In Phases 6 and 7, domain state changes (`Payment` `SUCCEEDED`, `Refund` `SUCCEEDED`) and their `OutboxEvent` rows are committed inside **one PostgreSQL transaction**. The `apps/workers` Outbox Publisher polls `outbox_events` and publishes them to Apache Kafka asynchronously.

## 2. Publishing Flow (At-Least-Once Guarantee)

1. **Claim (short DB TX #1)**: `SELECT ... FROM outbox_events WHERE ... FOR UPDATE SKIP LOCKED` claims up to `batchSize` eligible rows (`PENDING`, due `FAILED`, or expired `PROCESSING` leases) and sets `status = 'PROCESSING'`, `claimed_by`, `claimed_at`, and `lease_expires_at = now() + leaseMs`.
2. **Commit claim** so no PostgreSQL transaction or row lock is held during Kafka network I/O.
3. **Publish to Kafka**: `KafkaJsProducer.publish()` sends the structured `OutboxMessageEnvelope` with `idempotent: true` and `acks = -1` (all ISRs), using `aggregateId` as the Kafka partition key to preserve per-aggregate ordering.
4. **Wait for broker acknowledgement**.
5. **Mark published (short DB TX #2)**: `UPDATE outbox_events SET status = 'PUBLISHED', published_at = now(), claimed_by = NULL, lease_expires_at = NULL WHERE id = $1 AND status = 'PROCESSING' AND claimed_by = $2`.

> **Critical Delivery Guarantee**: An event is **never** marked `PUBLISHED` before Kafka acknowledges it. If the worker crashes between step 4 (Kafka ack) and step 5 (DB update), the lease expires and a restarted worker re-publishes the event. Downstream Kafka consumers (Phase 9+) **must** be idempotent using `inbox_events` (`UNIQUE (consumer_group, event_id)`).

## 3. Kafka Topic Mapping

| Outbox `event_type` | Kafka Topic | Partition Key | Message Key |
| --- | --- | --- | --- |
| `payment.succeeded` | `payment.succeeded` | `aggregateId` (`paymentId`) | `aggregateId` |
| `payment.refunded` | `payment.refunded` | `aggregateId` (`refundId`) | `aggregateId` |

## 4. Retry Policy & DLQ

- **Transient failures** (broker unavailable, network timeout): increments `attempt_count`, schedules `next_retry_at` using exponential backoff with jitter (`baseRetryMs * 2^(attempt-1)` capped at `maxRetryMs`), and sets `status = 'FAILED'`.
- **Terminal / Malformed events** (`attempt_count >= maxRetries` or `MalformedOutboxEventError`): moves to `status = 'DLQ'` while preserving the original row and `last_error`.
