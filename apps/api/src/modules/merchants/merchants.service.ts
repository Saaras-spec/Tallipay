import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import type { MerchantStatus, MerchantUserRole } from '@tallipay/database';
import type { SupportedCurrency } from '@tallipay/shared';
import { PrismaService } from '../../database/database.module';
import { AuditService } from '../audit/audit.module';
import type { AuthenticatedPrincipal } from '../../common/types/auth-context';

export interface ResolvedMerchantContext {
  merchantId: string;
  isApiKey: boolean;
  membershipRole?: MerchantUserRole;
}

@Injectable()
export class MerchantsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly auditService: AuditService,
  ) {}

  async resolveMerchantContext(
    principal: AuthenticatedPrincipal,
    headerMerchantId?: string,
    allowedMerchantRoles?: MerchantUserRole[],
  ): Promise<ResolvedMerchantContext> {
    if (principal.authType === 'API_KEY') {
      if (headerMerchantId && headerMerchantId !== principal.merchantId) {
        throw new ForbiddenException('Cross-merchant access denied');
      }
      return { merchantId: principal.merchantId, isApiKey: true };
    }

    const memberships = await this.prisma.client.merchantUser.findMany({
      where: { userId: principal.userId },
    });

    if (memberships.length === 0) {
      throw new ForbiddenException('User is not associated with any merchant');
    }

    let selected = memberships[0]!;
    if (headerMerchantId) {
      const match = memberships.find((m) => m.merchantId === headerMerchantId);
      if (!match) {
        throw new ForbiddenException('Cross-merchant access denied');
      }
      selected = match;
    } else if (memberships.length > 1) {
      throw new BadRequestException(
        'Multiple merchant memberships found; provide x-merchant-id header',
      );
    }

    if (allowedMerchantRoles && !allowedMerchantRoles.includes(selected.role)) {
      throw new ForbiddenException('Insufficient merchant membership permissions');
    }

    return {
      merchantId: selected.merchantId,
      isApiKey: false,
      membershipRole: selected.role,
    };
  }

  async registerMerchant(
    principal: AuthenticatedPrincipal,
    input: {
      name: string;
      slug: string;
      contactEmail: string;
      defaultCurrency: SupportedCurrency;
    },
    correlationId?: string,
  ) {
    if (principal.authType !== 'JWT') {
      throw new ForbiddenException('JWT authentication required');
    }

    try {
      return await this.prisma.client.$transaction(async (tx) => {
        const merchant = await tx.merchant.create({
          data: {
            name: input.name,
            slug: input.slug,
            contactEmail: input.contactEmail,
            status: 'PENDING_REVIEW',
            defaultCurrency: input.defaultCurrency,
          },
        });

        await tx.merchantUser.create({
          data: {
            merchantId: merchant.id,
            userId: principal.userId,
            role: 'OWNER',
          },
        });

        // Upgrade CUSTOMER -> MERCHANT on onboarding; never touch ADMIN
        const user = await tx.user.findUnique({ where: { id: principal.userId } });
        if (user && user.role === 'CUSTOMER') {
          await tx.user.update({
            where: { id: principal.userId },
            data: { role: 'MERCHANT' },
          });
        }

        await this.auditService.log(
          {
            merchantId: merchant.id,
            actorUserId: principal.userId,
            action: 'merchant.registered',
            entityType: 'Merchant',
            entityId: merchant.id,
            correlationId,
            metadata: { slug: merchant.slug, status: merchant.status },
          },
          tx,
        );

        return merchant;
      });
    } catch (err: unknown) {
      if (typeof err === 'object' && err !== null && 'code' in err && err.code === 'P2002') {
        throw new ConflictException('Merchant slug already exists');
      }
      throw err;
    }
  }

  async getMyMerchant(principal: AuthenticatedPrincipal, headerMerchantId?: string) {
    const ctx = await this.resolveMerchantContext(principal, headerMerchantId);
    const merchant = await this.prisma.client.merchant.findUnique({
      where: { id: ctx.merchantId },
    });
    if (!merchant) {
      throw new NotFoundException('Merchant not found');
    }
    return merchant;
  }

  async updateMyMerchant(
    principal: AuthenticatedPrincipal,
    input: {
      name?: string;
      contactEmail?: string;
      defaultCurrency?: SupportedCurrency;
    },
    headerMerchantId?: string,
    correlationId?: string,
  ) {
    if (principal.authType !== 'JWT') {
      throw new ForbiddenException('JWT authentication required');
    }
    const ctx = await this.resolveMerchantContext(principal, headerMerchantId, ['OWNER']);

    return this.prisma.client.$transaction(async (tx) => {
      const updated = await tx.merchant.update({
        where: { id: ctx.merchantId },
        data: {
          ...(input.name !== undefined ? { name: input.name } : {}),
          ...(input.contactEmail !== undefined ? { contactEmail: input.contactEmail } : {}),
          ...(input.defaultCurrency !== undefined
            ? { defaultCurrency: input.defaultCurrency }
            : {}),
        },
      });

      await this.auditService.log(
        {
          merchantId: ctx.merchantId,
          actorUserId: principal.userId,
          action: 'merchant.updated',
          entityType: 'Merchant',
          entityId: ctx.merchantId,
          correlationId,
          metadata: { fields: Object.keys(input) },
        },
        tx,
      );

      return updated;
    });
  }

  async getMerchantByIdAdmin(merchantId: string) {
    const merchant = await this.prisma.client.merchant.findUnique({
      where: { id: merchantId },
    });
    if (!merchant) {
      throw new NotFoundException('Merchant not found');
    }
    return merchant;
  }

  async updateMerchantStatusAdmin(
    actorUserId: string,
    merchantId: string,
    status: MerchantStatus,
    reason?: string,
    correlationId?: string,
  ) {
    const existing = await this.prisma.client.merchant.findUnique({
      where: { id: merchantId },
    });
    if (!existing) {
      throw new NotFoundException('Merchant not found');
    }

    return this.prisma.client.$transaction(async (tx) => {
      const updated = await tx.merchant.update({
        where: { id: merchantId },
        data: { status },
      });

      await this.auditService.log(
        {
          merchantId,
          actorUserId,
          action: 'merchant.status_updated',
          entityType: 'Merchant',
          entityId: merchantId,
          correlationId,
          metadata: {
            previousStatus: existing.status,
            newStatus: status,
            ...(reason ? { reason } : {}),
          },
        },
        tx,
      );

      return updated;
    });
  }

  async addMerchantUser(
    principal: AuthenticatedPrincipal,
    input: { email: string; role: MerchantUserRole },
    headerMerchantId?: string,
    correlationId?: string,
  ) {
    if (principal.authType !== 'JWT') {
      throw new ForbiddenException('JWT authentication required');
    }
    const ctx = await this.resolveMerchantContext(principal, headerMerchantId, ['OWNER']);

    const targetUser = await this.prisma.client.user.findUnique({
      where: { email: input.email.toLowerCase() },
    });
    if (!targetUser) {
      throw new NotFoundException('User not found');
    }

    try {
      return await this.prisma.client.$transaction(async (tx) => {
        const membership = await tx.merchantUser.create({
          data: {
            merchantId: ctx.merchantId,
            userId: targetUser.id,
            role: input.role,
          },
          include: {
            user: { select: { id: true, email: true, role: true } },
          },
        });

        if (targetUser.role === 'CUSTOMER') {
          await tx.user.update({
            where: { id: targetUser.id },
            data: { role: 'MERCHANT' },
          });
        }

        await this.auditService.log(
          {
            merchantId: ctx.merchantId,
            actorUserId: principal.userId,
            action: 'merchant.user_added',
            entityType: 'MerchantUser',
            entityId: membership.id,
            correlationId,
            metadata: { targetUserId: targetUser.id, role: input.role },
          },
          tx,
        );

        return membership;
      });
    } catch (err: unknown) {
      if (typeof err === 'object' && err !== null && 'code' in err && err.code === 'P2002') {
        throw new ConflictException('User is already a member of this merchant');
      }
      throw err;
    }
  }

  async listMerchantUsers(principal: AuthenticatedPrincipal, headerMerchantId?: string) {
    const ctx = await this.resolveMerchantContext(principal, headerMerchantId);
    return this.prisma.client.merchantUser.findMany({
      where: { merchantId: ctx.merchantId },
      include: {
        user: { select: { id: true, email: true, role: true, isActive: true } },
      },
      orderBy: { createdAt: 'asc' },
    });
  }

  async updateMerchantUserRole(
    principal: AuthenticatedPrincipal,
    targetUserId: string,
    role: MerchantUserRole,
    headerMerchantId?: string,
    correlationId?: string,
  ) {
    if (principal.authType !== 'JWT') {
      throw new ForbiddenException('JWT authentication required');
    }
    const ctx = await this.resolveMerchantContext(principal, headerMerchantId, ['OWNER']);

    return this.prisma.client.$transaction(async (tx) => {
      const existing = await tx.merchantUser.findUnique({
        where: {
          merchantId_userId: { merchantId: ctx.merchantId, userId: targetUserId },
        },
      });
      if (!existing) {
        throw new NotFoundException('Merchant membership not found');
      }

      if (existing.role === 'OWNER' && role !== 'OWNER') {
        const ownerCount = await tx.merchantUser.count({
          where: { merchantId: ctx.merchantId, role: 'OWNER' },
        });
        if (ownerCount <= 1) {
          throw new BadRequestException('Cannot demote the last merchant OWNER');
        }
      }

      const updated = await tx.merchantUser.update({
        where: { id: existing.id },
        data: { role },
      });

      await this.auditService.log(
        {
          merchantId: ctx.merchantId,
          actorUserId: principal.userId,
          action: 'merchant.user_role_updated',
          entityType: 'MerchantUser',
          entityId: existing.id,
          correlationId,
          metadata: { targetUserId, previousRole: existing.role, newRole: role },
        },
        tx,
      );

      return updated;
    });
  }

  async removeMerchantUser(
    principal: AuthenticatedPrincipal,
    targetUserId: string,
    headerMerchantId?: string,
    correlationId?: string,
  ): Promise<void> {
    if (principal.authType !== 'JWT') {
      throw new ForbiddenException('JWT authentication required');
    }
    const ctx = await this.resolveMerchantContext(principal, headerMerchantId, ['OWNER']);

    await this.prisma.client.$transaction(async (tx) => {
      const existing = await tx.merchantUser.findUnique({
        where: {
          merchantId_userId: { merchantId: ctx.merchantId, userId: targetUserId },
        },
      });
      if (!existing) {
        throw new NotFoundException('Merchant membership not found');
      }

      if (existing.role === 'OWNER') {
        const ownerCount = await tx.merchantUser.count({
          where: { merchantId: ctx.merchantId, role: 'OWNER' },
        });
        if (ownerCount <= 1) {
          throw new BadRequestException('Cannot remove the last merchant OWNER');
        }
      }

      await tx.merchantUser.delete({ where: { id: existing.id } });

      await this.auditService.log(
        {
          merchantId: ctx.merchantId,
          actorUserId: principal.userId,
          action: 'merchant.user_removed',
          entityType: 'MerchantUser',
          entityId: existing.id,
          correlationId,
          metadata: { targetUserId },
        },
        tx,
      );
    });
  }

  async listMerchantAuditLogs(
    principal: AuthenticatedPrincipal,
    headerMerchantId?: string,
  ) {
    const ctx = await this.resolveMerchantContext(principal, headerMerchantId);
    return this.prisma.client.auditLog.findMany({
      where: { merchantId: ctx.merchantId },
      orderBy: { createdAt: 'desc' },
      take: 100,
    });
  }
}
