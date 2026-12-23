export const PAYMENT_STATUS = {
  CREATED: 'CREATED',
  PENDING: 'PENDING',
  PROCESSING: 'PROCESSING',
  AUTHORIZED: 'AUTHORIZED',
  SUCCEEDED: 'SUCCEEDED',
  FAILED: 'FAILED',
  CANCELLED: 'CANCELLED',
  EXPIRED: 'EXPIRED',
  UNKNOWN: 'UNKNOWN',
  REFUND_PENDING: 'REFUND_PENDING',
  PARTIALLY_REFUNDED: 'PARTIALLY_REFUNDED',
  REFUNDED: 'REFUNDED',
} as const;

export type PaymentStatus = (typeof PAYMENT_STATUS)[keyof typeof PAYMENT_STATUS];

export const USER_ROLE = {
  CUSTOMER: 'CUSTOMER',
  MERCHANT: 'MERCHANT',
  ADMIN: 'ADMIN',
} as const;

export type UserRole = (typeof USER_ROLE)[keyof typeof USER_ROLE];

export const MERCHANT_STATUS = {
  PENDING_REVIEW: 'PENDING_REVIEW',
  ACTIVE: 'ACTIVE',
  SUSPENDED: 'SUSPENDED',
  REJECTED: 'REJECTED',
} as const;

export type MerchantStatus = (typeof MERCHANT_STATUS)[keyof typeof MERCHANT_STATUS];

export const MERCHANT_USER_ROLE = {
  OWNER: 'OWNER',
  DEVELOPER: 'DEVELOPER',
  VIEWER: 'VIEWER',
} as const;

export type MerchantUserRole = (typeof MERCHANT_USER_ROLE)[keyof typeof MERCHANT_USER_ROLE];

/** Explicit API key scopes enforced on backend routes */
export const API_KEY_SCOPE = {
  MERCHANT_READ: 'merchant:read',
  MERCHANT_WRITE: 'merchant:write',
  API_KEYS_READ: 'api_keys:read',
  API_KEYS_WRITE: 'api_keys:write',
  AUDIT_READ: 'audit:read',
  LEDGER_READ: 'ledger:read',
  PAYMENTS_READ: 'payments:read',
  PAYMENTS_WRITE: 'payments:write',
  REFUNDS_WRITE: 'refunds:write',
  WEBHOOKS_READ: 'webhooks:read',
  WEBHOOKS_WRITE: 'webhooks:write',
} as const;

export type ApiKeyScope = (typeof API_KEY_SCOPE)[keyof typeof API_KEY_SCOPE];

/** Explicit RBAC permissions mapped from system roles */
export const PERMISSION = {
  MERCHANT_CREATE: 'merchant:create',
  MERCHANT_READ_SELF: 'merchant:read:self',
  MERCHANT_UPDATE_SELF: 'merchant:update:self',
  MERCHANT_READ_ANY: 'merchant:read:any',
  MERCHANT_STATUS_MANAGE: 'merchant:status:manage',
  MERCHANT_USERS_MANAGE: 'merchant:users:manage',
  API_KEYS_MANAGE: 'api_keys:manage',
  AUDIT_READ_SELF: 'audit:read:self',
  AUDIT_READ_ANY: 'audit:read:any',
} as const;

export type Permission = (typeof PERMISSION)[keyof typeof PERMISSION];

export const ROLE_PERMISSIONS: Record<UserRole, readonly Permission[]> = {
  CUSTOMER: [PERMISSION.MERCHANT_CREATE],
  MERCHANT: [
    PERMISSION.MERCHANT_CREATE,
    PERMISSION.MERCHANT_READ_SELF,
    PERMISSION.MERCHANT_UPDATE_SELF,
    PERMISSION.MERCHANT_USERS_MANAGE,
    PERMISSION.API_KEYS_MANAGE,
    PERMISSION.AUDIT_READ_SELF,
  ],
  ADMIN: [
    PERMISSION.MERCHANT_CREATE,
    PERMISSION.MERCHANT_READ_SELF,
    PERMISSION.MERCHANT_UPDATE_SELF,
    PERMISSION.MERCHANT_READ_ANY,
    PERMISSION.MERCHANT_STATUS_MANAGE,
    PERMISSION.MERCHANT_USERS_MANAGE,
    PERMISSION.API_KEYS_MANAGE,
    PERMISSION.AUDIT_READ_SELF,
    PERMISSION.AUDIT_READ_ANY,
  ],
};

export type SupportedCurrency = 'INR' | 'USD';

/** Integer minor units (e.g., 10050 paise = ₹100.50). Never use floats for money. */
export type MoneyMinor = bigint;

export * from './webhook-signing';
export * from './webhook-crypto';
export * from './ssrf-guard';
