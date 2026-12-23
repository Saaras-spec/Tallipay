export const SERVICE_NAMES = {
  API: 'tallipay-api',
  WORKERS: 'tallipay-workers',
  WEB: 'tallipay-web',
  FRAUD_ML: 'tallipay-fraud-ml',
} as const;

export type ServiceName = (typeof SERVICE_NAMES)[keyof typeof SERVICE_NAMES];

export interface BaseRuntimeConfig {
  nodeEnv: string;
  logLevel: string;
}

export interface AuthConfig {
  jwtAccessSecret: string;
  jwtAccessTtlSeconds: number;
  jwtRefreshTtlSeconds: number;
  jwtIssuer: string;
  jwtAudience: string;
}

export interface KafkaConfig {
  brokers: string[];
  clientId: string;
  connectionTimeoutMs: number;
  requestTimeoutMs: number;
}

export interface OutboxWorkerConfig {
  pollIntervalMs: number;
  batchSize: number;
  leaseMs: number;
  maxRetries: number;
  baseRetryMs: number;
  maxRetryMs: number;
}

export interface KafkaConsumerConfig {
  groupId: string;
  topics: string[];
  sessionTimeoutMs: number;
  heartbeatIntervalMs: number;
  maxRetries: number;
  maxTotalAttempts: number;
  baseRetryMs: number;
  maxRetryMs: number;
  shutdownTimeoutMs: number;
}

export function loadBaseRuntimeConfig(
  env: Record<string, string | undefined> = {},
): BaseRuntimeConfig {
  return {
    nodeEnv: env.NODE_ENV ?? 'development',
    logLevel: env.LOG_LEVEL ?? 'info',
  };
}

export function loadAuthConfig(
  env: Record<string, string | undefined> = process.env,
): AuthConfig {
  const jwtAccessSecret = env.JWT_ACCESS_SECRET;
  if (!jwtAccessSecret || jwtAccessSecret.length < 32) {
    throw new Error('JWT_ACCESS_SECRET must be set and at least 32 characters long');
  }

  return {
    jwtAccessSecret,
    jwtAccessTtlSeconds: Number(env.JWT_ACCESS_TTL_SECONDS ?? 900),
    jwtRefreshTtlSeconds: Number(env.JWT_REFRESH_TTL_SECONDS ?? 604800),
    jwtIssuer: env.JWT_ISSUER ?? 'tallipay-api',
    jwtAudience: env.JWT_AUDIENCE ?? 'tallipay-clients',
  };
}

export function loadKafkaConfig(
  env: Record<string, string | undefined> = process.env,
): KafkaConfig {
  const rawBrokers = env.KAFKA_BROKERS ?? 'localhost:9092';
  const brokers = rawBrokers
    .split(',')
    .map((b) => b.trim())
    .filter((b) => b.length > 0);

  if (brokers.length === 0) {
    throw new Error('KAFKA_BROKERS must contain at least one broker');
  }

  return {
    brokers,
    clientId: env.KAFKA_CLIENT_ID ?? SERVICE_NAMES.WORKERS,
    connectionTimeoutMs: Number(env.KAFKA_CONNECTION_TIMEOUT_MS ?? 5000),
    requestTimeoutMs: Number(env.KAFKA_REQUEST_TIMEOUT_MS ?? 10000),
  };
}

export function loadOutboxWorkerConfig(
  env: Record<string, string | undefined> = process.env,
): OutboxWorkerConfig {
  return {
    pollIntervalMs: Number(env.OUTBOX_POLL_INTERVAL_MS ?? 1000),
    batchSize: Number(env.OUTBOX_BATCH_SIZE ?? 25),
    leaseMs: Number(env.OUTBOX_LEASE_MS ?? 30000),
    maxRetries: Number(env.OUTBOX_MAX_RETRIES ?? 5),
    baseRetryMs: Number(env.OUTBOX_BASE_RETRY_MS ?? 1000),
    maxRetryMs: Number(env.OUTBOX_MAX_RETRY_MS ?? 60000),
  };
}

export function loadKafkaConsumerConfig(
  env: Record<string, string | undefined> = process.env,
): KafkaConsumerConfig {
  const rawTopics = env.KAFKA_CONSUMER_TOPICS ?? 'payment.succeeded,payment.refunded';
  const topics = rawTopics
    .split(',')
    .map((t) => t.trim())
    .filter((t) => t.length > 0);

  if (topics.length === 0) {
    throw new Error('KAFKA_CONSUMER_TOPICS must contain at least one topic');
  }

  const groupId = (env.KAFKA_CONSUMER_GROUP_ID ?? 'tallipay-payment-events-consumer').trim();
  if (!groupId) {
    throw new Error('KAFKA_CONSUMER_GROUP_ID must not be empty');
  }

  return {
    groupId,
    topics,
    sessionTimeoutMs: Number(env.KAFKA_CONSUMER_SESSION_TIMEOUT_MS ?? 30000),
    heartbeatIntervalMs: Number(env.KAFKA_CONSUMER_HEARTBEAT_INTERVAL_MS ?? 3000),
    maxRetries: Number(env.INBOX_MAX_RETRIES ?? 3),
    maxTotalAttempts: Number(env.INBOX_MAX_TOTAL_ATTEMPTS ?? 6),
    baseRetryMs: Number(env.INBOX_BASE_RETRY_MS ?? 100),
    maxRetryMs: Number(env.INBOX_MAX_RETRY_MS ?? 2000),
    shutdownTimeoutMs: Number(env.INBOX_SHUTDOWN_TIMEOUT_MS ?? 10000),
  };
}
