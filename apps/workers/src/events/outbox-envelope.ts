import { MalformedOutboxEventError } from '../topics';

export interface OutboxRowLike {
  id: string;
  merchantId: string | null;
  aggregateType: string;
  aggregateId: string;
  eventType: string;
  schemaVersion: number;
  correlationId: string;
  payload: unknown;
  createdAt: Date;
}

export interface OutboxMessageEnvelope {
  eventId: string;
  eventType: string;
  aggregateType: string;
  aggregateId: string;
  merchantId: string | null;
  payload: Record<string, unknown>;
  occurredAt: string;
  schemaVersion: number;
  correlationId: string;
}

export function buildOutboxEnvelope(row: OutboxRowLike): OutboxMessageEnvelope {
  if (!row.id || !row.eventType || !row.aggregateType || !row.aggregateId) {
    throw new MalformedOutboxEventError(
      `Outbox event ${row.id ?? '<unknown>'} is missing required envelope identifiers`,
    );
  }

  if (
    row.payload === null ||
    typeof row.payload !== 'object' ||
    Array.isArray(row.payload)
  ) {
    throw new MalformedOutboxEventError(
      `Outbox event ${row.id} payload must be a JSON object`,
    );
  }

  return {
    eventId: row.id,
    eventType: row.eventType,
    aggregateType: row.aggregateType,
    aggregateId: row.aggregateId,
    merchantId: row.merchantId,
    payload: row.payload as Record<string, unknown>,
    occurredAt: row.createdAt.toISOString(),
    schemaVersion: row.schemaVersion,
    correlationId: row.correlationId,
  };
}
