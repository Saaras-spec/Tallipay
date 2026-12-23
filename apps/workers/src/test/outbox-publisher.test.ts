import { describe, it, before, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { Kafka, logLevel } from 'kafkajs';
import {
  loadKafkaConfig,
  type OutboxWorkerConfig,
} from '@tallipay/config';
import {
  createPrismaClient,
  disconnectPrisma,
  prisma,
} from '@tallipay/database';
import { createStructuredLogger } from '@tallipay/logger';
import { MetricsRegistry } from '@tallipay/observability';
import { buildOutboxEnvelope } from '../events/outbox-envelope';
import {
  KafkaJsProducer,
  type EventPublisher,
  type PublishMessageInput,
} from '../kafka/kafka-producer';
import {
  computeRetryDelayMs,
  OutboxPublisherService,
} from '../outbox/outbox-publisher.service';
import { OutboxWorkerRunner } from '../outbox-publisher.worker';
import {
  MalformedOutboxEventError,
  REQUIRED_KAFKA_TOPICS,
  resolveKafkaTopic,
} from '../topics';

const uid = () => crypto.randomUUID();

const DEFAULT_WORKER_CFG: OutboxWorkerConfig = {
  pollIntervalMs: 100,
  batchSize: 25,
  leaseMs: 30000,
  maxRetries: 3,
  baseRetryMs: 100,
  maxRetryMs: 1000,
};

async function consumeMessages(
  brokers: string[],
  topic: string,
  expectedEventIds: Set<string>,
  minCount: number,
  timeoutMs = 10000,
): Promise<Array<{ key: string | null; value: string; headers: Record<string, string> }>> {
  const kafka = new Kafka({
    clientId: `test-consumer-${uid().slice(0, 8)}`,
    brokers,
    logLevel: logLevel.NOTHING,
  });
  const consumer = kafka.consumer({ groupId: `test-grp-${uid()}` });
  const collected: Array<{
    key: string | null;
    value: string;
    headers: Record<string, string>;
  }> = [];

  await consumer.connect();
  await consumer.subscribe({ topic, fromBeginning: true });

  try {
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(
          new Error(
            `Timed out waiting for ${minCount} messages on ${topic}; got ${collected.length}`,
          ),
        );
      }, timeoutMs);

      void consumer.run({
        eachMessage: async ({ message }) => {
          const val = message.value?.toString('utf8') ?? '';
          try {
            const parsed = JSON.parse(val) as { eventId?: string };
            if (parsed.eventId && expectedEventIds.has(parsed.eventId)) {
              const headers: Record<string, string> = {};
              for (const [k, v] of Object.entries(message.headers ?? {})) {
                if (v !== undefined) {
                  headers[k] = Buffer.isBuffer(v) ? v.toString('utf8') : String(v);
                }
              }
              collected.push({
                key: message.key?.toString('utf8') ?? null,
                value: val,
                headers,
              });
              if (collected.length >= minCount) {
                clearTimeout(timer);
                resolve();
              }
            }
          } catch {
            // ignore unrelated non-JSON messages if any
          }
        },
      });
    });
  } finally {
    await consumer.disconnect().catch(() => undefined);
  }

  return collected;
}

