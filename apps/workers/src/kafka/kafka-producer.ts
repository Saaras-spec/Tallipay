import { Kafka, CompressionTypes, logLevel, type Producer } from 'kafkajs';
import type { KafkaConfig } from '@tallipay/config';
import type { StructuredLogger } from '@tallipay/logger';
import type { MetricsRegistry } from '@tallipay/observability';

export interface PublishMessageInput {
  topic: string;
  key: string;
  value: string;
  headers: Record<string, string>;
}

export interface EventPublisher {
  connect(): Promise<void>;
  disconnect(): Promise<void>;
  ensureTopics(topics: string[]): Promise<void>;
  publish(input: PublishMessageInput): Promise<void>;
  isConnected(): boolean;
}

export class KafkaJsProducer implements EventPublisher {
  private readonly kafka: Kafka;
  private readonly producer: Producer;
  private connected = false;

  constructor(
    private readonly config: KafkaConfig,
    private readonly logger: StructuredLogger,
    private readonly metrics: MetricsRegistry,
  ) {
    this.kafka = new Kafka({
      clientId: config.clientId,
      brokers: config.brokers,
      connectionTimeout: config.connectionTimeoutMs,
      requestTimeout: config.requestTimeoutMs,
      logLevel: logLevel.NOTHING,
      retry: {
        retries: 2,
        initialRetryTime: 100,
      },
    });

    // Idempotent producer with acks=-1 (all ISRs) for durable broker acknowledgement
    this.producer = this.kafka.producer({
      idempotent: true,
      maxInFlightRequests: 5,
      allowAutoTopicCreation: false,
    });
  }

  isConnected(): boolean {
    return this.connected;
  }

  async connect(): Promise<void> {
    if (this.connected) return;
    try {
      await this.producer.connect();
      this.connected = true;
      this.metrics.setGauge('tallipay_kafka_connected', 1);
      this.logger.info('kafka.producer.connected', {
        brokers: this.config.brokers,
        clientId: this.config.clientId,
      });
    } catch (err) {
      this.connected = false;
      this.metrics.setGauge('tallipay_kafka_connected', 0);
      this.logger.error('kafka.producer.connect_failed', {
        error: err instanceof Error ? err.message : String(err),
      });
      throw err;
    }
  }

  async ensureTopics(topics: string[]): Promise<void> {
    const admin = this.kafka.admin();
    try {
      await admin.connect();
      const existing = await admin.listTopics();
      const missing = topics.filter((t) => !existing.includes(t));
      if (missing.length > 0) {
        await admin.createTopics({
          waitForLeaders: true,
          topics: missing.map((topic) => ({
            topic,
            numPartitions: 3,
            replicationFactor: 1,
          })),
        });
        this.logger.info('kafka.topics.created', { topics: missing });
      }
    } finally {
      await admin.disconnect().catch(() => undefined);
    }
  }

  async publish(input: PublishMessageInput): Promise<void> {
    if (!this.connected) {
      await this.connect();
    }

    await this.producer.send({
      topic: input.topic,
      acks: -1,
      timeout: this.config.requestTimeoutMs,
      compression: CompressionTypes.None,
      messages: [
        {
          key: input.key,
          value: input.value,
          headers: input.headers,
        },
      ],
    });
  }

  async disconnect(): Promise<void> {
    if (!this.connected) return;
    try {
      await this.producer.disconnect();
    } finally {
      this.connected = false;
      this.metrics.setGauge('tallipay_kafka_connected', 0);
      this.logger.info('kafka.producer.disconnected');
    }
  }
}
