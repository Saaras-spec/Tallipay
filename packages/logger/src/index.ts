import type { BaseRuntimeConfig } from '@tallipay/config';

export interface LogContext {
  correlationId?: string;
  traceId?: string;
  service?: string;
  [key: string]: unknown;
}

const REDACTED_KEYS = new Set([
  'password',
  'passwordhash',
  'token',
  'refreshtoken',
  'accesstoken',
  'secret',
  'apikey',
  'authorization',
  'x-api-key',
]);

function scrub(value: unknown): unknown {
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(scrub);
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    out[k] = REDACTED_KEYS.has(k.toLowerCase()) ? '[REDACTED]' : scrub(v);
  }
  return out;
}

export function createLoggerConfig(config: BaseRuntimeConfig) {
  return {
    level: config.logLevel,
    env: config.nodeEnv,
  };
}

export interface StructuredLogger {
  info(event: string, fields?: LogContext): void;
  warn(event: string, fields?: LogContext): void;
  error(event: string, fields?: LogContext): void;
}

export function createStructuredLogger(
  service: string,
  silent = false,
): StructuredLogger {
  const emit = (
    level: 'info' | 'warn' | 'error',
    event: string,
    fields?: LogContext,
  ) => {
    if (silent) return;
    const entry = {
      ts: new Date().toISOString(),
      level,
      service,
      event,
      ...(fields ? (scrub(fields) as Record<string, unknown>) : {}),
    };
    const line = JSON.stringify(entry);
    if (level === 'error') console.error(line);
    else if (level === 'warn') console.warn(line);
    else console.log(line);
  };

  return {
    info: (event, fields) => emit('info', event, fields),
    warn: (event, fields) => emit('warn', event, fields),
    error: (event, fields) => emit('error', event, fields),
  };
}
