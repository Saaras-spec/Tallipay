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
