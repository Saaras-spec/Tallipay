import { z } from 'zod';
import {
  API_KEY_SCOPE,
  MERCHANT_STATUS,
  MERCHANT_USER_ROLE,
  PAYMENT_STATUS,
} from '@tallipay/shared';

export const currencySchema = z.enum(['INR', 'USD']);

export const paymentStatusSchema = z.enum([
  PAYMENT_STATUS.CREATED,
  PAYMENT_STATUS.PENDING,
  PAYMENT_STATUS.PROCESSING,
  PAYMENT_STATUS.AUTHORIZED,
  PAYMENT_STATUS.SUCCEEDED,
  PAYMENT_STATUS.FAILED,
  PAYMENT_STATUS.CANCELLED,
  PAYMENT_STATUS.EXPIRED,
  PAYMENT_STATUS.UNKNOWN,
  PAYMENT_STATUS.REFUND_PENDING,
  PAYMENT_STATUS.PARTIALLY_REFUNDED,
  PAYMENT_STATUS.REFUNDED,
]);

export const positiveMinorAmountSchema = z.number().int().positive();

// ---------------------------------------------------------------------------
// Phase 4: Authentication, Merchant & API Key Schemas
// ---------------------------------------------------------------------------

export const passwordSchema = z
  .string()
  .min(10, 'Password must be at least 10 characters')
  .max(128, 'Password must be at most 128 characters')
  .regex(/[A-Z]/, 'Password must contain at least one uppercase letter')
  .regex(/[a-z]/, 'Password must contain at least one lowercase letter')
  .regex(/[0-9]/, 'Password must contain at least one digit');

export const registerSchema = z
  .object({
    email: z.string().trim().email().max(255).transform((v) => v.toLowerCase()),
    password: passwordSchema,
  })
  .strict(); // Rejects unknown fields such as role/isActive (prevents self-elevation)

export const loginSchema = z
  .object({
    email: z.string().trim().email().max(255).transform((v) => v.toLowerCase()),
    password: z.string().min(1).max(128),
  })
  .strict();

export const refreshTokenSchema = z
  .object({
    refreshToken: z.string().min(32).max(256),
  })
  .strict();

export const createMerchantSchema = z
  .object({
    name: z.string().trim().min(2).max(120),
    slug: z
      .string()
      .trim()
      .toLowerCase()
      .min(2)
      .max(64)
      .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/, 'Slug must be lowercase alphanumeric with hyphens'),
    contactEmail: z.string().trim().email().max(255).transform((v) => v.toLowerCase()),
    defaultCurrency: currencySchema.default('INR'),
  })
  .strict(); // Rejects client-supplied status/id

export const updateMerchantSchema = z
  .object({
    name: z.string().trim().min(2).max(120).optional(),
    contactEmail: z
      .string()
      .trim()
      .email()
      .max(255)
      .transform((v) => v.toLowerCase())
      .optional(),
    defaultCurrency: currencySchema.optional(),
  })
  .strict();

export const updateMerchantStatusSchema = z
  .object({
    status: z.enum([
      MERCHANT_STATUS.PENDING_REVIEW,
      MERCHANT_STATUS.ACTIVE,
      MERCHANT_STATUS.SUSPENDED,
      MERCHANT_STATUS.REJECTED,
    ]),
    reason: z.string().trim().min(3).max(500).optional(),
  })
  .strict();

export const merchantUserRoleSchema = z.enum([
  MERCHANT_USER_ROLE.OWNER,
  MERCHANT_USER_ROLE.DEVELOPER,
  MERCHANT_USER_ROLE.VIEWER,
]);

export const addMerchantUserSchema = z
  .object({
    email: z.string().trim().email().max(255).transform((v) => v.toLowerCase()),
    role: merchantUserRoleSchema,
  })
  .strict();

export const updateMerchantUserRoleSchema = z
  .object({
    role: merchantUserRoleSchema,
  })
  .strict();

export const apiKeyScopeSchema = z.enum([
  API_KEY_SCOPE.MERCHANT_READ,
  API_KEY_SCOPE.MERCHANT_WRITE,
  API_KEY_SCOPE.API_KEYS_READ,
  API_KEY_SCOPE.API_KEYS_WRITE,
  API_KEY_SCOPE.AUDIT_READ,
  API_KEY_SCOPE.LEDGER_READ,
  API_KEY_SCOPE.PAYMENTS_READ,
  API_KEY_SCOPE.PAYMENTS_WRITE,
  API_KEY_SCOPE.REFUNDS_WRITE,
  API_KEY_SCOPE.WEBHOOKS_READ,
  API_KEY_SCOPE.WEBHOOKS_WRITE,
]);

export const createApiKeySchema = z
  .object({
    name: z.string().trim().min(2).max(100),
    scopes: z.array(apiKeyScopeSchema).min(1).max(16),
    expiresAt: z.string().datetime().optional(),
  })
  .strict();

export const uuidSchema = z.string().uuid();

// ---------------------------------------------------------------------------
// Phase 5: Payment Engine Schemas
// ---------------------------------------------------------------------------

