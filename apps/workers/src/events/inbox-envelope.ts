import crypto from 'node:crypto';
import type { OutboxMessageEnvelope } from './outbox-envelope';

export type PoisonReason =
  | 'INVALID_JSON'
  | 'INVALID_ENVELOPE'
  | 'UNSUPPORTED_SCHEMA_VERSION'
  | 'UNSUPPORTED_EVENT_TYPE'
  | 'INVALID_PAYLOAD'
  | 'PERMANENT_HANDLER_ERROR';

export class PoisonMessageError extends Error {
  constructor(
    public readonly reason: PoisonReason,
    message: string,
    public readonly partialEnvelope?: Partial<Omit<OutboxMessageEnvelope, 'payload'>> & {
      payload?: unknown;
    },
  ) {
    super(message);
    this.name = 'PoisonMessageError';
  }
}

export class TransientInboxError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TransientInboxError';
  }
}

export const SUPPORTED_SCHEMA_VERSIONS = new Set<number>([1]);
export const SUPPORTED_INBOX_EVENT_TYPES = new Set<string>([
  'payment.succeeded',
  'payment.refunded',
]);

export interface PaymentSucceededPayload {
  paymentId: string;
  merchantId?: string;
  ledgerTransactionId?: string;
  amountMinor: number;
  currency: string;
  providerRef?: string;
}

export interface PaymentRefundedPayload {
  refundId: string;
  paymentId: string;
  merchantId?: string;
  ledgerTransactionId?: string;
  amountMinor: number;
  currency: string;
  providerRefundRef?: string;
}

export type ValidatedInboxEnvelope =
  | (Omit<OutboxMessageEnvelope, 'payload'> & {
      eventType: 'payment.succeeded';
      payload: PaymentSucceededPayload;
    })
  | (Omit<OutboxMessageEnvelope, 'payload'> & {
      eventType: 'payment.refunded';
      payload: PaymentRefundedPayload;
    });

function isNonEmptyString(v: unknown): v is string {
  return typeof v === 'string' && v.trim().length > 0;
}

function isPositiveInt(v: unknown): v is number {
  return typeof v === 'number' && Number.isInteger(v) && v > 0;
}

const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isValidUuid(v: unknown): v is string {
  return typeof v === 'string' && UUID_REGEX.test(v);
}

export function derivePoisonEventId(
  rawValue: string | null,
  partial?: Partial<Omit<OutboxMessageEnvelope, 'payload'>>,
): string {
  if (partial && isNonEmptyString(partial.eventId)) {
    return partial.eventId;
  }
  const hash = crypto
    .createHash('sha256')
    .update(rawValue ?? '<null>')
    .digest('hex')
    .slice(0, 32);
  return `poison:${hash}`;
}

