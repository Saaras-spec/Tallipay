import { SetMetadata, createParamDecorator, ExecutionContext } from '@nestjs/common';
import type { ApiKeyScope, UserRole } from '@tallipay/shared';
import type { AuthenticatedPrincipal } from '../types/auth-context';

export const IS_PUBLIC_KEY = 'tallipay:is_public';
export const Public = () => SetMetadata(IS_PUBLIC_KEY, true);

export const ROLES_KEY = 'tallipay:roles';
export const Roles = (...roles: UserRole[]) => SetMetadata(ROLES_KEY, roles);

export const ALLOW_API_KEY = 'tallipay:allow_api_key';
export const AllowApiKey = () => SetMetadata(ALLOW_API_KEY, true);

export const SCOPES_KEY = 'tallipay:scopes';
export const Scopes = (...scopes: ApiKeyScope[]) => SetMetadata(SCOPES_KEY, scopes);

export const CurrentUser = createParamDecorator(
  (_data: unknown, ctx: ExecutionContext): AuthenticatedPrincipal => {
    const request = ctx.switchToHttp().getRequest<{ user: AuthenticatedPrincipal }>();
    return request.user;
  },
);
