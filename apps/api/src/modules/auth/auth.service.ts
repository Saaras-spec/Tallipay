import {
  ConflictException,
  Inject,
  Injectable,
  UnauthorizedException,
} from '@nestjs/common';
import { hash as argon2Hash, verify as argon2Verify } from '@node-rs/argon2';
import crypto from 'node:crypto';
import jwt from 'jsonwebtoken';
import type { AuthConfig } from '@tallipay/config';
import type { User } from '@tallipay/database';
import { PrismaService } from '../../database/database.module';
import { AuditService } from '../audit/audit.module';
import { UsersService, toSafeUser, type SafeUser } from '../users/users.module';
import type { AuthenticatedPrincipal } from '../../common/types/auth-context';

export const AUTH_CONFIG_TOKEN = 'TALLIPAY_AUTH_CONFIG';

export interface AuthTokenPair {
  accessToken: string;
  refreshToken: string;
  expiresInSeconds: number;
  tokenType: 'Bearer';
}

export interface AccessTokenPayload {
  sub: string;
  email: string;
  role: User['role'];
  tv: number;
  iss?: string;
  aud?: string;
}

export function sha256Hex(raw: string): string {
  return crypto.createHash('sha256').update(raw, 'utf8').digest('hex');
}

@Injectable()
export class AuthService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly usersService: UsersService,
    private readonly auditService: AuditService,
    @Inject(AUTH_CONFIG_TOKEN) private readonly authConfig: AuthConfig,
  ) {}

  async hashPassword(password: string): Promise<string> {
    // @node-rs/argon2 defaults to Argon2id (algorithm: 2)
    return argon2Hash(password, {
      algorithm: 2,
      memoryCost: 19456,
      timeCost: 2,
      parallelism: 1,
    });
  }

  async verifyPassword(passwordHash: string, password: string): Promise<boolean> {
    try {
      return await argon2Verify(passwordHash, password);
    } catch {
      return false;
    }
  }

  signAccessToken(user: Pick<User, 'id' | 'email' | 'role' | 'tokenVersion'>): string {
    return jwt.sign(
      {
        sub: user.id,
        email: user.email,
        role: user.role,
        tv: user.tokenVersion,
      },
      this.authConfig.jwtAccessSecret,
      {
        algorithm: 'HS256',
        expiresIn: this.authConfig.jwtAccessTtlSeconds,
        issuer: this.authConfig.jwtIssuer,
        audience: this.authConfig.jwtAudience,
      },
    );
  }

  verifyAccessToken(token: string): AccessTokenPayload {
    const decoded = jwt.verify(token, this.authConfig.jwtAccessSecret, {
      algorithms: ['HS256'],
      issuer: this.authConfig.jwtIssuer,
      audience: this.authConfig.jwtAudience,
    });
    if (typeof decoded !== 'object' || decoded === null || typeof decoded.sub !== 'string') {
      throw new UnauthorizedException('Invalid access token');
    }
    return decoded as AccessTokenPayload;
  }

  async register(
    email: string,
    password: string,
    correlationId?: string,
  ): Promise<{ user: SafeUser; tokens: AuthTokenPair }> {
    const normalizedEmail = email.toLowerCase();
    const existing = await this.usersService.findByEmail(normalizedEmail);
    if (existing) {
      throw new ConflictException('Email is already registered');
    }

    const passwordHash = await this.hashPassword(password);
    const rawRefreshToken = crypto.randomBytes(48).toString('base64url');
    const refreshHash = sha256Hex(rawRefreshToken);
    const expiresAt = new Date(Date.now() + this.authConfig.jwtRefreshTtlSeconds * 1000);

    try {
      const user = await this.prisma.client.$transaction(async (tx) => {
        const created = await tx.user.create({
          data: {
            email: normalizedEmail,
            passwordHash,
            role: 'CUSTOMER',
          },
        });

        await tx.refreshToken.create({
          data: {
            userId: created.id,
            familyId: crypto.randomUUID(),
            tokenHash: refreshHash,
            expiresAt,
          },
        });

        await this.auditService.log(
          {
            actorUserId: created.id,
            action: 'auth.register',
            entityType: 'User',
            entityId: created.id,
            correlationId,
            metadata: { role: created.role },
          },
          tx,
        );

        return created;
      });

      return {
        user: toSafeUser(user),
        tokens: {
          accessToken: this.signAccessToken(user),
          refreshToken: rawRefreshToken,
          expiresInSeconds: this.authConfig.jwtAccessTtlSeconds,
          tokenType: 'Bearer',
        },
      };
    } catch (err: unknown) {
      if (typeof err === 'object' && err !== null && 'code' in err && err.code === 'P2002') {
        throw new ConflictException('Email is already registered');
      }
      throw err;
    }
  }

  async login(
    email: string,
    password: string,
    correlationId?: string,
  ): Promise<{ user: SafeUser; tokens: AuthTokenPair }> {
    const normalizedEmail = email.toLowerCase();
    const user = await this.usersService.findByEmail(normalizedEmail);

    if (!user) {
      await this.auditService.log({
        action: 'auth.login.failed',
        entityType: 'User',
        correlationId,
        metadata: { reason: 'unknown_account' },
      });
      throw new UnauthorizedException('Invalid credentials');
    }

    const valid = await this.verifyPassword(user.passwordHash, password);
    if (!valid || !user.isActive) {
      await this.auditService.log({
        actorUserId: user.id,
        action: 'auth.login.failed',
        entityType: 'User',
        entityId: user.id,
        correlationId,
        metadata: { reason: !valid ? 'invalid_password' : 'inactive_user' },
      });
      throw new UnauthorizedException('Invalid credentials');
    }

    const rawRefreshToken = crypto.randomBytes(48).toString('base64url');
    const refreshHash = sha256Hex(rawRefreshToken);
    const expiresAt = new Date(Date.now() + this.authConfig.jwtRefreshTtlSeconds * 1000);

    await this.prisma.client.$transaction(async (tx) => {
      await tx.refreshToken.create({
        data: {
          userId: user.id,
          familyId: crypto.randomUUID(),
          tokenHash: refreshHash,
          expiresAt,
        },
      });

      await this.auditService.log(
        {
          actorUserId: user.id,
          action: 'auth.login.succeeded',
          entityType: 'User',
          entityId: user.id,
          correlationId,
        },
        tx,
      );
    });

    return {
      user: toSafeUser(user),
      tokens: {
        accessToken: this.signAccessToken(user),
        refreshToken: rawRefreshToken,
        expiresInSeconds: this.authConfig.jwtAccessTtlSeconds,
        tokenType: 'Bearer',
      },
    };
  }

  async refresh(
    rawRefreshToken: string,
    correlationId?: string,
  ): Promise<{ tokens: AuthTokenPair }> {
    const tokenHash = sha256Hex(rawRefreshToken);
    const newRawToken = crypto.randomBytes(48).toString('base64url');
    const newHash = sha256Hex(newRawToken);
    const newExpiresAt = new Date(Date.now() + this.authConfig.jwtRefreshTtlSeconds * 1000);

    const outcome = await this.prisma.client.$transaction(async (tx) => {
      const locked = await tx.$queryRaw<
        Array<{
          id: string;
          user_id: string;
          family_id: string;
          replaced_by_token_id: string | null;
          expires_at: Date;
          revoked_at: Date | null;
        }>
      >`
        SELECT id, user_id, family_id, replaced_by_token_id, expires_at, revoked_at
        FROM refresh_tokens
        WHERE token_hash = ${tokenHash}
        FOR UPDATE
      `;

      const row = locked[0];
      if (!row) {
        return { kind: 'NOT_FOUND' as const };
      }

      // Reuse detection: previously rotated or revoked token presented again
      if (row.revoked_at !== null || row.replaced_by_token_id !== null) {
        await tx.refreshToken.updateMany({
          where: { familyId: row.family_id, revokedAt: null },
          data: { revokedAt: new Date(), revokedReason: 'REUSE_DETECTED' },
        });
        await tx.user.update({
          where: { id: row.user_id },
          data: { tokenVersion: { increment: 1 } },
        });
        await this.auditService.log(
          {
            actorUserId: row.user_id,
            action: 'auth.refresh.reuse_detected',
            entityType: 'RefreshToken',
            entityId: row.id,
            correlationId,
            metadata: { familyId: row.family_id },
          },
          tx,
        );
        return { kind: 'REUSE' as const };
      }

      if (row.expires_at.getTime() <= Date.now()) {
        await tx.refreshToken.update({
          where: { id: row.id },
          data: { revokedAt: new Date(), revokedReason: 'EXPIRED' },
        });
        return { kind: 'EXPIRED' as const };
      }

      const user = await tx.user.findUnique({ where: { id: row.user_id } });
      if (!user || !user.isActive) {
        return { kind: 'INACTIVE' as const };
      }

      const nextToken = await tx.refreshToken.create({
        data: {
          userId: user.id,
          familyId: row.family_id,
          tokenHash: newHash,
          expiresAt: newExpiresAt,
        },
      });

      await tx.refreshToken.update({
        where: { id: row.id },
        data: {
          revokedAt: new Date(),
          revokedReason: 'ROTATED',
          replacedByTokenId: nextToken.id,
        },
      });

      await this.auditService.log(
        {
          actorUserId: user.id,
          action: 'auth.refresh.rotated',
          entityType: 'RefreshToken',
          entityId: nextToken.id,
          correlationId,
          metadata: { familyId: row.family_id },
        },
        tx,
      );

      return { kind: 'OK' as const, user };
    });

    if (outcome.kind === 'REUSE') {
      throw new UnauthorizedException('Refresh token reuse detected');
    }
    if (outcome.kind !== 'OK') {
      throw new UnauthorizedException('Invalid or expired refresh token');
    }

    return {
      tokens: {
        accessToken: this.signAccessToken(outcome.user),
        refreshToken: newRawToken,
        expiresInSeconds: this.authConfig.jwtAccessTtlSeconds,
        tokenType: 'Bearer',
      },
    };
  }

  async logout(
    userId: string,
    rawRefreshToken: string,
    correlationId?: string,
  ): Promise<void> {
    const tokenHash = sha256Hex(rawRefreshToken);
    await this.prisma.client.$transaction(async (tx) => {
      const updated = await tx.refreshToken.updateMany({
        where: { tokenHash, userId, revokedAt: null },
        data: { revokedAt: new Date(), revokedReason: 'LOGOUT' },
      });

      await this.auditService.log(
        {
          actorUserId: userId,
          action: 'auth.logout',
          entityType: 'User',
          entityId: userId,
          correlationId,
          metadata: { revokedCount: updated.count },
        },
        tx,
      );
    });
  }

  async logoutAll(userId: string, correlationId?: string): Promise<void> {
    await this.prisma.client.$transaction(async (tx) => {
      const updated = await tx.refreshToken.updateMany({
        where: { userId, revokedAt: null },
        data: { revokedAt: new Date(), revokedReason: 'LOGOUT_ALL' },
      });

      await tx.user.update({
        where: { id: userId },
        data: { tokenVersion: { increment: 1 } },
      });

      await this.auditService.log(
        {
          actorUserId: userId,
          action: 'auth.logout_all',
          entityType: 'User',
          entityId: userId,
          correlationId,
          metadata: { revokedCount: updated.count },
        },
        tx,
      );
    });
  }

  async getMe(principal: AuthenticatedPrincipal) {
    if (principal.authType === 'API_KEY') {
      return {
        authType: 'API_KEY' as const,
        apiKeyId: principal.apiKeyId,
        merchantId: principal.merchantId,
        scopes: principal.scopes,
      };
    }

    const user = await this.prisma.client.user.findUnique({
      where: { id: principal.userId },
      include: {
        memberships: {
          include: {
            merchant: {
              select: { id: true, name: true, slug: true, status: true },
            },
          },
        },
      },
    });

    if (!user) {
      throw new UnauthorizedException('User not found');
    }

    return {
      authType: 'JWT' as const,
      user: toSafeUser(user),
      memberships: user.memberships.map((m) => ({
        merchantId: m.merchantId,
        role: m.role,
        merchant: m.merchant,
      })),
    };
  }
}
