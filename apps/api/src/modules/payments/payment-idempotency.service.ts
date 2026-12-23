import { ConflictException, Injectable } from '@nestjs/common';
import crypto from 'node:crypto';
import { Prisma } from '@tallipay/database';
import { PrismaService } from '../../database/database.module';

export type IdempotencyAcquireResult =
  | { acquired: true; recordId: string }
  | { acquired: false; statusCode: number; body: unknown }
  | { recoverResource: true; recordId: string; resourceId: string };

function canonicalStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((v) => canonicalStringify(v)).join(',')}]`;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj)
    .filter((k) => obj[k] !== undefined)
    .sort();
  return `{${keys
    .map((k) => `${JSON.stringify(k)}:${canonicalStringify(obj[k])}`)
    .join(',')}}`;
}

export function computeRequestFingerprint(payload: unknown): string {
  return crypto
    .createHash('sha256')
    .update(canonicalStringify(payload), 'utf8')
    .digest('hex');
}

@Injectable()
export class PaymentIdempotencyService {
  private readonly defaultTtlMs = 24 * 60 * 60 * 1000;

  constructor(private readonly prisma: PrismaService) {}

  private getStaleInProgressMs(): number {
    const raw = Number(process.env.IDEMPOTENCY_STALE_MS ?? 30000);
    return Number.isFinite(raw) && raw > 0 ? raw : 30000;
  }

  private getWaitLoops(): number {
    const raw = Number(process.env.IDEMPOTENCY_WAIT_LOOPS ?? 15);
    return Number.isFinite(raw) && raw >= 0 ? raw : 15;
  }

  async acquire(
    merchantId: string,
    operation: string,
    key: string,
    requestHash: string,
  ): Promise<IdempotencyAcquireResult> {
    const expiresAt = new Date(Date.now() + this.defaultTtlMs);

    try {
      const created = await this.prisma.client.idempotencyKey.create({
        data: {
          merchantId,
          operation,
          key,
          requestHash,
          status: 'IN_PROGRESS',
          expiresAt,
        },
      });
      return { acquired: true, recordId: created.id };
    } catch (err: unknown) {
      if (
        typeof err !== 'object' ||
        err === null ||
        !('code' in err) ||
        err.code !== 'P2002'
      ) {
        throw err;
      }
    }

    const existing = await this.prisma.client.idempotencyKey.findUnique({
      where: {
        merchantId_operation_key: { merchantId, operation, key },
      },
    });

    if (!existing) {
      throw new ConflictException('Idempotency key conflict; please retry');
    }

    // Reclaim expired key atomically
    if (existing.expiresAt.getTime() <= Date.now()) {
      const reclaimed = await this.prisma.client.idempotencyKey.updateMany({
        where: { id: existing.id, expiresAt: { lte: new Date() } },
        data: {
          requestHash,
          status: 'IN_PROGRESS',
          resourceId: null,
          responseCode: null,
          responseBody: Prisma.DbNull,
          expiresAt,
        },
      });
      if (reclaimed.count === 1) {
        return { acquired: true, recordId: existing.id };
      }
    }

    if (existing.requestHash !== requestHash) {
      throw new ConflictException(
        'Idempotency-Key was already used with a different request payload',
      );
    }

    if (existing.status === 'COMPLETED') {
      return {
        acquired: false,
        statusCode: existing.responseCode ?? 201,
        body: existing.responseBody,
      };
    }

    if (existing.status === 'FAILED') {
      throw new ConflictException(
        'Previous request with this Idempotency-Key failed',
      );
    }

    // Bounded wait for an active sibling request before checking stale crash recovery
    const waitLoops = this.getWaitLoops();
    for (let i = 0; i < waitLoops; i++) {
      await new Promise((r) => setTimeout(r, 40));
      const latest = await this.prisma.client.idempotencyKey.findUnique({
        where: { id: existing.id },
      });
      if (!latest) break;
      if (latest.status === 'COMPLETED') {
        return {
          acquired: false,
          statusCode: latest.responseCode ?? 201,
          body: latest.responseBody,
        };
      }
      if (latest.status === 'FAILED') {
        throw new ConflictException(
          'Previous request with this Idempotency-Key failed',
        );
      }
    }

    // Stale IN_PROGRESS recovery: atomically claim recovery via updated_at cutoff
    const staleCutoff = new Date(Date.now() - this.getStaleInProgressMs());
    const claimed = await this.prisma.client.$queryRaw<
      Array<{ id: string; resource_id: string | null }>
    >`
      UPDATE idempotency_keys
      SET updated_at = now()
      WHERE id = ${existing.id}::uuid
        AND status = 'IN_PROGRESS'
        AND updated_at <= ${staleCutoff}
      RETURNING id, resource_id
    `;

    if (claimed.length === 1) {
      const row = claimed[0]!;
      if (row.resource_id) {
        return {
          recoverResource: true,
          recordId: row.id,
          resourceId: row.resource_id,
        };
      }
      // Crashed before any Payment was committed -> safe to take over slot
      return { acquired: true, recordId: row.id };
    }

    throw new ConflictException(
      'A request with this Idempotency-Key is currently in progress',
    );
  }

  async attachResource(
    recordId: string,
    resourceId: string,
    tx?: Prisma.TransactionClient,
  ): Promise<void> {
    const db = tx ?? this.prisma.client;
    await db.idempotencyKey.update({
      where: { id: recordId },
      data: { resourceId },
    });
  }

  async complete(
    recordId: string,
    resourceId: string,
    statusCode: number,
    responseBody: unknown,
  ): Promise<void> {
    await this.prisma.client.idempotencyKey.update({
      where: { id: recordId },
      data: {
        status: 'COMPLETED',
        resourceId,
        responseCode: statusCode,
        responseBody: responseBody as Prisma.InputJsonValue,
      },
    });
  }

  async releaseOnPreProviderError(recordId: string): Promise<void> {
    await this.prisma.client.idempotencyKey
      .delete({ where: { id: recordId } })
      .catch(() => undefined);
  }
}
