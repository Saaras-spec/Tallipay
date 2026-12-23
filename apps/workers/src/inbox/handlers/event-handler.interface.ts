import type { Prisma } from '@tallipay/database';
import type { ValidatedInboxEnvelope } from '../../events/inbox-envelope';

export interface InboxHandlerContext {
  consumerGroup: string;
}

export interface InboxEventHandler {
  readonly eventType: ValidatedInboxEnvelope['eventType'];
  handle(
    tx: Prisma.TransactionClient,
    envelope: ValidatedInboxEnvelope,
    ctx: InboxHandlerContext,
  ): Promise<void>;
}
