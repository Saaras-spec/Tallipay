import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import {
  loadKafkaConfig,
  loadKafkaConsumerConfig,
  type KafkaConsumerConfig,
  type OutboxWorkerConfig,
} from '@tallipay/config';
import {
  createPrismaClient,
  disconnectPrisma,
  prisma,
} from '@tallipay/database';
import { createStructuredLogger } from '@tallipay/logger';
import { MetricsRegistry } from '@tallipay/observability';
import {
  parseAndValidateInboxEnvelope,
  PoisonMessageError,
  TransientInboxError,
  type ValidatedInboxEnvelope,
} from '../events/inbox-envelope';
import { KafkaJsProducer } from '../kafka/kafka-producer';
import { KafkaJsConsumer } from '../kafka/kafka-consumer';
import { OutboxPublisherService } from '../outbox/outbox-publisher.service';
import { InboxService } from '../inbox/inbox.service';
import { PaymentSucceededHandler } from '../inbox/handlers/payment-succeeded.handler';
import { PaymentRefundedHandler } from '../inbox/handlers/payment-refunded.handler';
import type { InboxEventHandler } from '../inbox/handlers/event-handler.interface';
import { InboxConsumerRunner } from '../inbox-consumer.worker';
import { REQUIRED_KAFKA_TOPICS } from '../topics';

const uid = () => crypto.randomUUID();

function makeEnvelope(overrides: Partial<{
  eventId: string;
  eventType: 'payment.succeeded' | 'payment.refunded';
  aggregateType: string;
  aggregateId: string;
  merchantId: string | null;
  schemaVersion: number;
  correlationId: string;
  payload: Record<string, unknown>;
}> = {}) {
  const aggId = overrides.aggregateId ?? uid();
  const eventType = overrides.eventType ?? 'payment.succeeded';
  return {
    eventId: overrides.eventId ?? uid(),
    eventType,
    aggregateType: overrides.aggregateType ?? (eventType === 'payment.succeeded' ? 'Payment' : 'Refund'),
    aggregateId: aggId,
    merchantId: overrides.merchantId !== undefined ? overrides.merchantId : null,
    occurredAt: new Date().toISOString(),
    schemaVersion: overrides.schemaVersion ?? 1,
    correlationId: overrides.correlationId ?? `corr_${uid()}`,
    payload:
      overrides.payload ??
      (eventType === 'payment.succeeded'
        ? {
            paymentId: aggId,
            amountMinor: 15000,
            currency: 'INR',
            providerRef: `mock_${uid()}`,
          }
        : {
            refundId: aggId,
            paymentId: uid(),
            amountMinor: 5000,
            currency: 'INR',
            providerRefundRef: `mock_rf_${uid()}`,
          }),
  };
}

