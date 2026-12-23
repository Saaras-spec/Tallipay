import {
  Kafka,
  logLevel,
  type Consumer,
  type EachBatchPayload,
  type KafkaMessage,
} from 'kafkajs';
import type { KafkaConfig, KafkaConsumerConfig } from '@tallipay/config';
import type { StructuredLogger } from '@tallipay/logger';
import type { MetricsRegistry } from '@tallipay/observability';

export interface ConsumedMessageContext {
  topic: string;
  partition: number;
  offset: string;
  key: string | null;
  value: string | null;
  headers: Record<string, string>;
}

export interface MessageProcessOutcome {
  /** True only when durable DB processing succeeded, was a duplicate, or was durably recorded as POISON. */
  shouldCommitOffset: boolean;
}

export type MessageBatchHandler = (
  msg: ConsumedMessageContext,
) => Promise<MessageProcessOutcome>;

export type OffsetCommitter = (
  topic: string,
  partition: number,
  nextOffset: string,
) => Promise<void>;

export interface EventConsumer {
  connect(): Promise<void>;
  start(handler: MessageBatchHandler): Promise<void>;
  stop(signal?: string): Promise<{ timedOut: boolean }>;
  isConnected(): boolean;
  isRunning(): boolean;
  getConsumerGroup(): string;
}

function decodeHeaders(rawHeaders: KafkaMessage['headers']): Record<string, string> {
  const headers: Record<string, string> = {};
  if (!rawHeaders) return headers;
  for (const [k, v] of Object.entries(rawHeaders)) {
    if (v !== undefined) {
      headers[k] = Buffer.isBuffer(v) ? v.toString('utf8') : String(v);
    }
  }
  return headers;
}

/**
 * Reusable KafkaJS consumer with manual offset commits, rebalance awareness,
 * heartbeat/session tuning, and bounded graceful shutdown.
 */
export class KafkaJsConsumer implements EventConsumer {
  private readonly kafka: Kafka;
  private readonly consumer: Consumer;
  private connected = false;
  private running = false;
  private stopping = false;
  private activeBatch: Promise<void> | null = null;
  private readonly offsetCommitterOverride?: OffsetCommitter;

  constructor(
    private readonly kafkaConfig: KafkaConfig,
    private readonly consumerConfig: KafkaConsumerConfig,
    private readonly logger: StructuredLogger,
    private readonly metrics: MetricsRegistry,
    offsetCommitterOverride?: OffsetCommitter,
  ) {
    this.offsetCommitterOverride = offsetCommitterOverride;
    this.kafka = new Kafka({
      clientId: `${kafkaConfig.clientId}-consumer-${consumerConfig.groupId}`,
      brokers: kafkaConfig.brokers,
      connectionTimeout: kafkaConfig.connectionTimeoutMs,
      requestTimeout: kafkaConfig.requestTimeoutMs,
      logLevel: logLevel.NOTHING,
      retry: {
        retries: 5,
        initialRetryTime: 200,
        maxRetryTime: 5000,
      },
    });

    this.consumer = this.kafka.consumer({
      groupId: consumerConfig.groupId,
      sessionTimeout: consumerConfig.sessionTimeoutMs,
      heartbeatInterval: consumerConfig.heartbeatIntervalMs,
      allowAutoTopicCreation: false,
    });

    this.attachLifecycleListeners();
  }

  private attachLifecycleListeners(): void {
    const { GROUP_JOIN, CONNECT, DISCONNECT, CRASH, REBALANCING, HEARTBEAT } =
      this.consumer.events;

    this.consumer.on(CONNECT, () => {
      this.connected = true;
      this.metrics.setGauge('tallipay_kafka_consumer_connected', 1);
      this.metrics.setGauge('tallipay_kafka_consumer_status', 1);
      this.logger.info('kafka.consumer.connected', {
        groupId: this.consumerConfig.groupId,
        brokers: this.kafkaConfig.brokers,
      });
    });

    this.consumer.on(DISCONNECT, () => {
      this.connected = false;
      this.metrics.setGauge('tallipay_kafka_consumer_connected', 0);
      this.metrics.setGauge('tallipay_kafka_consumer_status', 0);
      this.logger.warn('kafka.consumer.disconnected', {
        groupId: this.consumerConfig.groupId,
      });
    });

    this.consumer.on(REBALANCING, (event) => {
      this.metrics.incCounter('tallipay_kafka_consumer_rebalances_total', 1);
      this.metrics.setGauge('tallipay_kafka_consumer_status', 2);
      this.logger.warn('kafka.consumer.rebalancing', {
        groupId: this.consumerConfig.groupId,
        memberId: event.payload.memberId,
      });
    });

    this.consumer.on(GROUP_JOIN, (event) => {
      this.metrics.setGauge('tallipay_kafka_consumer_status', 1);
      this.logger.info('kafka.consumer.group_joined', {
        groupId: this.consumerConfig.groupId,
        memberId: event.payload.memberId,
        isLeader: event.payload.isLeader,
      });
    });

    this.consumer.on(HEARTBEAT, () => {
      this.metrics.setGauge('tallipay_kafka_consumer_last_heartbeat_ms', Date.now());
    });

    this.consumer.on(CRASH, (event) => {
      this.connected = false;
      this.metrics.setGauge('tallipay_kafka_consumer_connected', 0);
      this.metrics.setGauge('tallipay_kafka_consumer_status', -1);
      this.metrics.incCounter('tallipay_kafka_consumer_crashes_total', 1);
      this.logger.error('kafka.consumer.crash', {
        groupId: this.consumerConfig.groupId,
        error: event.payload.error.message,
        restart: event.payload.restart,
      });
    });
  }