export const createPaymentSchema = z
  .object({
    orderId: z.string().trim().min(1).max(128),
    amountMinor: positiveMinorAmountSchema,
    currency: currencySchema,
    description: z.string().trim().max(500).optional(),
    customerEmail: z
      .string()
      .trim()
      .email()
      .max(255)
      .transform((v) => v.toLowerCase())
      .optional(),
    customerRef: z.string().trim().min(1).max(128).optional(),
    providerCode: z.enum(['MOCK']).default('MOCK'),
    expiresInSeconds: z.number().int().min(1).max(86400).default(900),
    metadata: z.record(z.string(), z.unknown()).optional(),
  })
  .strict(); // Blocks client-controlled status, merchantId, providerRef, etc.

export const listPaymentsQuerySchema = z.object({
  status: paymentStatusSchema.optional(),
  currency: currencySchema.optional(),
  orderId: z.string().trim().min(1).max(128).optional(),
  from: z.string().datetime().optional(),
  to: z.string().datetime().optional(),
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
});

// ---------------------------------------------------------------------------
// Phase 6: Double-Entry Ledger Schemas
// ---------------------------------------------------------------------------

export const ledgerAccountTypeSchema = z.enum([
  'ASSET',
  'LIABILITY',
  'REVENUE',
  'EXPENSE',
  'EQUITY',
  'CLEARING',
  'PAYABLE',
]);

export const ledgerTransactionTypeSchema = z.enum([
  'PAYMENT_CAPTURE',
  'PROVIDER_FEE',
  'REFUND',
  'REVERSAL',
  'MANUAL_ADJUSTMENT',
]);

export const createLedgerAccountSchema = z
  .object({
    merchantId: z.string().uuid().nullable().default(null),
    isSystem: z.boolean().default(false),
    code: z
      .string()
      .trim()
      .min(2)
      .max(64)
      .regex(/^[A-Z0-9_]+$/, 'Account code must be UPPER_SNAKE_CASE'),
    name: z.string().trim().min(2).max(120),
    accountType: ledgerAccountTypeSchema,
    currency: currencySchema,
  })
  .strict();

export const updateLedgerAccountStatusSchema = z
  .object({
    isActive: z.boolean(),
  })
  .strict();

export const reverseLedgerTransactionSchema = z
  .object({
    reason: z.string().trim().min(3).max(500),
  })
  .strict();

export const listLedgerTransactionsQuerySchema = z.object({
  transactionType: ledgerTransactionTypeSchema.optional(),
  currency: currencySchema.optional(),
  paymentId: z.string().uuid().optional(),
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
});

export const listLedgerEntriesQuerySchema = z.object({
  accountId: z.string().uuid().optional(),
  direction: z.enum(['DEBIT', 'CREDIT']).optional(),
  currency: currencySchema.optional(),
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
});

// ---------------------------------------------------------------------------
// Phase 7: Refund Management Schemas
// ---------------------------------------------------------------------------

export const refundStatusSchema = z.enum([
  'PENDING',
  'PROCESSING',
  'SUCCEEDED',
  'FAILED',
  'UNKNOWN',
]);

export const createRefundSchema = z
  .object({
    paymentId: z.string().uuid(),
    amountMinor: positiveMinorAmountSchema,
    reason: z.string().trim().min(2).max(500).optional(),
    metadata: z.record(z.string(), z.unknown()).optional(),
  })
  .strict();

export const listRefundsQuerySchema = z.object({
  paymentId: z.string().uuid().optional(),
  status: refundStatusSchema.optional(),
  currency: currencySchema.optional(),
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
});

// ---------------------------------------------------------------------------
// Phase 10: Merchant Webhooks Schemas
// ---------------------------------------------------------------------------

export const webhookEventTypeSchema = z.enum([
  'payment.succeeded',
  'payment.refunded',
]);

export const webhookDeliveryStatusSchema = z.enum([
  'PENDING',
  'PROCESSING',
  'SUCCEEDED',
  'DELIVERED',
  'FAILED',
  'DLQ',
]);

export const createWebhookEndpointSchema = z
  .object({
    url: z.string().trim().url().max(2048),
    subscribedEvents: z
      .array(webhookEventTypeSchema)
      .min(1, 'At least one event type must be subscribed')
      .max(10)
      .transform((arr) => Array.from(new Set(arr))),
  })
  .strict();

export const updateWebhookEndpointSchema = z
  .object({
    url: z.string().trim().url().max(2048).optional(),
    subscribedEvents: z
      .array(webhookEventTypeSchema)
      .min(1, 'At least one event type must be subscribed')
      .max(10)
      .transform((arr) => Array.from(new Set(arr)))
      .optional(),
    isActive: z.boolean().optional(),
  })
  .strict()
  .refine(
    (data) =>
      data.url !== undefined ||
      data.subscribedEvents !== undefined ||
      data.isActive !== undefined,
    { message: 'At least one field (url, subscribedEvents, isActive) must be provided' },
  );

export const rotateWebhookSecretSchema = z
  .object({
    gracePeriodSeconds: z.coerce.number().int().min(0).max(86400).default(3600),
  })
  .strict();

export const listWebhookEndpointsQuerySchema = z.object({
  isActive: z
    .enum(['true', 'false'])
    .transform((v) => v === 'true')
    .optional(),
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
});

export const listWebhookDeliveriesQuerySchema = z.object({
  endpointId: z.string().uuid().optional(),
  eventType: webhookEventTypeSchema.optional(),
  status: webhookDeliveryStatusSchema.optional(),
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
});

