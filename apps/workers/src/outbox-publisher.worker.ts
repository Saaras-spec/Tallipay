import {
  loadKafkaConfig,
  loadOutboxWorkerConfig,
  SERVICE_NAMES,
} from '@tallipay/config';
import { disconnectPrisma, prisma } from '@tallipay/database';
import { createStructuredLogger, type StructuredLogger } from '@tallipay/logger';
import { MetricsRegistry } from '@tallipay/observability';
import { KafkaJsProducer, type EventPublisher } from './kafka/kafka-producer';
import { OutboxPublisherService } from './outbox/outbox-publisher.service';
import { REQUIRED_KAFKA_TOPICS } from './topics';

export class OutboxWorkerRunner {
  private stopping = false;
  private activeSweep: Promise<unknown> | null = null;
  private stopPromise: Promise<void> | null = null;
  private loopDoneResolve?: () => void;

  constructor(
    private readonly service: OutboxPublisherService,
    private readonly publisher: EventPublisher,
    private readonly disconnectDb: () => Promise<void>,
    private readonly logger: StructuredLogger,
    private readonly pollIntervalMs: number,
    private readonly shutdownTimeoutMs = 10000,
  ) {}

  isStopping(): boolean {
    return this.stopping;
  }

  async start(): Promise<void> {
    await this.publisher.connect();
    await this.publisher.ensureTopics(REQUIRED_KAFKA_TOPICS);
    this.logger.info('outbox.worker.started', {
      workerId: this.service.workerId,
      pollIntervalMs: this.pollIntervalMs,
    });

    const loopDone = new Promise<void>((resolve) => {
      this.loopDoneResolve = resolve;
    });

    try {
      while (!this.stopping) {
        try {
          this.activeSweep = this.service.runOnce();
          await this.activeSweep;
        } catch (err) {
          this.logger.error('outbox.worker.sweep_error', {
            workerId: this.service.workerId,
            error: err instanceof Error ? err.message : String(err),
          });
        } finally {
          this.activeSweep = null;
        }

        if (!this.stopping) {
          await new Promise((r) => setTimeout(r, this.pollIntervalMs));
        }
      }
    } finally {
      this.loopDoneResolve?.();
    }

    await loopDone;
  }

  async stop(signal: string): Promise<{ timedOut: boolean }> {
    if (this.stopPromise) {
      await this.stopPromise;
      return { timedOut: false };
    }

    this.stopping = true;
    this.logger.info('outbox.worker.shutting_down', {
      signal,
      workerId: this.service.workerId,
      shutdownTimeoutMs: this.shutdownTimeoutMs,
    });

    let timedOut = false;
    this.stopPromise = (async () => {
      if (this.activeSweep) {
        const timeout = new Promise<'TIMEOUT'>((resolve) =>
          setTimeout(() => resolve('TIMEOUT'), this.shutdownTimeoutMs),
        );
        const result = await Promise.race([
          this.activeSweep.then(() => 'DONE' as const).catch(() => 'DONE' as const),
          timeout,
        ]);
        if (result === 'TIMEOUT') {
          timedOut = true;
          this.logger.warn('outbox.worker.shutdown_timeout', {
            workerId: this.service.workerId,
          });
        }
      }

      await this.publisher.disconnect().catch(() => undefined);
      await this.disconnectDb().catch(() => undefined);
      this.logger.info('outbox.worker.stopped', {
        workerId: this.service.workerId,
        timedOut,
      });
    })();

    await this.stopPromise;
    return { timedOut };
  }
}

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
  const runner = new OutboxWorkerRunner(
    service,
    producer,
    disconnectPrisma,
    logger,
    workerConfig.pollIntervalMs,
  );

  process.on('SIGINT', () => void runner.stop('SIGINT'));
  process.on('SIGTERM', () => void runner.stop('SIGTERM'));

  await runner.start();
}

if (require.main === module) {
  main().catch(async (err) => {
    console.error('Fatal outbox worker error:', err);
    await disconnectPrisma();
    process.exit(1);
  });
}
