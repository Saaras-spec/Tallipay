import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { loadWebhookSecretEncryptionKey } from '@tallipay/config';
import type { Prisma, WebhookDeliveryStatus } from '@tallipay/database';
import {
  encryptWebhookSecret,
  generateWebhookSecret,
  SsrfValidationError,
  validateWebhookUrlSyntax,
  type WebhookEventType,
} from '@tallipay/shared';
import type { AuthenticatedPrincipal } from '../../common/types/auth-context';
import { PrismaService } from '../../database/database.module';
import { AuditService } from '../audit/audit.module';
import { MerchantsService } from '../merchants/merchants.service';

export interface SerializedWebhookEndpoint {
  id: string;
  merchantId: string;
  url: string;
  secretVersion: number;
  previousSecretExpiresAt: string | null;
  subscribedEvents: string[];
  isActive: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface SerializedWebhookDelivery {
  id: string;
  endpointId: string;
  merchantId: string;
  outboxEventId: string;
  eventType: string;
  secretVersion: number | null;
  status: WebhookDeliveryStatus;
  attemptCount: number;
  attemptHistory: unknown;
  lastHttpStatus: number | null;
  lastError: string | null;
  lastResponseBody: string | null;
  lastAttemptAt: string | null;
  nextRetryAt: string | null;
  deliveredAt: string | null;
  correlationId: string | null;
  createdAt: string;
  updatedAt: string;
}

function serializeEndpoint(ep: {
  id: string;
  merchantId: string;
  url: string;
  secretVersion: number;
  previousSecretExpiresAt: Date | null;
  subscribedEvents: string[];
  isActive: boolean;
  createdAt: Date;
  updatedAt: Date;
}): SerializedWebhookEndpoint {
  return {
    id: ep.id,
    merchantId: ep.merchantId,
    url: ep.url,
    secretVersion: ep.secretVersion,
    previousSecretExpiresAt: ep.previousSecretExpiresAt?.toISOString() ?? null,
    subscribedEvents: ep.subscribedEvents,
    isActive: ep.isActive,
    createdAt: ep.createdAt.toISOString(),
    updatedAt: ep.updatedAt.toISOString(),
  };
}

function serializeDelivery(d: {
  id: string;
  endpointId: string;
  merchantId: string;
  outboxEventId: string;
  eventType: string;
  secretVersion: number | null;
  status: WebhookDeliveryStatus;
  attemptCount: number;
  attemptHistory: unknown;
  lastHttpStatus: number | null;
  lastError: string | null;
  lastResponseBody: string | null;
  lastAttemptAt: Date | null;
  nextRetryAt: Date | null;
  deliveredAt: Date | null;
  correlationId: string | null;
  createdAt: Date;
  updatedAt: Date;
}): SerializedWebhookDelivery {
  return {
    id: d.id,
    endpointId: d.endpointId,
    merchantId: d.merchantId,
    outboxEventId: d.outboxEventId,
    eventType: d.eventType,
    secretVersion: d.secretVersion,
    status: d.status,
    attemptCount: d.attemptCount,
    attemptHistory: d.attemptHistory,
    lastHttpStatus: d.lastHttpStatus,
    lastError: d.lastError,
    lastResponseBody: d.lastResponseBody,
    lastAttemptAt: d.lastAttemptAt?.toISOString() ?? null,
    nextRetryAt: d.nextRetryAt?.toISOString() ?? null,
    deliveredAt: d.deliveredAt?.toISOString() ?? null,
    correlationId: d.correlationId,
    createdAt: d.createdAt.toISOString(),
    updatedAt: d.updatedAt.toISOString(),
  };
}

@Injectable()
export class WebhooksService {
  private readonly encryptionKey: Buffer;
  private readonly isProduction: boolean;
  private readonly allowPrivateNetworkForTest: boolean;

  constructor(
    private readonly prisma: PrismaService,
    private readonly merchantsService: MerchantsService,
    private readonly auditService: AuditService,
  ) {
    this.encryptionKey = loadWebhookSecretEncryptionKey();
    this.isProduction = (process.env.NODE_ENV ?? 'development') === 'production';
    this.allowPrivateNetworkForTest =
      process.env.WEBHOOK_ALLOW_PRIVATE_NETWORK_FOR_TEST === 'true';
  }

  private validateTargetUrl(url: string): void {
    try {
      validateWebhookUrlSyntax(url, {
        requireHttps: this.isProduction,
        allowPrivateNetworkForTest: this.allowPrivateNetworkForTest,
      });
    } catch (err) {
      if (err instanceof SsrfValidationError) {
        throw new BadRequestException(err.message);
      }
      throw err;
    }
  }

