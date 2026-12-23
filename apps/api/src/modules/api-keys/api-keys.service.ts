import {
  ForbiddenException,
  Injectable,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import crypto from 'node:crypto';
import type { ApiKeyScope } from '@tallipay/shared';
import { PrismaService } from '../../database/database.module';
import { AuditService } from '../audit/audit.module';
import { sha256Hex } from '../auth/auth.service';
import { MerchantsService } from '../merchants/merchants.service';
import type { AuthenticatedPrincipal } from '../../common/types/auth-context';

const API_KEY_PATTERN = /^(tp_live_[a-f0-9]{12})_[a-f0-9]{48}$/;

export function generateApiKeyPair(): {
  rawKey: string;
  keyPrefix: string;
  keyHash: string;
} {
  const prefixHex = crypto.randomBytes(6).toString('hex'); // 12 hex chars
  const secretHex = crypto.randomBytes(24).toString('hex'); // 48 hex chars
  const keyPrefix = `tp_live_${prefixHex}`;
  const rawKey = `${keyPrefix}_${secretHex}`;
  const keyHash = sha256Hex(rawKey);
  return { rawKey, keyPrefix, keyHash };
}

@Injectable()
export class ApiKeysService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly merchantsService: MerchantsService,
    private readonly auditService: AuditService,
  ) {}

  async createApiKey(
    principal: AuthenticatedPrincipal,
    input: { name: string; scopes: ApiKeyScope[]; expiresAt?: string },
    headerMerchantId?: string,
    correlationId?: string,
  ) {
    if (principal.authType !== 'JWT') {
      throw new ForbiddenException('JWT authentication required');
    }
    const ctx = await this.merchantsService.resolveMerchantContext(
      principal,
      headerMerchantId,
      ['OWNER', 'DEVELOPER'],
    );

    const { rawKey, keyPrefix, keyHash } = generateApiKeyPair();
    const expiresAtDate = input.expiresAt ? new Date(input.expiresAt) : null;

    const record = await this.prisma.client.$transaction(async (tx) => {
      const created = await tx.apiKey.create({
        data: {
          merchantId: ctx.merchantId,
          name: input.name,
          keyPrefix,
          keyHash,
          scopes: [...new Set(input.scopes)],
          expiresAt: expiresAtDate,
        },
        select: {
          id: true,
          merchantId: true,
          name: true,
          keyPrefix: true,
          scopes: true,
          expiresAt: true,
          revokedAt: true,
          lastUsedAt: true,
          createdAt: true,
        },
      });

      await this.auditService.log(
        {
          merchantId: ctx.merchantId,
          actorUserId: principal.userId,
          action: 'api_key.created',
          entityType: 'ApiKey',
          entityId: created.id,
          correlationId,
          metadata: { keyPrefix, scopes: created.scopes },
        },
        tx,
      );

      return created;
    });

    return {
      ...record,
      // Plaintext key returned ONCE at creation; never stored or retrievable again.
      apiKey: rawKey,
    };
  }

  async listApiKeys(principal: AuthenticatedPrincipal, headerMerchantId?: string) {
    const ctx = await this.merchantsService.resolveMerchantContext(
      principal,
      headerMerchantId,
    );

    return this.prisma.client.apiKey.findMany({
      where: { merchantId: ctx.merchantId },
      select: {
        id: true,
        merchantId: true,
        name: true,
        keyPrefix: true,
        scopes: true,
        expiresAt: true,
        revokedAt: true,
        lastUsedAt: true,
        createdAt: true,
      },
      orderBy: { createdAt: 'desc' },
    });
  }

  async getApiKeyById(
    principal: AuthenticatedPrincipal,
    id: string,
    headerMerchantId?: string,
  ) {
    const ctx = await this.merchantsService.resolveMerchantContext(
      principal,
      headerMerchantId,
    );

    const key = await this.prisma.client.apiKey.findFirst({
      where: { id, merchantId: ctx.merchantId },
      select: {
        id: true,
        merchantId: true,
        name: true,
        keyPrefix: true,
        scopes: true,
        expiresAt: true,
        revokedAt: true,
        lastUsedAt: true,
        createdAt: true,
      },
    });

    if (!key) {
      throw new NotFoundException('API key not found');
    }
    return key;
  }

  async rotateApiKey(
    principal: AuthenticatedPrincipal,
    id: string,
    headerMerchantId?: string,
    correlationId?: string,
  ) {
    if (principal.authType !== 'JWT') {
      throw new ForbiddenException('JWT authentication required');
    }
    const ctx = await this.merchantsService.resolveMerchantContext(
      principal,
      headerMerchantId,
      ['OWNER', 'DEVELOPER'],
    );

    const existing = await this.prisma.client.apiKey.findFirst({
      where: { id, merchantId: ctx.merchantId },
    });
    if (!existing) {
      throw new NotFoundException('API key not found');
    }
    if (existing.revokedAt !== null) {
      throw new ForbiddenException('Cannot rotate an already revoked API key');
    }

    const { rawKey, keyPrefix, keyHash } = generateApiKeyPair();

    const created = await this.prisma.client.$transaction(async (tx) => {
      await tx.apiKey.update({
        where: { id: existing.id },
        data: { revokedAt: new Date() },
      });

      const next = await tx.apiKey.create({
        data: {
          merchantId: ctx.merchantId,
          name: existing.name,
          keyPrefix,
          keyHash,
          scopes: existing.scopes,
          expiresAt: existing.expiresAt,
        },
        select: {
          id: true,
          merchantId: true,
          name: true,
          keyPrefix: true,
          scopes: true,
          expiresAt: true,
          revokedAt: true,
          lastUsedAt: true,
          createdAt: true,
        },
      });

      await this.auditService.log(
        {
          merchantId: ctx.merchantId,
          actorUserId: principal.userId,
          action: 'api_key.rotated',
          entityType: 'ApiKey',
          entityId: next.id,
          correlationId,
          metadata: { previousKeyId: existing.id, newKeyPrefix: keyPrefix },
        },
        tx,
      );

      return next;
    });

    return {
      ...created,
      apiKey: rawKey,
    };
  }

  async revokeApiKey(
    principal: AuthenticatedPrincipal,
    id: string,
    headerMerchantId?: string,
    correlationId?: string,
  ): Promise<void> {
    if (principal.authType !== 'JWT') {
      throw new ForbiddenException('JWT authentication required');
    }
    const ctx = await this.merchantsService.resolveMerchantContext(
      principal,
      headerMerchantId,
      ['OWNER', 'DEVELOPER'],
    );

    const existing = await this.prisma.client.apiKey.findFirst({
      where: { id, merchantId: ctx.merchantId },
    });
    if (!existing) {
      throw new NotFoundException('API key not found');
    }

    if (existing.revokedAt === null) {
      await this.prisma.client.$transaction(async (tx) => {
        await tx.apiKey.update({
          where: { id: existing.id },
          data: { revokedAt: new Date() },
        });

        await this.auditService.log(
          {
            merchantId: ctx.merchantId,
            actorUserId: principal.userId,
            action: 'api_key.revoked',
            entityType: 'ApiKey',
            entityId: existing.id,
            correlationId,
            metadata: { keyPrefix: existing.keyPrefix },
          },
          tx,
        );
      });
    }
  }

  async authenticateApiKey(rawKey: string) {
    const match = API_KEY_PATTERN.exec(rawKey);
    if (!match) {
      throw new UnauthorizedException('Invalid API key');
    }

    const keyPrefix = match[1]!;
    const record = await this.prisma.client.apiKey.findUnique({
      where: { keyPrefix },
      include: {
        merchant: { select: { id: true, status: true } },
      },
    });

    if (!record) {
      throw new UnauthorizedException('Invalid API key');
    }

    const presentedBuf = Buffer.from(sha256Hex(rawKey), 'hex');
    const storedBuf = Buffer.from(record.keyHash, 'hex');
    if (
      presentedBuf.length !== storedBuf.length ||
      !crypto.timingSafeEqual(presentedBuf, storedBuf)
    ) {
      throw new UnauthorizedException('Invalid API key');
    }

    if (record.revokedAt !== null) {
      throw new UnauthorizedException('API key has been revoked');
    }

    if (record.expiresAt !== null && record.expiresAt.getTime() <= Date.now()) {
      throw new UnauthorizedException('API key has expired');
    }

    if (record.merchant.status !== 'ACTIVE') {
      throw new ForbiddenException('Merchant account is not active');
    }

    await this.prisma.client.apiKey.update({
      where: { id: record.id },
      data: { lastUsedAt: new Date() },
    });

    return {
      authType: 'API_KEY' as const,
      apiKeyId: record.id,
      merchantId: record.merchantId,
      scopes: record.scopes,
    };
  }
}