  getConsumerGroup(): string {
    return this.consumerConfig.groupId;
  }

  isConnected(): boolean {
    return this.connected;
  }

  isRunning(): boolean {
    return this.running;
  }

  async connect(): Promise<void> {
    if (this.connected) return;
    await this.consumer.connect();
    for (const topic of this.consumerConfig.topics) {
      await this.consumer.subscribe({ topic, fromBeginning: true });
    }
    this.connected = true;
    this.metrics.setGauge('tallipay_kafka_consumer_connected', 1);
  }

  private async commitPartitionOffset(
    topic: string,
    partition: number,
    nextOffset: string,
  ): Promise<void> {
    try {
      if (this.offsetCommitterOverride) {
        await this.offsetCommitterOverride(topic, partition, nextOffset);
      } else {
        await this.consumer.commitOffsets([
          { topic, partition, offset: nextOffset },
        ]);
      }
    } catch (err) {
      this.metrics.incCounter('tallipay_kafka_offset_commit_failures_total', 1);
      this.logger.error('kafka.consumer.offset_commit_failed', {
        groupId: this.consumerConfig.groupId,
        topic,
        partition,
        nextOffset,
        error: err instanceof Error ? err.message : String(err),
      });
      throw err;
    }
  }

  async start(handler: MessageBatchHandler): Promise<void> {
    if (this.running) return;
    await this.connect();
    this.stopping = false;
    this.running = true;

    await this.consumer.run({
      autoCommit: false,
      eachBatchAutoResolve: false,
      eachBatch: async (payload: EachBatchPayload) => {
        const batchWork = this.processBatch(payload, handler);
        this.activeBatch = batchWork;
        try {
          await batchWork;
        } finally {
          if (this.activeBatch === batchWork) {
            this.activeBatch = null;
          }
        }
      },
    });
  }

  private async processBatch(
    payload: EachBatchPayload,
    handler: MessageBatchHandler,
  ): Promise<void> {
    const {
      batch,
      resolveOffset,
      heartbeat,
      isRunning,
      isStale,
    } = payload;

    const highWatermark = BigInt(batch.highWatermark);

    // Process messages strictly sequentially within each partition to preserve
    // per-aggregate Kafka partition order.
    for (const message of batch.messages) {
      if (this.stopping || !isRunning() || isStale()) {
        this.logger.warn('kafka.consumer.batch_interrupted', {
          groupId: this.consumerConfig.groupId,
          topic: batch.topic,
          partition: batch.partition,
          stopping: this.stopping,
          stale: isStale(),
        });
        break;
      }

      const msgOffset = BigInt(message.offset);
      const lag = highWatermark > msgOffset ? Number(highWatermark - msgOffset - 1n) : 0;
      this.metrics.setGauge('tallipay_kafka_consumer_lag', Math.max(0, lag));

      const ctx: ConsumedMessageContext = {
        topic: batch.topic,
        partition: batch.partition,
        offset: message.offset,
        key: message.key ? message.key.toString('utf8') : null,
        value: message.value ? message.value.toString('utf8') : null,
        headers: decodeHeaders(message.headers),
      };

      const outcome = await handler(ctx);
      if (!outcome.shouldCommitOffset) {
        // Do NOT resolve or commit offset; throw so KafkaJS retries/re-fetches
        // without advancing the consumer group offset past the failed event.
        throw new Error(
          `Message processing failed without offset commit (topic=${batch.topic}, partition=${batch.partition}, offset=${message.offset})`,
        );
      }

      if (this.stopping || !isRunning() || isStale()) {
        this.logger.warn('kafka.consumer.batch_interrupted_before_commit', {
          groupId: this.consumerConfig.groupId,
          topic: batch.topic,
          partition: batch.partition,
          offset: message.offset,
          stale: isStale(),
        });
        break;
      }

      const nextOffset = (msgOffset + 1n).toString();
      await this.commitPartitionOffset(batch.topic, batch.partition, nextOffset);
      resolveOffset(message.offset);
      await heartbeat();
    }
  }

  async stop(signal = 'STOP'): Promise<{ timedOut: boolean }> {
    if (this.stopping) {
      return { timedOut: false };
    }
    this.stopping = true;
    this.logger.info('kafka.consumer.shutdown_initiated', {
      groupId: this.consumerConfig.groupId,
      signal,
      shutdownTimeoutMs: this.consumerConfig.shutdownTimeoutMs,
    });

    let timedOut = false;
    if (this.activeBatch) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const outcome = await Promise.race([
        this.activeBatch
          .then(() => 'completed' as const)
          .catch(() => 'completed' as const),
        new Promise<'timeout'>((resolve) => {
          timer = setTimeout(
            () => resolve('timeout'),
            this.consumerConfig.shutdownTimeoutMs,
          );
        }),
      ]);
      if (timer) clearTimeout(timer);
      if (outcome === 'timeout') {
        timedOut = true;
        this.logger.warn('kafka.consumer.shutdown_timeout', {
          groupId: this.consumerConfig.groupId,
          shutdownTimeoutMs: this.consumerConfig.shutdownTimeoutMs,
        });
      }
    }

    try {
      await this.consumer.stop().catch(() => undefined);
      await this.consumer.disconnect();
    } finally {
      this.running = false;
      this.connected = false;
      this.metrics.setGauge('tallipay_kafka_consumer_connected', 0);
      this.metrics.setGauge('tallipay_kafka_consumer_status', 0);
    }

    this.logger.info('kafka.consumer.shutdown_complete', {
      groupId: this.consumerConfig.groupId,
      timedOut,
    });
    return { timedOut };
  }
}