  async registerEndpoint(
    principal: AuthenticatedPrincipal,
    input: { url: string; subscribedEvents: WebhookEventType[] },
    headerMerchantId?: string,
    correlationId?: string,
  ): Promise<SerializedWebhookEndpoint & { secret: string }> {
    const ctx = await this.merchantsService.resolveMerchantContext(
      principal,
      headerMerchantId,
      ['OWNER', 'DEVELOPER'],
    );
    this.validateTargetUrl(input.url);

    const plaintextSecret = generateWebhookSecret();
    const secretEncrypted = encryptWebhookSecret(
      plaintextSecret,
      this.encryptionKey,
    );

    const created = await this.prisma.client.$transaction(async (tx) => {
      const ep = await tx.webhookEndpoint.create({
        data: {
          merchantId: ctx.merchantId,
          url: input.url,
          secretEncrypted,
          secretVersion: 1,
          subscribedEvents: input.subscribedEvents,
          isActive: true,
        },
      });

      await this.auditService.log(
        {
          merchantId: ctx.merchantId,
          actorUserId: principal.authType === 'JWT' ? principal.userId : null,
          action: 'webhook.endpoint.created',
          entityType: 'WebhookEndpoint',
          entityId: ep.id,
          correlationId,
          metadata: {
            url: ep.url,
            subscribedEvents: ep.subscribedEvents,
            secretVersion: ep.secretVersion,
          },
        },
        tx,
      );

      return ep;
    });

    return {
      ...serializeEndpoint(created),
      secret: plaintextSecret,
    };
  }

  async listEndpoints(
    principal: AuthenticatedPrincipal,
    query: { isActive?: boolean; page: number; limit: number },
    headerMerchantId?: string,
  ) {
    const ctx = await this.merchantsService.resolveMerchantContext(
      principal,
      headerMerchantId,
    );

    const where: Prisma.WebhookEndpointWhereInput = {
      merchantId: ctx.merchantId,
      ...(query.isActive !== undefined ? { isActive: query.isActive } : {}),
    };

    const [items, total] = await Promise.all([
      this.prisma.client.webhookEndpoint.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        skip: (query.page - 1) * query.limit,
        take: query.limit,
      }),
      this.prisma.client.webhookEndpoint.count({ where }),
    ]);

