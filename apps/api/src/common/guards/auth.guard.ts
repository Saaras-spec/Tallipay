import {
  BadRequestException,
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  Injectable,
  UnauthorizedException,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { Request } from 'express';
import { PrismaService } from '../../database/database.module';
import { ApiKeysService } from '../../modules/api-keys/api-keys.service';
import { AuthService } from '../../modules/auth/auth.service';
import { ALLOW_API_KEY, IS_PUBLIC_KEY } from '../decorators/auth.decorators';
import type { AuthenticatedPrincipal } from '../types/auth-context';

@Injectable()
export class AuthGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    private readonly authService: AuthService,
    private readonly apiKeysService: ApiKeysService,
    private readonly prisma: PrismaService,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const isPublic = this.reflector.getAllAndOverride<boolean | undefined>(
      IS_PUBLIC_KEY,
      [context.getHandler(), context.getClass()],
    );
    if (isPublic) {
      return true;
    }

    const request = context
      .switchToHttp()
      .getRequest<Request & { user?: AuthenticatedPrincipal }>();

    const authHeader = request.headers.authorization;
    const apiKeyHeader = request.headers['x-api-key'];

    if (authHeader && apiKeyHeader) {
      throw new BadRequestException(
        'Provide either Bearer token or x-api-key, not both',
      );
    }

    if (typeof apiKeyHeader === 'string' && apiKeyHeader.trim().length > 0) {
      const apiKeyAllowed = this.reflector.getAllAndOverride<boolean | undefined>(
        ALLOW_API_KEY,
        [context.getHandler(), context.getClass()],
      );
      if (!apiKeyAllowed) {
        throw new ForbiddenException(
          'API key authentication is not permitted on this endpoint',
        );
      }

      request.user = await this.apiKeysService.authenticateApiKey(
        apiKeyHeader.trim(),
      );
      return true;
    }

    if (typeof authHeader === 'string' && authHeader.startsWith('Bearer ')) {
      const token = authHeader.slice(7).trim();
      if (!token) {
        throw new UnauthorizedException('Missing bearer token');
      }

      let payload;
      try {
        payload = this.authService.verifyAccessToken(token);
      } catch {
        throw new UnauthorizedException('Invalid or expired access token');
      }

      const user = await this.prisma.client.user.findUnique({
        where: { id: payload.sub },
        select: {
          id: true,
          email: true,
          role: true,
          isActive: true,
          tokenVersion: true,
        },
      });

      if (!user || !user.isActive || user.tokenVersion !== payload.tv) {
        throw new UnauthorizedException('Session is no longer valid');
      }

      request.user = {
        authType: 'JWT',
        userId: user.id,
        email: user.email,
        role: user.role,
        tokenVersion: user.tokenVersion,
      };
      return true;
    }

    throw new UnauthorizedException('Authentication required');
  }
}
