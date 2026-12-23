import type { UserRole } from '@tallipay/shared';

export interface JwtPrincipal {
  authType: 'JWT';
  userId: string;
  email: string;
  role: UserRole;
  tokenVersion: number;
}

export interface ApiKeyPrincipal {
  authType: 'API_KEY';
  apiKeyId: string;
  merchantId: string;
  scopes: string[];
}

export type AuthenticatedPrincipal = JwtPrincipal | ApiKeyPrincipal;