    return {
      items: items.map(serializeEndpoint),
      page: query.page,
      limit: query.limit,
      total,
    };
  }

  async getEndpoint(
    principal: AuthenticatedPrincipal,
    endpointId: string,
    headerMerchantId?: string,
  ): Promise<SerializedWebhookEndpoint> {
    const ctx = await this.merchantsService.resolveMerchantContext(
      principal,
      headerMerchantId,
    );

    const ep = await this.prisma.client.webhookEndpoint.findFirst({
      where: { id: endpointId, merchantId: ctx.merchantId },
    });
    if (!ep) {
      throw new NotFoundException('Webhook endpoint not found');
    }

    return serializeEndpoint(ep);
  }

  async updateEndpoint(
    principal: AuthenticatedPrincipal,
    endpointId: string,
    input: {
      url?: string;
      subscribedEvents?: WebhookEventType[];
      isActive?: boolean;
    },
    headerMerchantId?: string,
    correlationId?: string,
  ): Promise<SerializedWebhookEndpoint> {
    const ctx = await this.merchantsService.resolveMerchantContext(
      principal,
      headerMerchantId,
      ['OWNER', 'DEVELOPER'],
    );

    if (input.url !== undefined) {
      this.validateTargetUrl(input.url);
    }

    const updated = await this.prisma.client.$transaction(async (tx) => {
      const existing = await tx.webhookEndpoint.findFirst({
        where: { id: endpointId, merchantId: ctx.merchantId },
      });
      if (!existing) {
        throw new NotFoundException('Webhook endpoint not found');
      }

      const ep = await tx.webhookEndpoint.update({
        where: { id: existing.id },
        data: {
          ...(input.url !== undefined ? { url: input.url } : {}),
          ...(input.subscribedEvents !== undefined
            ? { subscribedEvents: input.subscribedEvents }
            : {}),
          ...(input.isActive !== undefined ? { isActive: input.isActive } : {}),
        },
      });

      await this.auditService.log(
        {
          merchantId: ctx.merchantId,
          actorUserId: principal.authType === 'JWT' ? principal.userId : null,
          action:
            input.isActive === false
              ? 'webhook.endpoint.disabled'
              : input.isActive === true && !existing.isActive
                ? 'webhook.endpoint.enabled'
                : 'webhook.endpoint.updated',
          entityType: 'WebhookEndpoint',
          entityId: ep.id,
          correlationId,
          metadata: {
            url: ep.url,
            subscribedEvents: ep.subscribedEvents,
            isActive: ep.isActive,
          },
        },
        tx,
      );

      return ep;
    });

    return serializeEndpoint(updated);
  }

  async deleteEndpoint(
    principal: AuthenticatedPrincipal,
    endpointId: string,
    headerMerchantId?: string,
    correlationId?: string,
  ): Promise<{ id: string; deleted: boolean; isActive: boolean }> {
    const ctx = await this.merchantsService.resolveMerchantContext(
      principal,
      headerMerchantId,
      ['OWNER', 'DEVELOPER'],
    );

    return this.prisma.client.$transaction(async (tx) => {
      const existing = await tx.webhookEndpoint.findFirst({
        where: { id: endpointId, merchantId: ctx.merchantId },
      });
      if (!existing) {
        throw new NotFoundException('Webhook endpoint not found');
      }

      const deliveryCount = await tx.webhookDelivery.count({
        where: { endpointId: existing.id, merchantId: ctx.merchantId },
      });

      if (deliveryCount === 0) {
        await tx.webhookEndpoint.delete({ where: { id: existing.id } });
        await this.auditService.log(
          {
            merchantId: ctx.merchantId,
            actorUserId: principal.authType === 'JWT' ? principal.userId : null,
            action: 'webhook.endpoint.deleted',
            entityType: 'WebhookEndpoint',
            entityId: existing.id,
            correlationId,
            metadata: { url: existing.url },
          },
          tx,
        );
        return { id: existing.id, deleted: true, isActive: false };
      }

      await tx.webhookEndpoint.update({
        where: { id: existing.id },
        data: { isActive: false },
      });
      await this.auditService.log(
        {
          merchantId: ctx.merchantId,
          actorUserId: principal.authType === 'JWT' ? principal.userId : null,
          action: 'webhook.endpoint.deactivated',
          entityType: 'WebhookEndpoint',
          entityId: existing.id,
          correlationId,
          metadata: { url: existing.url, preservedDeliveries: deliveryCount },
        },
        tx,
      );
      return { id: existing.id, deleted: false, isActive: false };
    });
  }

  async rotateSecret(
    principal: AuthenticatedPrincipal,
    endpointId: string,
    input: { gracePeriodSeconds: number },
    headerMerchantId?: string,
    correlationId?: string,
  ): Promise<SerializedWebhookEndpoint & { secret: string }> {
    const ctx = await this.merchantsService.resolveMerchantContext(
      principal,
      headerMerchantId,
      ['OWNER', 'DEVELOPER'],
    );

    const newPlaintext = generateWebhookSecret();
    const newEncrypted = encryptWebhookSecret(newPlaintext, this.encryptionKey);
    const previousExpiresAt =
      input.gracePeriodSeconds > 0
        ? new Date(Date.now() + input.gracePeriodSeconds * 1000)
        : null;

    const updated = await this.prisma.client.$transaction(async (tx) => {
      const locked = await tx.$queryRaw<
        Array<{ id: string; secret_encrypted: string; secret_version: number }>
      >`
        SELECT id, secret_encrypted, secret_version
        FROM webhook_endpoints
        WHERE id = ${endpointId}::uuid
          AND merchant_id = ${ctx.merchantId}::uuid
        FOR UPDATE
      `;
      const existing = locked[0];
      if (!existing) {
        throw new NotFoundException('Webhook endpoint not found');
      }

      const ep = await tx.webhookEndpoint.update({
        where: { id: existing.id },
        data: {
          secretEncrypted: newEncrypted,
          secretVersion: existing.secret_version + 1,
          previousSecretEncrypted:
            input.gracePeriodSeconds > 0 ? existing.secret_encrypted : null,
          previousSecretExpiresAt: previousExpiresAt,
        },
      });

      await this.auditService.log(
        {
          merchantId: ctx.merchantId,
          actorUserId: principal.authType === 'JWT' ? principal.userId : null,
          action: 'webhook.endpoint.secret_rotated',
          entityType: 'WebhookEndpoint',
          entityId: ep.id,
          correlationId,
          metadata: {
            secretVersion: ep.secretVersion,
            gracePeriodSeconds: input.gracePeriodSeconds,
          },
        },
        tx,
      );

      return ep;
    });

    return {
      ...serializeEndpoint(updated),
      secret: newPlaintext,
    };
  }

  async listDeliveries(
    principal: AuthenticatedPrincipal,
    query: {
      endpointId?: string;
      eventType?: WebhookEventType;
      status?: WebhookDeliveryStatus;
      page: number;
      limit: number;
    },
    headerMerchantId?: string,
  ) {
    const ctx = await this.merchantsService.resolveMerchantContext(
      principal,
      headerMerchantId,
    );

    const where: Prisma.WebhookDeliveryWhereInput = {
      merchantId: ctx.merchantId,
      ...(query.endpointId ? { endpointId: query.endpointId } : {}),
      ...(query.eventType ? { eventType: query.eventType } : {}),
      ...(query.status ? { status: query.status } : {}),
    };

    const [items, total] = await Promise.all([
      this.prisma.client.webhookDelivery.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        skip: (query.page - 1) * query.limit,
        take: query.limit,
      }),
      this.prisma.client.webhookDelivery.count({ where }),
    ]);

    return {
      items: items.map(serializeDelivery),
      page: query.page,
      limit: query.limit,
      total,
    };
  }

  async getDelivery(
    principal: AuthenticatedPrincipal,
    deliveryId: string,
    headerMerchantId?: string,
  ): Promise<SerializedWebhookDelivery> {
    const ctx = await this.merchantsService.resolveMerchantContext(
      principal,
      headerMerchantId,
    );

    const delivery = await this.prisma.client.webhookDelivery.findFirst({
      where: { id: deliveryId, merchantId: ctx.merchantId },
    });
    if (!delivery) {
      throw new NotFoundException('Webhook delivery not found');
    }

    return serializeDelivery(delivery);
  }

  async redeliver(
    principal: AuthenticatedPrincipal,
    deliveryId: string,
    headerMerchantId?: string,
    correlationId?: string,
  ): Promise<SerializedWebhookDelivery> {
    const ctx = await this.merchantsService.resolveMerchantContext(
      principal,
      headerMerchantId,
      ['OWNER', 'DEVELOPER'],
    );

    const updated = await this.prisma.client.$transaction(async (tx) => {
      const locked = await tx.$queryRaw<
        Array<{ id: string; endpoint_id: string; status: string }>
      >`
        SELECT id, endpoint_id, status::text AS status
        FROM webhook_deliveries
        WHERE id = ${deliveryId}::uuid
          AND merchant_id = ${ctx.merchantId}::uuid
        FOR UPDATE
      `;

      const row = locked[0];
      if (!row) {
        throw new NotFoundException('Webhook delivery not found');
      }

      if (row.status === 'PENDING' || row.status === 'PROCESSING') {
        throw new ConflictException(
          `Webhook delivery is already ${row.status} and cannot be manually redelivered concurrently`,
        );
      }
      if (row.status === 'SUCCEEDED' || row.status === 'DELIVERED') {
        throw new ConflictException(
          `Webhook delivery already succeeded (${row.status}) and cannot be manually redelivered`,
        );
      }

      const endpoint = await tx.webhookEndpoint.findFirst({
        where: { id: row.endpoint_id, merchantId: ctx.merchantId },
        select: { isActive: true, secretVersion: true, secretEncrypted: true },
      });
      if (!endpoint || !endpoint.isActive) {
        throw new BadRequestException(
          'Cannot redeliver to an inactive webhook endpoint',
        );
      }

      const res = await tx.webhookDelivery.update({
        where: { id: row.id },
        data: {
          status: 'PENDING',
          secretVersion: endpoint.secretVersion,
          signingSecretEncrypted: endpoint.secretEncrypted,
          nextRetryAt: new Date(),
          claimedBy: null,
          leaseToken: null,
          claimedAt: null,
          leaseExpiresAt: null,
        },
      });

      await this.auditService.log(
        {
          merchantId: ctx.merchantId,
          actorUserId: principal.authType === 'JWT' ? principal.userId : null,
          action: 'webhook.delivery.manual_redeliver_requested',
          entityType: 'WebhookDelivery',
          entityId: res.id,
          correlationId,
          metadata: {
            previousStatus: row.status,
            attemptCount: res.attemptCount,
          },
        },
        tx,
      );

      return res;
    });

    return serializeDelivery(updated);
  }
}
