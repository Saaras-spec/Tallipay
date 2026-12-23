import {
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  Injectable,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { ApiKeyScope, UserRole } from '@tallipay/shared';
import {
  ALLOW_API_KEY,
  ROLES_KEY,
  SCOPES_KEY,
} from '../decorators/auth.decorators';
import type { AuthenticatedPrincipal } from '../types/auth-context';

@Injectable()
export class RolesGuard implements CanActivate {
  constructor(private readonly reflector: Reflector) {}

  canActivate(context: ExecutionContext): boolean {
    const requiredRoles = this.reflector.getAllAndOverride<UserRole[] | undefined>(
      ROLES_KEY,
      [context.getHandler(), context.getClass()],
    );

    if (!requiredRoles || requiredRoles.length === 0) {
      return true;
    }

    const request = context
      .switchToHttp()
      .getRequest<{ user?: AuthenticatedPrincipal }>();
    const principal = request.user;

    if (!principal) {
      throw new ForbiddenException('Authentication required');
    }

    if (principal.authType === 'API_KEY') {
      const apiKeyAllowed = this.reflector.getAllAndOverride<boolean | undefined>(
        ALLOW_API_KEY,
        [context.getHandler(), context.getClass()],
      );
      if (!apiKeyAllowed) {
        throw new ForbiddenException('API key authentication is not allowed on this route');
      }
      // API keys are merchant-scoped; ScopesGuard enforces their permissions.
      return true;
    }

    if (!requiredRoles.includes(principal.role)) {
      throw new ForbiddenException('Insufficient role permissions');
    }

    return true;
  }
}

@Injectable()
export class ScopesGuard implements CanActivate {
  constructor(private readonly reflector: Reflector) {}

  canActivate(context: ExecutionContext): boolean {
    const requiredScopes = this.reflector.getAllAndOverride<
      ApiKeyScope[] | undefined
    >(SCOPES_KEY, [context.getHandler(), context.getClass()]);

    if (!requiredScopes || requiredScopes.length === 0) {
      return true;
    }

    const request = context
      .switchToHttp()
      .getRequest<{ user?: AuthenticatedPrincipal }>();
    const principal = request.user;

    if (!principal) {
      throw new ForbiddenException('Authentication required');
    }

    if (principal.authType === 'JWT') {
      // JWT authorization is governed by RolesGuard + merchant membership checks.
      return true;
    }

    const hasAll = requiredScopes.every((scope) =>
      principal.scopes.includes(scope),
    );
    if (!hasAll) {
      throw new ForbiddenException('Insufficient API key scope');
    }

    return true;
  }
}