export function parseAndValidateInboxEnvelope(
  rawValue: string | null,
): ValidatedInboxEnvelope {
  if (!isNonEmptyString(rawValue)) {
    throw new PoisonMessageError('INVALID_JSON', 'Message value is empty or null');
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawValue);
  } catch {
    throw new PoisonMessageError('INVALID_JSON', 'Message value is not valid JSON');
  }

  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new PoisonMessageError(
      'INVALID_ENVELOPE',
      'Event envelope must be a JSON object',
    );
  }

  const raw = parsed as Record<string, unknown>;
  const partial: Partial<OutboxMessageEnvelope> = {
    eventId: typeof raw.eventId === 'string' ? raw.eventId : undefined,
    eventType: typeof raw.eventType === 'string' ? raw.eventType : undefined,
    aggregateType: typeof raw.aggregateType === 'string' ? raw.aggregateType : undefined,
    aggregateId: typeof raw.aggregateId === 'string' ? raw.aggregateId : undefined,
    merchantId:
      raw.merchantId === null || typeof raw.merchantId === 'string'
        ? raw.merchantId
        : undefined,
    schemaVersion:
      typeof raw.schemaVersion === 'number' ? raw.schemaVersion : undefined,
    correlationId: typeof raw.correlationId === 'string' ? raw.correlationId : undefined,
  };

  if (
    !isNonEmptyString(raw.eventId) ||
    !isNonEmptyString(raw.eventType) ||
    !isNonEmptyString(raw.aggregateType) ||
    !isNonEmptyString(raw.aggregateId) ||
    !isNonEmptyString(raw.occurredAt) ||
    !isNonEmptyString(raw.correlationId)
  ) {
    throw new PoisonMessageError(
      'INVALID_ENVELOPE',
      'Event envelope is missing required identifier or metadata fields',
      partial,
    );
  }

  if (Number.isNaN(Date.parse(raw.occurredAt))) {
    throw new PoisonMessageError(
      'INVALID_ENVELOPE',
      `Invalid occurredAt timestamp: ${raw.occurredAt}`,
      partial,
    );
  }

  if (raw.merchantId !== null && raw.merchantId !== undefined && !isValidUuid(raw.merchantId)) {
    throw new PoisonMessageError(
      'INVALID_ENVELOPE',
      'merchantId must be null or a valid UUID',
      partial,
    );
  }

  if (
    typeof raw.schemaVersion !== 'number' ||
    !SUPPORTED_SCHEMA_VERSIONS.has(raw.schemaVersion)
  ) {
    throw new PoisonMessageError(
      'UNSUPPORTED_SCHEMA_VERSION',
      `Unsupported schemaVersion: ${String(raw.schemaVersion)}`,
      partial,
    );
  }

  if (!SUPPORTED_INBOX_EVENT_TYPES.has(raw.eventType)) {
    throw new PoisonMessageError(
      'UNSUPPORTED_EVENT_TYPE',
      `Unsupported eventType: ${raw.eventType}`,
      partial,
    );
  }

  if (
    raw.payload === null ||
    typeof raw.payload !== 'object' ||
    Array.isArray(raw.payload)
  ) {
    throw new PoisonMessageError(
      'INVALID_PAYLOAD',
      'Event payload must be a JSON object',
      partial,
    );
  }

  const p = raw.payload as Record<string, unknown>;

  if (raw.eventType === 'payment.succeeded') {
    if (
      !isNonEmptyString(p.paymentId) ||
      !isPositiveInt(p.amountMinor) ||
      !isNonEmptyString(p.currency)
    ) {
      throw new PoisonMessageError(
        'INVALID_PAYLOAD',
        'payment.succeeded payload requires paymentId, positive integer amountMinor, and currency',
        partial,
      );
    }

    return {
      eventId: raw.eventId,
      eventType: 'payment.succeeded',
      aggregateType: raw.aggregateType,
      aggregateId: raw.aggregateId,
      merchantId: (raw.merchantId as string | null | undefined) ?? null,
      occurredAt: raw.occurredAt,
      schemaVersion: raw.schemaVersion,
      correlationId: raw.correlationId,
      payload: {
        paymentId: p.paymentId,
        merchantId: typeof p.merchantId === 'string' ? p.merchantId : undefined,
        ledgerTransactionId:
          typeof p.ledgerTransactionId === 'string' ? p.ledgerTransactionId : undefined,
        amountMinor: p.amountMinor,
        currency: p.currency,
        providerRef: typeof p.providerRef === 'string' ? p.providerRef : undefined,
      },
    };
  }

  // payment.refunded
  if (
    !isNonEmptyString(p.refundId) ||
    !isNonEmptyString(p.paymentId) ||
    !isPositiveInt(p.amountMinor) ||
    !isNonEmptyString(p.currency)
  ) {
    throw new PoisonMessageError(
      'INVALID_PAYLOAD',
      'payment.refunded payload requires refundId, paymentId, positive integer amountMinor, and currency',
      partial,
    );
  }

  return {
    eventId: raw.eventId,
    eventType: 'payment.refunded',
    aggregateType: raw.aggregateType,
    aggregateId: raw.aggregateId,
    merchantId: (raw.merchantId as string | null | undefined) ?? null,
    occurredAt: raw.occurredAt,
    schemaVersion: raw.schemaVersion,
    correlationId: raw.correlationId,
    payload: {
      refundId: p.refundId,
      paymentId: p.paymentId,
      merchantId: typeof p.merchantId === 'string' ? p.merchantId : undefined,
      ledgerTransactionId:
        typeof p.ledgerTransactionId === 'string' ? p.ledgerTransactionId : undefined,
      amountMinor: p.amountMinor,
      currency: p.currency,
      providerRefundRef:
        typeof p.providerRefundRef === 'string' ? p.providerRefundRef : undefined,
    },
  };
}
