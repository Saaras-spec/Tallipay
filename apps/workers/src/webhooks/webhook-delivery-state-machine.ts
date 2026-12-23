import type { WebhookDeliveryStatus } from '@tallipay/database';

const ALLOWED_TRANSITIONS: Record<
  WebhookDeliveryStatus,
  readonly WebhookDeliveryStatus[]
> = {
  PENDING: ['PROCESSING'],
  PROCESSING: ['PROCESSING', 'SUCCEEDED', 'PENDING', 'FAILED'], // PROCESSING->PROCESSING only on expired lease recovery
  SUCCEEDED: ['PENDING'], // manual redelivery
  DELIVERED: ['PENDING'], // manual redelivery
  FAILED: ['PENDING'], // manual redelivery
  DLQ: ['PENDING'], // manual redelivery
};

export function canTransitionWebhookDelivery(
  from: WebhookDeliveryStatus,
  to: WebhookDeliveryStatus,
): boolean {
  return ALLOWED_TRANSITIONS[from]?.includes(to) ?? false;
}

export function assertWebhookDeliveryTransition(
  from: WebhookDeliveryStatus,
  to: WebhookDeliveryStatus,
): void {
  if (!canTransitionWebhookDelivery(from, to)) {
    throw new Error(
      `Illegal webhook delivery transition: ${from} -> ${to}`,
    );
  }
}
