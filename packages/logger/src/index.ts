import type { BaseRuntimeConfig } from '@tallipay/config';

export interface LogContext {
  correlationId?: string;
  traceId?: string;
  service?: string;
  [key: string]: unknown;
}

/**
 * Placeholder logger interface for Phase 2 foundation.
 * Full Pino JSON logging with redaction is wired in Phase 16.
 */
export function createLoggerConfig(config: BaseRuntimeConfig) {
  return {
    level: config.logLevel,
    env: config.nodeEnv,
  };
}
