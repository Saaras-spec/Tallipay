import {
  loadKafkaConfig,
  loadKafkaConsumerConfig,
  SERVICE_NAMES,
} from '@tallipay/config';
import { disconnectPrisma, prisma } from '@tallipay/database';
import { createStructuredLogger, type StructuredLogger } from '@tallipay/logger';
import { MetricsRegistry } from '@tallipay/observability';
import { KafkaJsConsumer, type EventConsumer } from './kafka/kafka-consumer';
import { InboxService } from './inbox/inbox.service';
import { PaymentSucceededHandler } from './inbox/handlers/payment-succeeded.handler';
import { PaymentRefundedHandler } from './inbox/handlers/payment-refunded.handler';

export class InboxConsumerRunner {
  private stopping = false;

  constructor(
    private readonly consumer: EventConsumer,
    private readonly inboxService: InboxService,
    private readonly disconnectDb: () => Promise<void>,
    private readonly logger: StructuredLogger,
  ) {}

  isStopping(): boolean {
    return this.stopping;
  }

  async start(): Promise<void> {
    this.stopping = false;
    const groupId = this.consumer.getConsumerGroup();

    this.logger.info('inbox.consumer.worker.started', { groupId });

    await this.consumer.start(async (msg) => {
      const result = await this.inboxService.processRawMessage(msg.value, groupId);
      return { shouldCommitOffset: result.shouldCommitOffset };
    });
  }

  async stop(signal = 'STOP'): Promise<{ timedOut: boolean }> {
    if (this.stopping) {
      return { timedOut: false };
    }
    this.stopping = true;

    const { timedOut } = await this.consumer.stop(signal);
    await this.disconnectDb().catch(() => undefined);

    this.logger.info('inbox.consumer.worker.stopped', {
      groupId: this.consumer.getConsumerGroup(),
      signal,
      timedOut,
    });

    return { timedOut };
  }
}

async function main(): Promise<void> {
  const logger = createStructuredLogger(SERVICE_NAMES.WORKERS);
  const metrics = new MetricsRegistry();
  const kafkaConfig = loadKafkaConfig();
  const consumerConfig = loadKafkaConsumerConfig();

  const consumer = new KafkaJsConsumer(
    kafkaConfig,
    consumerConfig,
    logger,
    metrics,
  );
  const inboxService = new InboxService(
    prisma,
    consumerConfig,
    logger,
    metrics,
    [new PaymentSucceededHandler(), new PaymentRefundedHandler()],
  );
  const runner = new InboxConsumerRunner(
    consumer,
    inboxService,
    disconnectPrisma,
    logger,
  );

  const shutdown = (signal: string) => {
    void runner.stop(signal).then(({ timedOut }) => {
      process.exit(timedOut ? 1 : 0);
    });
  };

  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));

  await runner.start();
}

if (require.main === module) {
  main().catch((err) => {
    console.error('[inbox-consumer] fatal error:', err);
    process.exit(1);
  });
}
