export class MalformedOutboxEventError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'MalformedOutboxEventError';
  }
}

/**
 * Explicit mapping from OutboxEvent.eventType to Kafka topic.
 * Only events produced by Phases 6-7 are mapped here.
 */
export const EVENT_TOPIC_MAP: Record<string, string> = {
  'payment.succeeded': 'payment.succeeded',
  'payment.refunded': 'payment.refunded',
};

export const REQUIRED_KAFKA_TOPICS = Object.values(EVENT_TOPIC_MAP);

export function resolveKafkaTopic(eventType: string): string {
  const topic = EVENT_TOPIC_MAP[eventType];
  if (!topic) {
    throw new MalformedOutboxEventError(
      `Unsupported outbox eventType: ${eventType}`,
    );
  }
  return topic;
}
