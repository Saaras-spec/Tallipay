import {
  loadKafkaConfig,
  loadOutboxWorkerConfig,
  SERVICE_NAMES,
} from '@tallipay/config';
import { disconnectPrisma, prisma } from '@tallipay/database';
import { createStructuredLogger } from '@tallipay/logger';
import { MetricsRegistry } from '@tallipay/observability';
import { KafkaJsProducer } from './kafka/kafka-producer';
import { OutboxPublisherService } from './outbox/outbox-publisher.service';
import { REQUIRED_KAFKA_TOPICS } from './topics';

async function main(): Promise<void> {
  const kafkaConfig = loadKafkaConfig(process.env);
  const workerConfig = loadOutboxWorkerConfig(process.env);
  const logger = createStructuredLogger(SERVICE_NAMES.WORKERS);
  const metrics = new MetricsRegistry();

  const producer = new KafkaJsProducer(kafkaConfig, logger, metrics);
  const service = new OutboxPublisherService(
    prisma,
    producer,
    workerConfig,
    logger,
    metrics,
  );

  let stopping = false;
  const shutdown = async (signal: string) => {
    if (stopping) return;
    stopping = true;
    logger.info('outbox.worker.shutting_down', { signal, workerId: service.workerId });
    await producer.disconnect();
    await disconnectPrisma();
  };

  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));

  await producer.connect();
  await producer.ensureTopics(REQUIRED_KAFKA_TOPICS);
  logger.info('outbox.worker.started', {
    workerId: service.workerId,
    pollIntervalMs: workerConfig.pollIntervalMs,
    batchSize: workerConfig.batchSize,
    leaseMs: workerConfig.leaseMs,
  });

  while (!stopping) {
    try {
      await service.runOnce();
    } catch (err) {
      logger.error('outbox.worker.sweep_error', {
        workerId: service.workerId,
        error: err instanceof Error ? err.message : String(err),
      });
    }
    if (!stopping) {
      await new Promise((r) => setTimeout(r, workerConfig.pollIntervalMs));
    }
  }
}

if (require.main === module) {
  main().catch(async (err) => {
    console.error('Fatal outbox worker error:', err);
    await disconnectPrisma();
    process.exit(1);
  });
}