describe('Tallipay Phase 8 Transactional Outbox Publisher & Kafka Tests', () => {
  const logger = createStructuredLogger('tallipay-workers-test', true);
  const kafkaConfig = loadKafkaConfig({
    KAFKA_BROKERS: process.env.KAFKA_BROKERS ?? 'localhost:9092',
    KAFKA_CLIENT_ID: 'tallipay-workers-test',
  });
  let producer: KafkaJsProducer;
  let metrics: MetricsRegistry;

  before(async () => {
    metrics = new MetricsRegistry();
    producer = new KafkaJsProducer(kafkaConfig, logger, metrics);
    await producer.connect();
    await producer.ensureTopics(REQUIRED_KAFKA_TOPICS);

    // Mark any leftover outbox events from earlier API test phases as PUBLISHED
    // so Phase 8 assertions see a deterministic queue.
    await prisma.outboxEvent.updateMany({
      where: { status: { in: ['PENDING', 'FAILED', 'PROCESSING'] } },
      data: {
        status: 'PUBLISHED',
        publishedAt: new Date(),
        claimedBy: null,
        leaseToken: null,
        leaseExpiresAt: null,
      },
    });
  });

  beforeEach(async () => {
    await prisma.outboxEvent.updateMany({
      where: { status: { in: ['PENDING', 'FAILED', 'PROCESSING'] } },
      data: {
        status: 'PUBLISHED',
        publishedAt: new Date(),
        claimedBy: null,
        leaseToken: null,
        leaseExpiresAt: null,
      },
    });
  });

  after(async () => {
    await producer.disconnect();
    await disconnectPrisma();
  });

  // -------------------------------------------------------------------------
  // 1. Unit Tests: Topic Mapping, Envelope & Backoff
  // -------------------------------------------------------------------------
  it('[Unit] maps supported event types, builds envelopes, and computes jittered backoff', () => {
    assert.equal(resolveKafkaTopic('payment.succeeded'), 'payment.succeeded');
    assert.equal(resolveKafkaTopic('payment.refunded'), 'payment.refunded');
    assert.throws(() => resolveKafkaTopic('unknown.event'), MalformedOutboxEventError);

    const env = buildOutboxEnvelope({
      id: 'evt-1',
      merchantId: null,
      aggregateType: 'Payment',
      aggregateId: 'pay-1',
      eventType: 'payment.succeeded',
      schemaVersion: 1,
      correlationId: 'corr-1',
      payload: { amountMinor: 1000 },
      createdAt: new Date('2026-12-23T00:00:00.000Z'),
    });
    assert.equal(env.eventId, 'evt-1');
    assert.equal(env.merchantId, null);
    assert.equal(env.aggregateId, 'pay-1');

    assert.throws(
      () =>
        buildOutboxEnvelope({
          id: 'evt-2',
          merchantId: null,
          aggregateType: 'Payment',
          aggregateId: 'pay-2',
          eventType: 'payment.succeeded',
          schemaVersion: 1,
          correlationId: 'corr-2',
          payload: 'not-an-object',
          createdAt: new Date(),
        }),
      MalformedOutboxEventError,
    );

    const d1 = computeRetryDelayMs(1, 1000, 60000, 1.0);
    const d3 = computeRetryDelayMs(3, 1000, 60000, 1.0);
    const dMax = computeRetryDelayMs(20, 1000, 60000, 1.0);
    assert.equal(d1, 1000);
    assert.equal(d3, 4000);
    assert.equal(dMax, 60000);
  });

  // -------------------------------------------------------------------------
  // 2. Live PostgreSQL + Kafka Publishing
  // -------------------------------------------------------------------------
  it('publishes payment.succeeded and payment.refunded to live Kafka with correct envelope, key, and headers', async () => {
    const payId = uid();
    const refId = uid();
    const corrPay = `corr_p8_${uid()}`;
    const corrRef = `corr_p8_${uid()}`;

    const [evPay, evRef] = await Promise.all([
      prisma.outboxEvent.create({
        data: {
          aggregateType: 'Payment',
          aggregateId: payId,
          eventType: 'payment.succeeded',
          correlationId: corrPay,
          payload: { paymentId: payId, amountMinor: 25000, currency: 'INR' },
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

    const svc = new OutboxPublisherService(
      prisma,
      producer,
      DEFAULT_WORKER_CFG,
      logger,
      metrics,
    );
    const sweep = await svc.runOnce();
    assert.ok(sweep.published >= 2);
    assert.ok(metrics.getCounter('tallipay_outbox_events_published_total') >= 2);
    assert.equal(metrics.getGauge('tallipay_kafka_connected'), 1);

    const [savedPay, savedRef] = await Promise.all([
      prisma.outboxEvent.findUniqueOrThrow({ where: { id: evPay.id } }),
      prisma.outboxEvent.findUniqueOrThrow({ where: { id: evRef.id } }),
    ]);
    assert.equal(savedPay.status, 'PUBLISHED');
    assert.ok(savedPay.publishedAt !== null);
    assert.equal(savedPay.claimedBy, null);
    assert.equal(savedRef.status, 'PUBLISHED');

    const [payMsgs, refMsgs] = await Promise.all([
      consumeMessages(kafkaConfig.brokers, 'payment.succeeded', new Set([evPay.id]), 1),
      consumeMessages(kafkaConfig.brokers, 'payment.refunded', new Set([evRef.id]), 1),
    ]);

    assert.equal(payMsgs.length, 1);
    assert.equal(payMsgs[0]!.key, payId);
    assert.equal(payMsgs[0]!.headers.eventId, evPay.id);
    assert.equal(payMsgs[0]!.headers.correlationId, corrPay);

    assert.equal(refMsgs.length, 1);
    assert.equal(refMsgs[0]!.key, refId);
    assert.equal(refMsgs[0]!.headers.eventId, evRef.id);
  });

  // -------------------------------------------------------------------------
  // 3. Concurrency & Expired Lease Recovery
  // -------------------------------------------------------------------------
  it('prevents simultaneous claiming across two workers and recovers expired leases', async () => {
    const events = await Promise.all(
      Array.from({ length: 6 }, () => {
        const aggId = uid();
        return prisma.outboxEvent.create({
          data: {
            aggregateType: 'Payment',
            aggregateId: aggId,
            eventType: 'payment.succeeded',
            correlationId: `corr_conc_${uid()}`,
            payload: { paymentId: aggId, amountMinor: 5000 },
          },
        });
      }),
    );

    const w1 = new OutboxPublisherService(
      prisma,
      producer,
      { ...DEFAULT_WORKER_CFG, batchSize: 3 },
      logger,
      metrics,
      'worker-1',
    );
    const w2 = new OutboxPublisherService(
      prisma,
      producer,
      { ...DEFAULT_WORKER_CFG, batchSize: 3 },
      logger,
      metrics,
      'worker-2',
    );

    const [c1, c2] = await Promise.all([w1.claimBatch(), w2.claimBatch()]);
    const ids1 = new Set(c1.map((r) => r.id));
    const ids2 = new Set(c2.map((r) => r.id));
    for (const id of ids1) {
      assert.equal(ids2.has(id), false, `Event ${id} claimed by both workers!`);
    }

    // Mark those claimed rows PUBLISHED so they don't linger
    await prisma.outboxEvent.updateMany({
      where: { id: { in: events.map((e) => e.id) } },
      data: { status: 'PUBLISHED', publishedAt: new Date(), claimedBy: null, leaseExpiresAt: null },
    });

    // Expired lease recovery
    const expiredAgg = uid();
    const expiredEvt = await prisma.outboxEvent.create({
      data: {
        aggregateType: 'Payment',
        aggregateId: expiredAgg,
        eventType: 'payment.succeeded',
        correlationId: `corr_exp_${uid()}`,
        payload: { paymentId: expiredAgg, amountMinor: 9900 },
        status: 'PROCESSING',
        claimedBy: 'dead-worker',
        claimedAt: new Date(Date.now() - 120_000),
        leaseExpiresAt: new Date(Date.now() - 60_000),
      },
    });

    const sweep = await w1.runOnce();
    assert.ok(sweep.expiredClaims >= 1);
    assert.ok(metrics.getCounter('tallipay_outbox_expired_claims_total') >= 1);

    const recovered = await prisma.outboxEvent.findUniqueOrThrow({
      where: { id: expiredEvt.id },
    });
    assert.equal(recovered.status, 'PUBLISHED');
    assert.equal(recovered.claimedBy, null);
  });

  // -------------------------------------------------------------------------
  // 4. Failure Handling: Broker Down, Timeout, Malformed, Max Retries -> DLQ, DB Down
  // -------------------------------------------------------------------------
  it('handles broker failure, timeout, max retries to DLQ, malformed events, and Postgres unavailability', async () => {
    const failingPublisher: EventPublisher = {
      connect: async () => undefined,
      disconnect: async () => undefined,
      ensureTopics: async () => undefined,
      isConnected: () => false,
      publish: async (_msg: PublishMessageInput) => {
        throw new Error('KAFKA_BROKER_UNAVAILABLE');
      },
    };

    const agg = uid();
    const evt = await prisma.outboxEvent.create({
      data: {
        aggregateType: 'Payment',
        aggregateId: agg,
        eventType: 'payment.succeeded',
        correlationId: `corr_fail_${uid()}`,
        payload: { paymentId: agg, amountMinor: 1000 },
      },
    });

    const failSvc = new OutboxPublisherService(
      prisma,
      failingPublisher,
      { ...DEFAULT_WORKER_CFG, maxRetries: 2, baseRetryMs: 10, maxRetryMs: 20 },
      logger,
      metrics,
    );

    // Attempt 1 -> FAILED with nextRetryAt
    const s1 = await failSvc.runOnce();
    assert.equal(s1.failed, 1);
    const after1 = await prisma.outboxEvent.findUniqueOrThrow({ where: { id: evt.id } });
    assert.equal(after1.status, 'FAILED');
    assert.equal(after1.attemptCount, 1);
    assert.ok(after1.nextRetryAt !== null);
    assert.ok(after1.lastError?.includes('KAFKA_BROKER_UNAVAILABLE'));

    // Make retry due now; Attempt 2 -> DLQ
    await prisma.outboxEvent.update({
      where: { id: evt.id },
      data: { nextRetryAt: new Date(Date.now() - 1000) },
    });
    const s2 = await failSvc.runOnce();
    assert.equal(s2.dlq, 1);
    const after2 = await prisma.outboxEvent.findUniqueOrThrow({ where: { id: evt.id } });
    assert.equal(after2.status, 'DLQ');
    assert.equal(after2.attemptCount, 2);

    // Malformed event moves directly to DLQ without retrying
    const badEvt = await prisma.outboxEvent.create({
      data: {
        aggregateType: 'Payment',
        aggregateId: uid(),
        eventType: 'unsupported.event',
        correlationId: `corr_bad_${uid()}`,
        payload: { bad: true },
      },
    });
    await failSvc.runOnce();
    const afterBad = await prisma.outboxEvent.findUniqueOrThrow({ where: { id: badEvt.id } });
    assert.equal(afterBad.status, 'DLQ');
    assert.equal(afterBad.attemptCount, 1);

    // PostgreSQL unavailable -> rejects cleanly
    const badDb = createPrismaClient('postgresql://invalid:invalid@localhost:59999/none');
    const badDbSvc = new OutboxPublisherService(
      badDb,
      producer,
      DEFAULT_WORKER_CFG,
      logger,
      metrics,
    );
    await assert.rejects(() => badDbSvc.runOnce());
    await badDb.$disconnect().catch(() => undefined);
  });

  // -------------------------------------------------------------------------
  // 5. Critical Crash Scenario: Acked by Kafka, Crashed Before DB Mark -> At-Least-Once
  // -------------------------------------------------------------------------
  it('re-publishes after crash between Kafka ack and DB update (at-least-once delivery)', async () => {
    const aggId = uid();
    const evt = await prisma.outboxEvent.create({
      data: {
        aggregateType: 'Payment',
        aggregateId: aggId,
        eventType: 'payment.succeeded',
        correlationId: `corr_crash_${uid()}`,
        payload: { paymentId: aggId, amountMinor: 77700 },
      },
    });

    // Wrapper calls real KafkaJsProducer.publish() (broker acks!) then throws simulated crash
    const crashAfterAckPublisher: EventPublisher = {
      connect: () => producer.connect(),
      disconnect: () => producer.disconnect(),
      ensureTopics: (t) => producer.ensureTopics(t),
      isConnected: () => producer.isConnected(),
      publish: async (msg) => {
        await producer.publish(msg);
        throw new Error('SIMULATED_PROCESS_CRASH_AFTER_KAFKA_ACK');
      },
    };

    const crashingWorker = new OutboxPublisherService(
      prisma,
      crashAfterAckPublisher,
      { ...DEFAULT_WORKER_CFG, leaseMs: 5000, maxRetries: 5, baseRetryMs: 10 },
      logger,
      metrics,
      'crashing-worker',
    );

    // Run 1: Kafka acks message #1, then worker crashes before marking PUBLISHED
    await crashingWorker.runOnce();
    const midState = await prisma.outboxEvent.findUniqueOrThrow({ where: { id: evt.id } });
    assert.notEqual(midState.status, 'PUBLISHED');

    // Make event immediately eligible for restarted worker
    await prisma.outboxEvent.update({
      where: { id: evt.id },
      data: { status: 'PROCESSING', leaseExpiresAt: new Date(Date.now() - 1000) },
    });

    // Run 2: Restarted healthy worker re-publishes message #2 and marks PUBLISHED
    const healthyWorker = new OutboxPublisherService(
      prisma,
      producer,
      DEFAULT_WORKER_CFG,
      logger,
      metrics,
      'restarted-worker',
    );
    const res2 = await healthyWorker.runOnce();
    assert.ok(res2.published >= 1);

    const finalState = await prisma.outboxEvent.findUniqueOrThrow({ where: { id: evt.id } });
    assert.equal(finalState.status, 'PUBLISHED');

    // Verify Kafka actually received 2 deliveries of this eventId (at-least-once)
    const msgs = await consumeMessages(
      kafkaConfig.brokers,
      'payment.succeeded',
      new Set([evt.id]),
      2,
    );
    assert.equal(msgs.length, 2);
  });

  // -------------------------------------------------------------------------
  // 6. Phase 8 Hardening: Stale Worker Lease-Token Protection & DLQ Integrity
  // -------------------------------------------------------------------------
  it('prevents a stale worker from overwriting a newer worker state (PUBLISHED, FAILED, or DLQ)', async () => {
    const aggId = uid();
    const payload = { paymentId: aggId, amountMinor: 12345, currency: 'INR' };
    const evt = await prisma.outboxEvent.create({
      data: {
        aggregateType: 'Payment',
        aggregateId: aggId,
        eventType: 'payment.succeeded',
        correlationId: `corr_stale_${uid()}`,
        payload,
      },
    });

    // Worker A claims the event
    const workerA = new OutboxPublisherService(
      prisma,
      producer,
      { ...DEFAULT_WORKER_CFG, leaseMs: 100 },
      logger,
      metrics,
      'worker-A',
    );
    const claimedByA = await workerA.claimBatch();
    assert.equal(claimedByA.length, 1);
    const staleTokenA = claimedByA[0]!.lease_token;

    // A's lease expires
    await prisma.outboxEvent.update({
      where: { id: evt.id },
      data: { leaseExpiresAt: new Date(Date.now() - 1000) },
    });

    // Worker B reclaims the event and moves it to DLQ via failing publisher
    const failPubB: EventPublisher = {
      connect: async () => undefined,
      disconnect: async () => undefined,
      ensureTopics: async () => undefined,
      isConnected: () => false,
      publish: async () => {
        throw new Error('BROKER_DOWN_FOR_B');
      },
    };
    const workerB = new OutboxPublisherService(
      prisma,
      failPubB,
      { ...DEFAULT_WORKER_CFG, maxRetries: 1 },
      logger,
      metrics,
      'worker-B',
    );
    const resB = await workerB.runOnce();
    assert.equal(resB.dlq, 1);
    assert.notEqual(staleTokenA, '');

    const dlqRow = await prisma.outboxEvent.findUniqueOrThrow({ where: { id: evt.id } });
    assert.equal(dlqRow.status, 'DLQ');
    assert.equal(dlqRow.attemptCount, 1);
    assert.ok(dlqRow.failedAt !== null);
    assert.ok(dlqRow.lastError?.includes('BROKER_DOWN_FOR_B'));
    assert.deepEqual(dlqRow.payload, payload);

    // Worker A finishes late and tries to mark the event PUBLISHED with its stale lease_token
    const lateResA = await workerA.publishClaimedBatch(claimedByA);
    assert.equal(lateResA.staleIgnored, 1);
    assert.equal(lateResA.published, 0);
    assert.ok(metrics.getCounter('tallipay_outbox_stale_worker_ignored_total') >= 1);

    // DLQ state from Worker B is completely preserved!
    const afterStaleA = await prisma.outboxEvent.findUniqueOrThrow({ where: { id: evt.id } });
    assert.equal(afterStaleA.status, 'DLQ');
    assert.equal(afterStaleA.publishedAt, null);
    assert.equal(afterStaleA.lastError, dlqRow.lastError);
  });

  // -------------------------------------------------------------------------
  // 7. Phase 8 Hardening: Per-Aggregate FIFO Ordering Across Concurrent Workers
  // -------------------------------------------------------------------------
  it('enforces strict per-aggregate FIFO ordering while allowing parallel unrelated aggregates', async () => {
    const aggSame = uid();
    const aggOther = uid();

    const e1 = await prisma.outboxEvent.create({
      data: {
        aggregateType: 'Payment',
        aggregateId: aggSame,
        eventType: 'payment.succeeded',
        correlationId: `corr_ord_1_${uid()}`,
        payload: { seq: 1 },
        createdAt: new Date(Date.now() - 2000),
      },
    });
    const e2 = await prisma.outboxEvent.create({
      data: {
        aggregateType: 'Payment',
        aggregateId: aggSame,
        eventType: 'payment.refunded',
        correlationId: `corr_ord_2_${uid()}`,
        payload: { seq: 2 },
        createdAt: new Date(Date.now() - 1000),
      },
    });
    const eOther = await prisma.outboxEvent.create({
      data: {
        aggregateType: 'Payment',
        aggregateId: aggOther,
        eventType: 'payment.succeeded',
        correlationId: `corr_ord_3_${uid()}`,
        payload: { seq: 1 },
        createdAt: new Date(Date.now() - 500),
      },
    });

    const w1 = new OutboxPublisherService(
      prisma,
      producer,
      { ...DEFAULT_WORKER_CFG, batchSize: 10 },
      logger,
      metrics,
      'ord-w1',
    );
    const w2 = new OutboxPublisherService(
      prisma,
      producer,
      { ...DEFAULT_WORKER_CFG, batchSize: 10 },
      logger,
      metrics,
      'ord-w2',
    );

    // Worker 1 claims head-of-line events (e1 and eOther), leaving e2 blocked behind e1
    const c1 = await w1.claimBatch();
    const c1Ids = new Set(c1.map((r) => r.id));
    assert.equal(c1Ids.has(e1.id), true);
    assert.equal(c1Ids.has(eOther.id), true);
    assert.equal(c1Ids.has(e2.id), false);

    // Concurrent Worker 2 MUST NOT claim e2 while e1 is still PROCESSING!
    const c2 = await w2.claimBatch();
    assert.equal(c2.some((r) => r.id === e2.id), false);

    // Worker 1 publishes e1 and eOther -> e2 is now unlocked for Worker 2
    await w1.publishClaimedBatch(c1);
    const res2 = await w2.runOnce();
    assert.ok(res2.published >= 1);

    const savedE2 = await prisma.outboxEvent.findUniqueOrThrow({ where: { id: e2.id } });
    assert.equal(savedE2.status, 'PUBLISHED');
  });

  // -------------------------------------------------------------------------
  // 8. Phase 8 Hardening: Graceful Shutdown (In-Flight Completion & Bounded Timeout)
  // -------------------------------------------------------------------------
  it('completes in-flight publish on graceful shutdown and enforces bounded shutdown timeout', async () => {
    let publishCompleted = false;
    let kafkaDisconnected = false;
    let dbDisconnected = false;

    const slowPublisher: EventPublisher = {
      connect: async () => undefined,
      disconnect: async () => {
        kafkaDisconnected = true;
      },
      ensureTopics: async () => undefined,
      isConnected: () => true,
      publish: async () => {
        await new Promise((r) => setTimeout(r, 80));
        publishCompleted = true;
      },
    };

    const agg = uid();
    const evt = await prisma.outboxEvent.create({
      data: {
        aggregateType: 'Payment',
        aggregateId: agg,
        eventType: 'payment.succeeded',
        correlationId: `corr_shut_${uid()}`,
        payload: { paymentId: agg },
      },
    });

    const svc = new OutboxPublisherService(
      prisma,
      slowPublisher,
      DEFAULT_WORKER_CFG,
      logger,
      metrics,
      'shutdown-worker',
    );
    const runner = new OutboxWorkerRunner(
      svc,
      slowPublisher,
      async () => {
        dbDisconnected = true;
      },
      logger,
      20,
      2000,
    );

    const startPromise = runner.start();
    // Let the first sweep enter slowPublisher.publish()
    await new Promise((r) => setTimeout(r, 25));
    const stopRes = await runner.stop('SIGTERM');
    await startPromise;

    assert.equal(stopRes.timedOut, false);
    assert.equal(runner.isStopping(), true);
    assert.equal(publishCompleted, true);
    assert.equal(kafkaDisconnected, true);
    assert.equal(dbDisconnected, true);

    const saved = await prisma.outboxEvent.findUniqueOrThrow({ where: { id: evt.id } });
    assert.equal(saved.status, 'PUBLISHED');

    // Bounded timeout test: stuck publish forces clean shutdown after timeout
    let timeoutKafkaDisc = false;
    let timeoutDbDisc = false;
    const stuckPublisher: EventPublisher = {
      connect: async () => undefined,
      disconnect: async () => {
        timeoutKafkaDisc = true;
      },
      ensureTopics: async () => undefined,
      isConnected: () => true,
      publish: () => new Promise(() => undefined), // never resolves
    };
    const agg2 = uid();
    await prisma.outboxEvent.create({
      data: {
        aggregateType: 'Payment',
        aggregateId: agg2,
        eventType: 'payment.succeeded',
        correlationId: `corr_shut_to_${uid()}`,
        payload: { paymentId: agg2 },
      },
    });
    const svc2 = new OutboxPublisherService(
      prisma,
      stuckPublisher,
      DEFAULT_WORKER_CFG,
      logger,
      metrics,
      'timeout-worker',
    );
    const runner2 = new OutboxWorkerRunner(
      svc2,
      stuckPublisher,
      async () => {
        timeoutDbDisc = true;
      },
      logger,
      20,
      60,
    );
    void runner2.start();
    await new Promise((r) => setTimeout(r, 25));
    const stopTimeoutRes = await runner2.stop('SIGINT');
    assert.equal(stopTimeoutRes.timedOut, true);
    assert.equal(timeoutKafkaDisc, true);
    assert.equal(timeoutDbDisc, true);
  });
});