async function waitFor(
  predicate: () => Promise<boolean> | boolean,
  timeoutMs = 15000,
  intervalMs = 100,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for condition`);
}

describe('Tallipay Phase 9 Kafka Consumers, Inbox Pattern & Idempotency Tests', () => {
  const logger = createStructuredLogger('tallipay-inbox-test', true);
  const kafkaConfig = loadKafkaConfig({
    KAFKA_BROKERS: process.env.KAFKA_BROKERS ?? 'localhost:9092',
    KAFKA_CLIENT_ID: 'tallipay-inbox-test',
  });
  const baseConsumerCfg: KafkaConsumerConfig = {
    ...loadKafkaConsumerConfig({
      KAFKA_CONSUMER_GROUP_ID: `test-group-${uid().slice(0, 8)}`,
      INBOX_MAX_RETRIES: '3',
      INBOX_BASE_RETRY_MS: '10',
      INBOX_MAX_RETRY_MS: '30',
      INBOX_SHUTDOWN_TIMEOUT_MS: '2000',
    }),
  };
  let producer: KafkaJsProducer;
  let metrics: MetricsRegistry;

  before(async () => {
    metrics = new MetricsRegistry();
    producer = new KafkaJsProducer(kafkaConfig, logger, metrics);
    await producer.connect();
    await producer.ensureTopics(REQUIRED_KAFKA_TOPICS);
  });

  after(async () => {
    await producer.disconnect();
    await disconnectPrisma();
  });

  // -------------------------------------------------------------------------
  // 1. Envelope, Payload & Schema Version Validation
  // -------------------------------------------------------------------------
  it('[Unit] validates envelope, typed payloads, and rejects unsupported schema versions & malformed messages', () => {
    const validPay = makeEnvelope({ eventType: 'payment.succeeded' });
    const parsedPay = parseAndValidateInboxEnvelope(JSON.stringify(validPay));
    assert.equal(parsedPay.eventType, 'payment.succeeded');
    assert.equal(parsedPay.payload.amountMinor, 15000);

    const validRef = makeEnvelope({ eventType: 'payment.refunded' });
    const parsedRef = parseAndValidateInboxEnvelope(JSON.stringify(validRef));
    assert.equal(parsedRef.eventType, 'payment.refunded');

    assert.throws(
      () => parseAndValidateInboxEnvelope('not-json'),
      (e: unknown) => e instanceof PoisonMessageError && e.reason === 'INVALID_JSON',
    );
    assert.throws(
      () => parseAndValidateInboxEnvelope(JSON.stringify({ ...validPay, schemaVersion: 99 })),
      (e: unknown) =>
        e instanceof PoisonMessageError && e.reason === 'UNSUPPORTED_SCHEMA_VERSION',
    );
    assert.throws(
      () => parseAndValidateInboxEnvelope(JSON.stringify({ ...validPay, eventType: 'unknown.ev' })),
      (e: unknown) =>
        e instanceof PoisonMessageError && e.reason === 'UNSUPPORTED_EVENT_TYPE',
    );
    assert.throws(
      () =>
        parseAndValidateInboxEnvelope(
          JSON.stringify({ ...validPay, payload: { paymentId: 'p1', amountMinor: -10, currency: 'INR' } }),
        ),
      (e: unknown) => e instanceof PoisonMessageError && e.reason === 'INVALID_PAYLOAD',
    );
  });

  // -------------------------------------------------------------------------
  // 2. End-to-End Live Outbox -> Kafka -> Consumer -> Inbox -> AuditLog
  // -------------------------------------------------------------------------
  it('consumes payment.succeeded and payment.refunded from live Kafka into InboxEvent and AuditLog without duplicate financial writes', async () => {
    const groupId = `e2e-grp-${uid()}`;
    const cfg = { ...baseConsumerCfg, groupId };
    const consumer = new KafkaJsConsumer(kafkaConfig, cfg, logger, metrics);
    const inbox = new InboxService(prisma, cfg, logger, metrics, [
      new PaymentSucceededHandler(),
      new PaymentRefundedHandler(),
    ]);
    const runner = new InboxConsumerRunner(consumer, inbox, async () => undefined, logger);

    const payId = uid();
    const refId = uid();
    const corrPay = `corr_p9_pay_${uid()}`;
    const corrRef = `corr_p9_ref_${uid()}`;

    // Clean any leftover PENDING outbox rows so outbox sweep is quick
    await prisma.outboxEvent.updateMany({
      where: { status: { in: ['PENDING', 'FAILED', 'PROCESSING'] } },
      data: { status: 'PUBLISHED', publishedAt: new Date(), claimedBy: null, leaseToken: null, leaseExpiresAt: null },
    });

    const [evPay, evRef] = await Promise.all([
      prisma.outboxEvent.create({
        data: {
          aggregateType: 'Payment',
          aggregateId: payId,
          eventType: 'payment.succeeded',
          correlationId: corrPay,
          payload: { paymentId: payId, amountMinor: 25000, currency: 'INR', providerRef: `mock_${uid()}` },
        },
      }),
      prisma.outboxEvent.create({
        data: {
          aggregateType: 'Refund',
          aggregateId: refId,
          eventType: 'payment.refunded',
          correlationId: corrRef,
          payload: { refundId: refId, paymentId: payId, amountMinor: 10000, currency: 'INR' },
        },
      }),
    ]);

    const outboxCfg: OutboxWorkerConfig = {
      pollIntervalMs: 100,
      batchSize: 10,
      leaseMs: 30000,
      maxRetries: 3,
      baseRetryMs: 50,
      maxRetryMs: 500,
    };
    const outboxSvc = new OutboxPublisherService(prisma, producer, outboxCfg, logger, metrics);
    const sweep = await outboxSvc.runOnce();
    assert.ok(sweep.published >= 2);

    await runner.start();
    try {
      await waitFor(async () => {
        const rows = await prisma.inboxEvent.findMany({
          where: { consumerGroup: groupId, eventId: { in: [evPay.id, evRef.id] }, status: 'PROCESSED' },
        });
        return rows.length === 2;
      });

      const [auditPay, auditRef] = await Promise.all([
        prisma.auditLog.findFirst({ where: { correlationId: corrPay, action: 'event.payment.succeeded.consumed' } }),
        prisma.auditLog.findFirst({ where: { correlationId: corrRef, action: 'event.payment.refunded.consumed' } }),
      ]);
      assert.ok(auditPay !== null);
      assert.ok(auditRef !== null);
      assert.ok(metrics.getCounter('tallipay_inbox_messages_processed_total') >= 2);
    } finally {
      await runner.stop('TEST_DONE');
    }
  });

  // -------------------------------------------------------------------------
  // 3. Inbox Deduplication (Sequential, Concurrent, Multi-Group, Restart)
  // -------------------------------------------------------------------------
  it('enforces idempotency on sequential, concurrent, and post-restart duplicates while isolating consumer groups', async () => {
    const groupA = `grp-a-${uid()}`;
    const groupB = `grp-b-${uid()}`;
    let execCountA = 0;
    let execCountB = 0;

    const handlerA: InboxEventHandler = {
      eventType: 'payment.succeeded',
      handle: async (tx, env, ctx) => {
        execCountA += 1;
        await tx.auditLog.create({
          data: {
            action: 'test.consumed',
            entityType: 'Payment',
            correlationId: `${env.correlationId}:${ctx.consumerGroup}`,
            metadata: { eventId: env.eventId },
          },
        });
      },
    };
    const handlerB: InboxEventHandler = {
      eventType: 'payment.succeeded',
      handle: async () => {
        execCountB += 1;
      },
    };

    const env = makeEnvelope({ eventType: 'payment.succeeded' });
    const raw = JSON.stringify(env);

    const svcA1 = new InboxService(prisma, { ...baseConsumerCfg, groupId: groupA }, logger, metrics, [handlerA]);
    const svcA2 = new InboxService(prisma, { ...baseConsumerCfg, groupId: groupA }, logger, metrics, [handlerA]);
    const svcB = new InboxService(prisma, { ...baseConsumerCfg, groupId: groupB }, logger, metrics, [handlerB]);

    // Concurrent duplicate delivery in groupA
    const [r1, r2] = await Promise.all([
      svcA1.processRawMessage(raw, groupA),
      svcA2.processRawMessage(raw, groupA),
    ]);
    const statuses = [r1.status, r2.status].sort();
    assert.deepEqual(statuses, ['DUPLICATE', 'PROCESSED']);
    assert.equal(execCountA, 1);

    // Sequential duplicate after simulated restart (fresh InboxService instance)
    const svcARestarted = new InboxService(prisma, { ...baseConsumerCfg, groupId: groupA }, logger, metrics, [handlerA]);
    const r3 = await svcARestarted.processRawMessage(raw, groupA);
    assert.equal(r3.status, 'DUPLICATE');
    assert.equal(r3.shouldCommitOffset, true);
    assert.equal(execCountA, 1);

    // Different consumer group processes the same event independently
    const rB = await svcB.processRawMessage(raw, groupB);
    assert.equal(rB.status, 'PROCESSED');
    assert.equal(execCountB, 1);
  });

  // -------------------------------------------------------------------------
  // 4. Crash Recovery (Before Commit, During Processing, After DB Commit Before Offset Commit)
  // -------------------------------------------------------------------------
  it('recovers safely from crashes before DB commit and crashes after DB commit before Kafka offset commit', async () => {
    const groupId = `crash-grp-${uid()}`;
    const env = makeEnvelope({ eventType: 'payment.succeeded' });

    // Crash during processing (before DB commit): transient throw -> retries exhausted -> FAILED, shouldCommitOffset=false
    let attempts = 0;
    const crashingHandler: InboxEventHandler = {
      eventType: 'payment.succeeded',
      handle: async () => {
        attempts += 1;
        throw new TransientInboxError('SIMULATED_PROCESS_CRASH');
      },
    };
    const crashSvc = new InboxService(
      prisma,
      { ...baseConsumerCfg, groupId, maxRetries: 2 },
      logger,
      metrics,
      [crashingHandler],
    );
    const failRes = await crashSvc.processRawMessage(JSON.stringify(env), groupId);
    assert.equal(failRes.status, 'FAILED');
    assert.equal(failRes.shouldCommitOffset, false);
    assert.equal(attempts, 2);

    // Consumer restarts with healthy handler -> processes cleanly and marks PROCESSED
    let healthyExec = 0;
    const healthyHandler: InboxEventHandler = {
      eventType: 'payment.succeeded',
      handle: async () => {
        healthyExec += 1;
      },
    };
    const healthySvc = new InboxService(prisma, { ...baseConsumerCfg, groupId }, logger, metrics, [healthyHandler]);
    const okRes = await healthySvc.processRawMessage(JSON.stringify(env), groupId);
    assert.equal(okRes.status, 'PROCESSED');
    assert.equal(okRes.shouldCommitOffset, true);
    assert.equal(healthyExec, 1);

    // DB commit succeeded, then offset commit failed (crash before offset commit)
    const liveGroup = `offset-crash-${uid()}`;
    const liveEnv = makeEnvelope({ eventType: 'payment.succeeded' });
    const localMetrics = new MetricsRegistry();
    let liveExecCount = 0;
    const liveInbox = new InboxService(
      prisma,
      { ...baseConsumerCfg, groupId: liveGroup },
      logger,
      localMetrics,
      [
        {
          eventType: 'payment.succeeded',
          handle: async (_tx, env) => {
            if (env.eventId === liveEnv.eventId) {
              liveExecCount += 1;
            }
          },
        },
      ],
    );

    let failFirstCommit = true;
    const consumerWithCommitFailure = new KafkaJsConsumer(
      kafkaConfig,
      { ...baseConsumerCfg, groupId: liveGroup },
      logger,
      localMetrics,
      async () => {
        if (liveExecCount >= 1 && failFirstCommit) {
          failFirstCommit = false;
          throw new Error('SIMULATED_OFFSET_COMMIT_CRASH');
        }
      },
    );

    await producer.publish({
      topic: 'payment.succeeded',
      key: liveEnv.aggregateId,
      value: JSON.stringify(liveEnv),
      headers: { eventId: liveEnv.eventId, correlationId: liveEnv.correlationId },
    });

    await consumerWithCommitFailure.start(async (msg) => {
      const r = await liveInbox.processRawMessage(msg.value, liveGroup);
      return { shouldCommitOffset: r.shouldCommitOffset };
    });

    try {
      await waitFor(() => localMetrics.getCounter('tallipay_kafka_offset_commit_failures_total') >= 1);
      // On redelivery after commit failure, inbox detects DUPLICATE and skips handler!
      await waitFor(() => localMetrics.getCounter('tallipay_inbox_duplicates_total') >= 1 && failFirstCommit === false);
      assert.equal(liveExecCount, 1);
    } finally {
      await consumerWithCommitFailure.stop('TEST_DONE');
    }
  });

  // -------------------------------------------------------------------------
  // 5. Failure Handling: Poison Messages, Transient Retries, Postgres Down, Kafka Down
  // -------------------------------------------------------------------------
  it('classifies poison messages durably, retries transient errors with backoff, and rejects Postgres/Kafka outages', async () => {
    const groupId = `fail-grp-${uid()}`;
    let transientAttempt = 0;
    const flakyHandler: InboxEventHandler = {
      eventType: 'payment.succeeded',
      handle: async () => {
        transientAttempt += 1;
        if (transientAttempt === 1) {
          throw new TransientInboxError('TEMPORARY_LOCK_TIMEOUT');
        }
      },
    };
    const svc = new InboxService(
      prisma,
      { ...baseConsumerCfg, groupId, maxRetries: 3 },
      logger,
      metrics,
      [flakyHandler, new PaymentRefundedHandler()],
    );

    // Transient failure succeeds on attempt 2
    const flakyEnv = makeEnvelope({ eventType: 'payment.succeeded' });
    const retryRes = await svc.processRawMessage(JSON.stringify(flakyEnv), groupId);
    assert.equal(retryRes.status, 'PROCESSED');
    assert.equal(retryRes.attemptCount, 2);
    assert.ok(metrics.getCounter('tallipay_inbox_retries_total') >= 1);

    // Poison: invalid JSON, unsupported schemaVersion, unsupported eventType, permanent handler error
    const badJson = await svc.processRawMessage('{bad-json', groupId);
    assert.equal(badJson.status, 'POISON');
    assert.equal(badJson.shouldCommitOffset, true);
    assert.ok(badJson.eventId.startsWith('poison:') && badJson.eventId.length === 'poison:'.length + 64);
    const savedBadJson = await prisma.inboxEvent.findUniqueOrThrow({
      where: { consumerGroup_eventId: { consumerGroup: groupId, eventId: badJson.eventId } },
    });
    assert.equal(savedBadJson.status, 'POISON');
    assert.deepEqual(savedBadJson.payload, { rawValue: '{bad-json' });

    const badSchemaEnv = makeEnvelope({ schemaVersion: 42 });
    const badSchemaRes = await svc.processRawMessage(JSON.stringify(badSchemaEnv), groupId);
    assert.equal(badSchemaRes.status, 'POISON');
    assert.equal(badSchemaRes.shouldCommitOffset, true);
    const savedPoison = await prisma.inboxEvent.findUniqueOrThrow({
      where: { consumerGroup_eventId: { consumerGroup: groupId, eventId: badSchemaEnv.eventId } },
    });
    assert.equal(savedPoison.status, 'POISON');
    assert.ok(savedPoison.lastError?.includes('UNSUPPORTED_SCHEMA_VERSION'));

    // Permanent handler error
    const permSvc = new InboxService(prisma, { ...baseConsumerCfg, groupId }, logger, metrics, [
      {
        eventType: 'payment.succeeded',
        handle: async (_tx, e) => {
          throw new PoisonMessageError('PERMANENT_HANDLER_ERROR', 'Invalid domain state', e);
        },
      },
    ]);
    const permEnv = makeEnvelope({ eventType: 'payment.succeeded' });
    const permRes = await permSvc.processRawMessage(JSON.stringify(permEnv), groupId);
    assert.equal(permRes.status, 'POISON');
    assert.equal(permRes.shouldCommitOffset, true);

    // PostgreSQL unavailable -> FAILED & shouldCommitOffset = false
    const deadPrisma = createPrismaClient(
      'postgresql://tallipay:tallipay_dev_password@localhost:59999/tallipay?schema=public',
    );
    try {
      const deadDbSvc = new InboxService(
        deadPrisma,
        { ...baseConsumerCfg, groupId, maxRetries: 1 },
        logger,
        metrics,
        [new PaymentSucceededHandler()],
      );
      const dbDownRes = await deadDbSvc.processRawMessage(
        JSON.stringify(makeEnvelope({ eventType: 'payment.succeeded' })),
        groupId,
      );
      assert.equal(dbDownRes.status, 'FAILED');
      assert.equal(dbDownRes.shouldCommitOffset, false);
    } finally {
      await deadPrisma.$disconnect().catch(() => undefined);
    }

    // Kafka unavailable -> connect() rejects cleanly
    const deadKafkaConsumer = new KafkaJsConsumer(
      { ...kafkaConfig, brokers: ['localhost:59998'], connectionTimeoutMs: 500 },
      { ...baseConsumerCfg, groupId: `dead-k-${uid()}` },
      logger,
      metrics,
    );
    await assert.rejects(() => deadKafkaConsumer.connect());
  });

  // -------------------------------------------------------------------------
  // 6. Ordering (Same Aggregate, Different Aggregates, Delayed Event, Graceful Shutdown)
  // -------------------------------------------------------------------------
  it('preserves per-partition aggregate ordering, handles delayed events, and shuts down gracefully', async () => {
    const groupId = `ord-grp-${uid()}`;
    const cfg = { ...baseConsumerCfg, groupId };
    const orderObserved: string[] = [];

    const ordInbox = new InboxService(prisma, cfg, logger, metrics, [
      {
        eventType: 'payment.succeeded',
        handle: async (_tx, env: ValidatedInboxEnvelope) => {
          orderObserved.push(`pay:${env.eventId}`);
        },
      },
      {
        eventType: 'payment.refunded',
        handle: async (_tx, env: ValidatedInboxEnvelope) => {
          orderObserved.push(`ref:${env.eventId}`);
        },
      },
    ]);

    const consumer = new KafkaJsConsumer(kafkaConfig, cfg, logger, metrics);
    const runner = new InboxConsumerRunner(consumer, ordInbox, async () => undefined, logger);

    const sharedAgg = uid();
    const otherAgg = uid();
    const e1 = makeEnvelope({ aggregateId: sharedAgg, eventType: 'payment.succeeded' });
    const e2 = makeEnvelope({ aggregateId: sharedAgg, eventType: 'payment.succeeded' });
    const u1 = makeEnvelope({ aggregateId: otherAgg, eventType: 'payment.succeeded' });
    const delayedRefund = makeEnvelope({
      aggregateId: sharedAgg,
      eventType: 'payment.refunded',
      payload: { refundId: uid(), paymentId: sharedAgg, amountMinor: 2500, currency: 'INR' },
    });

    // Publish E1 then E2 sequentially with same aggregateId key (same partition) + U1
    await producer.publish({
      topic: 'payment.succeeded',
      key: sharedAgg,
      value: JSON.stringify(e1),
      headers: { eventId: e1.eventId, correlationId: e1.correlationId },
    });
    await producer.publish({
      topic: 'payment.succeeded',
      key: sharedAgg,
      value: JSON.stringify(e2),
      headers: { eventId: e2.eventId, correlationId: e2.correlationId },
    });
    await producer.publish({
      topic: 'payment.succeeded',
      key: otherAgg,
      value: JSON.stringify(u1),
      headers: { eventId: u1.eventId, correlationId: u1.correlationId },
    });

    await runner.start();
    try {
      await waitFor(() =>
        orderObserved.includes(`pay:${e1.eventId}`) &&
        orderObserved.includes(`pay:${e2.eventId}`) &&
        orderObserved.includes(`pay:${u1.eventId}`),
      );
      assert.ok(
        orderObserved.indexOf(`pay:${e1.eventId}`) < orderObserved.indexOf(`pay:${e2.eventId}`),
        'Same-aggregate events must be consumed in partition order',
      );

      // Delayed event delivery on payment.refunded arrives later and processes cleanly
      await new Promise((r) => setTimeout(r, 150));
      await producer.publish({
        topic: 'payment.refunded',
        key: delayedRefund.aggregateId,
        value: JSON.stringify(delayedRefund),
        headers: { eventId: delayedRefund.eventId, correlationId: delayedRefund.correlationId },
      });
      await waitFor(() => orderObserved.includes(`ref:${delayedRefund.eventId}`));
    } finally {
      const stopRes = await runner.stop('SIGTERM');
      assert.equal(stopRes.timedOut, false);
      assert.equal(runner.isStopping(), true);
      assert.equal(consumer.isRunning(), false);
    }
  });

  // -------------------------------------------------------------------------
  // 7. Audit Regression: FAILED Redelivery Recovery, Bounded Cap & Partition Failure Isolation
  // -------------------------------------------------------------------------
  it('recovers FAILED events on Kafka redelivery, caps infinite retries to POISON, and blocks later partition offsets on failure', async () => {
    // Part A: Bounded cross-delivery retry cap (FAILED -> POISON after maxTotalAttempts)
    const capGroup = `cap-grp-${uid()}`;
    const capEnv = makeEnvelope({ eventType: 'payment.succeeded' });
    const alwaysFailHandler: InboxEventHandler = {
      eventType: 'payment.succeeded',
      handle: async () => {
        throw new TransientInboxError('PERSISTENT_DOWNSTREAM_OUTAGE');
      },
    };
    const capSvc = new InboxService(
      prisma,
      { ...baseConsumerCfg, groupId: capGroup, maxRetries: 2, maxTotalAttempts: 4 },
      logger,
      metrics,
      [alwaysFailHandler],
    );

    // Delivery 1 -> FAILED (attemptCount = 2), shouldCommitOffset = false
    const d1 = await capSvc.processRawMessage(JSON.stringify(capEnv), capGroup);
    assert.equal(d1.status, 'FAILED');
    assert.equal(d1.shouldCommitOffset, false);

    // Delivery 2 -> FAILED (attemptCount = 4), shouldCommitOffset = false
    const d2 = await capSvc.processRawMessage(JSON.stringify(capEnv), capGroup);
    assert.equal(d2.status, 'FAILED');
    assert.equal(d2.shouldCommitOffset, false);

    // Delivery 3 -> exceeds maxTotalAttempts (4) -> POISON, shouldCommitOffset = true
    const d3 = await capSvc.processRawMessage(JSON.stringify(capEnv), capGroup);
    assert.equal(d3.status, 'POISON');
    assert.equal(d3.shouldCommitOffset, true);
    const savedCap = await prisma.inboxEvent.findUniqueOrThrow({
      where: { consumerGroup_eventId: { consumerGroup: capGroup, eventId: capEnv.eventId } },
    });
    assert.equal(savedCap.status, 'POISON');
    assert.ok(savedCap.lastError?.includes('MAX_RETRIES_EXCEEDED'));

    // Part B: Live Kafka FAILED redelivery + earlier failed message blocks later message in same partition
    const partGroup = `part-fail-${uid()}`;
    const sharedAgg = uid();
    const e1 = makeEnvelope({ aggregateId: sharedAgg, eventType: 'payment.succeeded' });
    const e2 = makeEnvelope({ aggregateId: sharedAgg, eventType: 'payment.succeeded' });
    const processedOrder: string[] = [];
    let failE1Count = 0;

    const partInbox = new InboxService(
      prisma,
      { ...baseConsumerCfg, groupId: partGroup, maxRetries: 1, maxTotalAttempts: 4 },
      logger,
      metrics,
      [
        {
          eventType: 'payment.succeeded',
          handle: async (_tx, env) => {
            if (env.eventId === e1.eventId && failE1Count < 1) {
              failE1Count += 1;
              throw new TransientInboxError('TRANSIENT_E1_FAILURE');
            }
            if (env.eventId === e1.eventId || env.eventId === e2.eventId) {
              processedOrder.push(env.eventId);
            }
          },
        },
      ],
    );

    await producer.publish({
      topic: 'payment.succeeded',
      key: sharedAgg,
      value: JSON.stringify(e1),
      headers: { eventId: e1.eventId, correlationId: e1.correlationId },
    });
    await producer.publish({
      topic: 'payment.succeeded',
      key: sharedAgg,
      value: JSON.stringify(e2),
      headers: { eventId: e2.eventId, correlationId: e2.correlationId },
    });

    const consumer = new KafkaJsConsumer(
      kafkaConfig,
      { ...baseConsumerCfg, groupId: partGroup, maxRetries: 1, maxTotalAttempts: 4 },
      logger,
      metrics,
    );
    const runner = new InboxConsumerRunner(consumer, partInbox, async () => undefined, logger);
    await runner.start();

    try {
      await waitFor(async () => {
        const rows = await prisma.inboxEvent.findMany({
          where: { consumerGroup: partGroup, eventId: { in: [e1.eventId, e2.eventId] }, status: 'PROCESSED' },
        });
        return rows.length === 2;
      });
      // E1 failed on attempt 1 (blocking E2's offset), then recovered on redelivery BEFORE E2!
      assert.deepEqual(processedOrder, [e1.eventId, e2.eventId]);
    } finally {
      await runner.stop('TEST_DONE');
    }
  });
});
