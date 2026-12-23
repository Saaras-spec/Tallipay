import {
  loadWebhookSecretEncryptionKey,
  loadWebhookWorkerConfig,
  SERVICE_NAMES,
} from '@tallipay/config';
import { disconnectPrisma, prisma } from '@tallipay/database';
import { createStructuredLogger, type StructuredLogger } from '@tallipay/logger';
import { MetricsRegistry } from '@tallipay/observability';
import { WebhookDeliveryService } from './webhooks/webhook-delivery.service';

export class WebhookWorkerRunner {
  private stopping = false;
  private activeSweep: Promise<unknown> | null = null;
  private wakeTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(
    private readonly deliveryService: WebhookDeliveryService,
    private readonly disconnectDb: () => Promise<void>,
    private readonly logger: StructuredLogger,
    private readonly pollIntervalMs: number,
    private readonly shutdownTimeoutMs: number,
  ) {}

  isStopping(): boolean {
    return this.stopping;
  }

  async start(): Promise<void> {
    this.stopping = false;
    this.logger.info('webhook.delivery.worker.started', {
      pollIntervalMs: this.pollIntervalMs,
      shutdownTimeoutMs: this.shutdownTimeoutMs,
    });

    while (!this.stopping) {
      try {
        this.activeSweep = this.deliveryService.runOnce();
        await this.activeSweep;
      } catch (err) {
        this.logger.error('webhook.delivery.sweep_error', {
          error: err instanceof Error ? err.message : String(err),
        });
      } finally {
        this.activeSweep = null;
      }

      if (this.stopping) break;
      await new Promise<void>((resolve) => {
        this.wakeTimer = setTimeout(resolve, this.pollIntervalMs);
      });
    }
  }

  async stop(signal = 'STOP'): Promise<{ timedOut: boolean }> {
    if (this.stopping) {
      return { timedOut: false };
    }
    this.stopping = true;
    if (this.wakeTimer) {
      clearTimeout(this.wakeTimer);
      this.wakeTimer = null;
    }

    this.logger.info('webhook.delivery.worker.stopping', {
      signal,
      shutdownTimeoutMs: this.shutdownTimeoutMs,
    });

    let timedOut = false;
    if (this.activeSweep) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const res = await Promise.race([
        this.activeSweep.then(() => 'done' as const).catch(() => 'done' as const),
        new Promise<'timeout'>((resolve) => {
          timer = setTimeout(() => resolve('timeout'), this.shutdownTimeoutMs);
        }),
      ]);
      if (timer) clearTimeout(timer);
      if (res === 'timeout') {
        timedOut = true;
      }
    }

    await this.disconnectDb().catch(() => undefined);
    this.logger.info('webhook.delivery.worker.stopped', { signal, timedOut });
    return { timedOut };
  }
}

async function main(): Promise<void> {
  const logger = createStructuredLogger(SERVICE_NAMES.WORKERS);
  const metrics = new MetricsRegistry();
  const config = loadWebhookWorkerConfig();
  const encryptionKey = loadWebhookSecretEncryptionKey();

  const service = new WebhookDeliveryService(
    prisma,
    config,
    encryptionKey,
    logger,
    metrics,
  );
  const runner = new WebhookWorkerRunner(
    service,
    disconnectPrisma,
    logger,
    config.pollIntervalMs,
    config.shutdownTimeoutMs,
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
    console.error('[webhook-delivery] fatal error:', err);
    process.exit(1);
  });
}
