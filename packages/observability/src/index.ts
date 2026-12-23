import type { LogContext } from '@tallipay/logger';

export const CORRELATION_ID_HEADER = 'x-correlation-id';

/**
 * Extracts correlation context. OpenTelemetry & Prometheus metrics are added in Phase 16.
 */
export function buildCorrelationContext(correlationId: string, service: string): LogContext {
  return { correlationId, service };
}
