import { Global, Injectable, Module } from '@nestjs/common';
import type { Prisma } from '@tallipay/database';
import { PrismaService } from '../../database/database.module';

const SENSITIVE_KEYS = new Set([
  'password',
  'passwordhash',
  'token',
  'refreshtoken',
  'accesstoken',
  'secret',
  'secretencrypted',
  'previoussecretencrypted',
  'signingsecretencrypted',
  'apikey',
  'keyhash',
  'authorization',
  'x-api-key',
]);

export function scrubSensitiveMetadata(value: unknown): unknown {
  if (value === null || value === undefined) return value;
  if (Array.isArray(value)) {
    return value.map((item) => scrubSensitiveMetadata(item));
  }
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (SENSITIVE_KEYS.has(k.toLowerCase())) {
        out[k] = '[REDACTED]';
      } else {
        out[k] = scrubSensitiveMetadata(v);
      }
    }
    return out;
  }
  return value;
}

export interface RecordAuditInput {
  merchantId?: string | null;
  actorUserId?: string | null;
  action: string;
  entityType: string;
  entityId?: string | null;
  correlationId?: string | null;
  metadata?: Record<string, unknown>;
}

@Injectable()
export class AuditService {
  constructor(private readonly prisma: PrismaService) {}

  async log(
    input: RecordAuditInput,
    tx?: Prisma.TransactionClient,
  ): Promise<void> {
    const db = tx ?? this.prisma.client;
    const sanitized = input.metadata
      ? (scrubSensitiveMetadata(input.metadata) as Prisma.InputJsonValue)
      : undefined;

    await db.auditLog.create({
      data: {
        merchantId: input.merchantId ?? null,
        actorUserId: input.actorUserId ?? null,
        action: input.action,
        entityType: input.entityType,
        entityId: input.entityId ?? null,
        correlationId: input.correlationId ?? null,
        ...(sanitized !== undefined ? { metadata: sanitized } : {}),
      },
    });
  }
}

@Global()
@Module({
  providers: [AuditService],
  exports: [AuditService],
})
export class AuditModule {}
