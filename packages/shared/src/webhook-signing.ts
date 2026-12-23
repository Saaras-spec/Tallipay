import crypto from 'node:crypto';

export const WEBHOOK_EVENT_TYPES = [
  'payment.succeeded',
  'payment.refunded',
] as const;

export type WebhookEventType = (typeof WEBHOOK_EVENT_TYPES)[number];

export const WEBHOOK_HEADERS = {
  EVENT_ID: 'X-Tallipay-Event-Id',
  EVENT_TYPE: 'X-Tallipay-Event-Type',
  TIMESTAMP: 'X-Tallipay-Timestamp',
  SIGNATURE: 'X-Tallipay-Signature',
} as const;

/**
 * Generates an HMAC-SHA256 webhook signature over `${timestamp}.${rawBody}`.
 * Uses the exact UTF-8/Buffer bytes sent over HTTP.
 */
export function signWebhookPayload(
  secret: string,
  timestamp: string | number,
  rawBody: string | Buffer,
): string {
  const ts = String(timestamp);
  const bodyBuf = Buffer.isBuffer(rawBody)
    ? rawBody
    : Buffer.from(rawBody, 'utf8');
  const mac = crypto
    .createHmac('sha256', secret)
    .update(`${ts}.`, 'utf8')
    .update(bodyBuf)
    .digest('hex');
  return `v1=${mac}`;
}

export interface VerifyWebhookSignatureInput {
  secret: string;
  timestamp: string | number;
  rawBody: string | Buffer;
  signatureHeader: string;
  /** Maximum allowed age in seconds for replay protection (default 300s). */
  toleranceSeconds?: number;
  /** Optional current epoch seconds override for deterministic testing. */
  nowSeconds?: number;
}

export interface WebhookVerificationResult {
  valid: boolean;
  reason?:
    | 'MISSING_SIGNATURE'
    | 'INVALID_TIMESTAMP'
    | 'TIMESTAMP_OUT_OF_TOLERANCE'
    | 'SIGNATURE_MISMATCH';
}

/**
 * Merchant-side verification utility using constant-time comparison and
 * timestamp tolerance replay protection.
 */
export function verifyWebhookSignature(
  input: VerifyWebhookSignatureInput,
): WebhookVerificationResult {
  if (!input.signatureHeader || typeof input.signatureHeader !== 'string') {
    return { valid: false, reason: 'MISSING_SIGNATURE' };
  }

  const tsNum = Number(input.timestamp);
  if (!Number.isFinite(tsNum) || !Number.isInteger(tsNum) || tsNum <= 0) {
    return { valid: false, reason: 'INVALID_TIMESTAMP' };
  }

  const tolerance = input.toleranceSeconds ?? 300;
  const nowSec = input.nowSeconds ?? Math.floor(Date.now() / 1000);
  if (Math.abs(nowSec - tsNum) > tolerance) {
    return { valid: false, reason: 'TIMESTAMP_OUT_OF_TOLERANCE' };
  }

  const expected = signWebhookPayload(input.secret, tsNum, input.rawBody);
  const provided = input.signatureHeader.startsWith('v1=')
    ? input.signatureHeader
    : `v1=${input.signatureHeader}`;

  const expectedBuf = Buffer.from(expected, 'utf8');
  const providedBuf = Buffer.from(provided, 'utf8');

  if (
    expectedBuf.length !== providedBuf.length ||
    !crypto.timingSafeEqual(expectedBuf, providedBuf)
  ) {
    return { valid: false, reason: 'SIGNATURE_MISMATCH' };
  }

  return { valid: true };
}
