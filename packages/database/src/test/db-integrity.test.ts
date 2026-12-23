import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { prisma, disconnectPrisma } from '../client';
import { SEED_IDS } from '../seed-ids';

const uid = () => crypto.randomUUID();

async function createCapturedPayment(options?: {
  merchantId?: string;
  amountMinor?: bigint;
  currency?: string;
  providerId?: string;
}) {
  const merchantId = options?.merchantId ?? SEED_IDS.MERCHANT_A;
  const amountMinor = options?.amountMinor ?? 200000n; // ₹2,000.00
  const currency = options?.currency ?? 'INR';
  const providerId = options?.providerId ?? SEED_IDS.PROVIDER_MOCK;
  const paymentId = uid();
  const attemptId = uid();
  const providerRef = `mock_pay_${uid()}`;
  const orderId = `ord_${uid()}`;

  await prisma.$transaction(async (tx) => {
    await tx.payment.create({
      data: {
        id: paymentId,
        merchantId,
        orderId,
        amountMinor,
        currency,
        status: 'PROCESSING',
        providerId,
        correlationId: `corr_${uid()}`,
      },
    });

    await tx.paymentAttempt.create({
      data: {
        id: attemptId,
        paymentId,
        merchantId,
        providerId,
        attemptNumber: 1,
        status: 'SUCCEEDED',
        providerRef,
      },
    });

    await tx.payment.update({
      where: { id: paymentId },
      data: {
        status: 'SUCCEEDED',
        successfulAttemptId: attemptId,
        providerRef,
      },
    });
  });

  return { paymentId, attemptId, providerRef, orderId, merchantId, amountMinor, currency, providerId };
}

async function createBalancedCaptureTx(payment: Awaited<ReturnType<typeof createCapturedPayment>>) {
  const txId = uid();
  const clearingAcct =
    payment.currency === 'USD' ? SEED_IDS.SYS_CLEARING_USD : SEED_IDS.SYS_CLEARING_INR;
  const payableAcct =
    payment.merchantId === SEED_IDS.MERCHANT_B
      ? SEED_IDS.MERCHANT_B_PAYABLE_INR
      : payment.currency === 'USD'
        ? SEED_IDS.MERCHANT_A_PAYABLE_USD
        : SEED_IDS.MERCHANT_A_PAYABLE_INR;

  await prisma.$transaction(async (tx) => {
    await tx.ledgerTransaction.create({
      data: {
        id: txId,
        merchantId: payment.merchantId,
        paymentId: payment.paymentId,
        transactionType: 'PAYMENT_CAPTURE',
        status: 'DRAFT',
        currency: payment.currency,
        reference: `payment_capture:${payment.paymentId}`,
      },
    });

    await tx.ledgerEntry.createMany({
      data: [
        {
          transactionId: txId,
          accountId: clearingAcct,
          direction: 'DEBIT',
          amountMinor: payment.amountMinor,
          currency: payment.currency,
        },
        {
          transactionId: txId,
          accountId: payableAcct,
          direction: 'CREDIT',
          amountMinor: payment.amountMinor,
          currency: payment.currency,
        },
      ],
    });

    await tx.ledgerTransaction.update({
      where: { id: txId },
      data: { status: 'POSTED', postedAt: new Date() },
    });
  });

  return txId;
}

describe('Tallipay Phase 3 PostgreSQL Integrity Tests', () => {
  before(async () => {
    // Sanity check connectivity
    await prisma.$queryRaw`SELECT 1`;
  });

  after(async () => {
    await disconnectPrisma();
  });

  // -------------------------------------------------------------------------
  // 1. Positive money amounts
  // -------------------------------------------------------------------------
  it('rejects zero and negative payment amounts', async () => {
    await assert.rejects(() =>
      prisma.payment.create({
        data: {
          merchantId: SEED_IDS.MERCHANT_A,
          orderId: `ord_${uid()}`,
          amountMinor: 0n,
          currency: 'INR',
          correlationId: `corr_${uid()}`,
        },
      }),
    );

    await assert.rejects(() =>
      prisma.payment.create({
        data: {
          merchantId: SEED_IDS.MERCHANT_A,
          orderId: `ord_${uid()}`,
          amountMinor: -500n,
          currency: 'INR',
          correlationId: `corr_${uid()}`,
        },
      }),
    );
  });

  it('rejects zero and negative ledger entry amounts', async () => {
    const payment = await createCapturedPayment();
    await assert.rejects(() =>
      prisma.$transaction(async (tx) => {
        const txId = uid();
        await tx.ledgerTransaction.create({
          data: {
            id: txId,
            merchantId: payment.merchantId,
            paymentId: payment.paymentId,
            transactionType: 'PAYMENT_CAPTURE',
            status: 'DRAFT',
            currency: 'INR',
            reference: `payment_capture:${payment.paymentId}`,
          },
        });
        await tx.ledgerEntry.create({
          data: {
            transactionId: txId,
            accountId: SEED_IDS.SYS_CLEARING_INR,
            direction: 'DEBIT',
            amountMinor: 0n,
            currency: 'INR',
          },
        });
      }),
    );
  });

  // -------------------------------------------------------------------------
  // 2. Ledger account classification
  // -------------------------------------------------------------------------
  it('rejects contradictory ledger account classification', async () => {
    await assert.rejects(() =>
      prisma.ledgerAccount.create({
        data: {
          code: `BAD_SYS_${uid()}`,
          name: 'System with merchant',
          accountType: 'CLEARING',
          currency: 'INR',
          isSystem: true,
          merchantId: SEED_IDS.MERCHANT_A,
        },
      }),
    );

    await assert.rejects(() =>
      prisma.ledgerAccount.create({
        data: {
          code: `BAD_MER_${uid()}`,
          name: 'Merchant without id',
          accountType: 'PAYABLE',
          currency: 'INR',
          isSystem: false,
          merchantId: null,
        },
      }),
    );
  });

  // -------------------------------------------------------------------------
  // 3. Double-entry balance enforcement (deferred commit-time trigger)
  // -------------------------------------------------------------------------
  it('allows balanced DRAFT -> entries -> POSTED ledger transaction', async () => {
    const payment = await createCapturedPayment();
    const txId = await createBalancedCaptureTx(payment);
    const saved = await prisma.ledgerTransaction.findUniqueOrThrow({
      where: { id: txId },
      include: { entries: true },
    });
    assert.equal(saved.status, 'POSTED');
    assert.equal(saved.entries.length, 2);
    assert.ok(saved.postedAt !== null);
  });

  it('rejects unbalanced POSTED ledger transaction at COMMIT', async () => {
    const payment = await createCapturedPayment({ amountMinor: 10000n });
    await assert.rejects(() =>
      prisma.$transaction(async (tx) => {
        const txId = uid();
        await tx.ledgerTransaction.create({
          data: {
            id: txId,
            merchantId: payment.merchantId,
            paymentId: payment.paymentId,
            transactionType: 'PAYMENT_CAPTURE',
            status: 'DRAFT',
            currency: 'INR',
            reference: `payment_capture:${payment.paymentId}`,
          },
        });
        await tx.ledgerEntry.createMany({
          data: [
            {
              transactionId: txId,
              accountId: SEED_IDS.SYS_CLEARING_INR,
              direction: 'DEBIT',
              amountMinor: 10000n,
              currency: 'INR',
            },
            {
              transactionId: txId,
              accountId: SEED_IDS.MERCHANT_A_PAYABLE_INR,
              direction: 'CREDIT',
              amountMinor: 9999n, // intentionally off by 1 paisa
              currency: 'INR',
            },
          ],
        });
        await tx.ledgerTransaction.update({
          where: { id: txId },
          data: { status: 'POSTED' },
        });
      }),
    );
  });

  it('rejects POSTED ledger transaction with fewer than 2 entries', async () => {
    const payment = await createCapturedPayment();
    await assert.rejects(() =>
      prisma.$transaction(async (tx) => {
        const txId = uid();
        await tx.ledgerTransaction.create({
          data: {
            id: txId,
            merchantId: payment.merchantId,
            paymentId: payment.paymentId,
            transactionType: 'PAYMENT_CAPTURE',
            status: 'POSTED',
            currency: 'INR',
            reference: `payment_capture:${payment.paymentId}`,
          },
        });
      }),
    );
  });

  // -------------------------------------------------------------------------
  // 4. Ledger immutability (INSERT, UPDATE, DELETE on POSTED)
  // -------------------------------------------------------------------------
  it('blocks INSERT, UPDATE, DELETE on POSTED ledger entries and POSTED -> DRAFT', async () => {
    const payment = await createCapturedPayment();
    const txId = await createBalancedCaptureTx(payment);
    const entry = await prisma.ledgerEntry.findFirstOrThrow({ where: { transactionId: txId } });

    // Block INSERT into POSTED tx
    await assert.rejects(() =>
      prisma.ledgerEntry.create({
        data: {
          transactionId: txId,
          accountId: SEED_IDS.SYS_CLEARING_INR,
          direction: 'DEBIT',
          amountMinor: 100n,
          currency: 'INR',
        },
      }),
    );

    // Block UPDATE on POSTED entry
    await assert.rejects(() =>
      prisma.ledgerEntry.update({
        where: { id: entry.id },
        data: { amountMinor: 100n },
      }),
    );

    // Block DELETE on POSTED entry
    await assert.rejects(() =>
      prisma.ledgerEntry.delete({ where: { id: entry.id } }),
    );

    // Block POSTED -> DRAFT
    await assert.rejects(() =>
      prisma.ledgerTransaction.update({
        where: { id: txId },
        data: { status: 'DRAFT' },
      }),
    );

    // Block DELETE on POSTED transaction
    await assert.rejects(() =>
      prisma.ledgerTransaction.delete({ where: { id: txId } }),
    );
  });

  // -------------------------------------------------------------------------
  // 5. Ledger currency & tenant consistency
  // -------------------------------------------------------------------------
  it('rejects entry currency mismatch against transaction or account currency', async () => {
    const payment = await createCapturedPayment({ currency: 'INR' });
    await assert.rejects(() =>
      prisma.$transaction(async (tx) => {
        const txId = uid();
        await tx.ledgerTransaction.create({
          data: {
            id: txId,
            merchantId: payment.merchantId,
            paymentId: payment.paymentId,
            transactionType: 'PAYMENT_CAPTURE',
            status: 'DRAFT',
            currency: 'INR',
            reference: `payment_capture:${payment.paymentId}`,
          },
        });
        await tx.ledgerEntry.createMany({
          data: [
            {
              transactionId: txId,
              accountId: SEED_IDS.SYS_CLEARING_USD, // USD account in INR tx
              direction: 'DEBIT',
              amountMinor: payment.amountMinor,
              currency: 'INR',
            },
            {
              transactionId: txId,
              accountId: SEED_IDS.MERCHANT_A_PAYABLE_INR,
              direction: 'CREDIT',
              amountMinor: payment.amountMinor,
              currency: 'INR',
            },
          ],
        });
        await tx.ledgerTransaction.update({ where: { id: txId }, data: { status: 'POSTED' } });
      }),
    );
  });

  it('rejects ledger entry referencing another merchant account', async () => {
    const payment = await createCapturedPayment({ merchantId: SEED_IDS.MERCHANT_A });
    await assert.rejects(() =>
      prisma.$transaction(async (tx) => {
        const txId = uid();
        await tx.ledgerTransaction.create({
          data: {
            id: txId,
            merchantId: SEED_IDS.MERCHANT_A,
            paymentId: payment.paymentId,
            transactionType: 'PAYMENT_CAPTURE',
            status: 'DRAFT',
            currency: 'INR',
            reference: `payment_capture:${payment.paymentId}`,
          },
        });
        await tx.ledgerEntry.createMany({
          data: [
            {
              transactionId: txId,
              accountId: SEED_IDS.SYS_CLEARING_INR,
              direction: 'DEBIT',
              amountMinor: payment.amountMinor,
              currency: 'INR',
            },
            {
              transactionId: txId,
              accountId: SEED_IDS.MERCHANT_B_PAYABLE_INR, // Wrong merchant!
              direction: 'CREDIT',
              amountMinor: payment.amountMinor,
              currency: 'INR',
            },
          ],
        });
        await tx.ledgerTransaction.update({ where: { id: txId }, data: { status: 'POSTED' } });
      }),
    );
  });

  // -------------------------------------------------------------------------
  // 6. Payment-to-winning-attempt consistency + SUCCEEDED safeguard
  // -------------------------------------------------------------------------
  it('enforces SUCCEEDED requires non-null successful_attempt_id', async () => {
    await assert.rejects(() =>
      prisma.payment.create({
        data: {
          merchantId: SEED_IDS.MERCHANT_A,
          orderId: `ord_${uid()}`,
          amountMinor: 1000n,
          currency: 'INR',
          status: 'SUCCEEDED',
          providerId: SEED_IDS.PROVIDER_MOCK,
          providerRef: `mock_${uid()}`,
          successfulAttemptId: null,
          correlationId: `corr_${uid()}`,
        },
      }),
    );
  });

  it('rejects winning provider mismatch and mutating winning attempt', async () => {
    const payment = await createCapturedPayment();

    // Attempt to mutate winning attempt providerRef
    await assert.rejects(() =>
      prisma.paymentAttempt.update({
        where: { id: payment.attemptId },
        data: { providerRef: `tampered_${uid()}` },
      }),
    );

    // Attempt to set payments.providerId != attempt.providerId
    await assert.rejects(() =>
      prisma.payment.update({
        where: { id: payment.paymentId },
        data: { providerId: SEED_IDS.PROVIDER_RAZORPAY },
      }),
    );
  });

  // -------------------------------------------------------------------------
  // 7. Reversal integrity (no self, no duplicate, no reversing a REVERSAL)
  // -------------------------------------------------------------------------
  it('allows one full reversal, rejects duplicate reversal and reversing a REVERSAL', async () => {
    const payment = await createCapturedPayment();
    const origTxId = await createBalancedCaptureTx(payment);
    const revTxId = uid();

    // First reversal succeeds
    await prisma.$transaction(async (tx) => {
      await tx.ledgerTransaction.create({
        data: {
          id: revTxId,
          merchantId: payment.merchantId,
          transactionType: 'REVERSAL',
          status: 'DRAFT',
          currency: payment.currency,
          reversalOfId: origTxId,
          reference: `reversal:${origTxId}`,
        },
      });
      await tx.ledgerEntry.createMany({
        data: [
          {
            transactionId: revTxId,
            accountId: SEED_IDS.MERCHANT_A_PAYABLE_INR,
            direction: 'DEBIT',
            amountMinor: payment.amountMinor,
            currency: 'INR',
          },
          {
            transactionId: revTxId,
            accountId: SEED_IDS.SYS_CLEARING_INR,
            direction: 'CREDIT',
            amountMinor: payment.amountMinor,
            currency: 'INR',
          },
        ],
      });
      await tx.ledgerTransaction.update({ where: { id: revTxId }, data: { status: 'POSTED' } });
    });

    // Duplicate reversal of the same original transaction fails
    await assert.rejects(() =>
      prisma.ledgerTransaction.create({
        data: {
          merchantId: payment.merchantId,
          transactionType: 'REVERSAL',
          status: 'DRAFT',
          currency: payment.currency,
          reversalOfId: origTxId,
          reference: `reversal_dup:${origTxId}`,
        },
      }),
    );

    // Safeguard 2: Reversing a REVERSAL transaction fails
    await assert.rejects(() =>
      prisma.ledgerTransaction.create({
        data: {
          merchantId: payment.merchantId,
          transactionType: 'REVERSAL',
          status: 'DRAFT',
          currency: payment.currency,
          reversalOfId: revTxId,
          reference: `reversal_of_rev:${revTxId}`,
        },
      }),
    );
  });

  // -------------------------------------------------------------------------
  // 8. Refund reservation concurrency (FOR UPDATE prevents over-refund)
  // -------------------------------------------------------------------------
  it('prevents concurrent partial refunds from exceeding captured amount', async () => {
    const payment = await createCapturedPayment({ amountMinor: 10000n });

    const reserveRefund = async (amount: bigint, key: string) =>
      prisma.$transaction(async (tx) => {
        const locked = await tx.$queryRaw<
          Array<{ amount_minor: bigint; refunded_minor: bigint; status: string }>
        >`
          SELECT amount_minor, refunded_minor, status
          FROM payments
          WHERE id = ${payment.paymentId}::uuid
          FOR UPDATE
        `;
        const row = locked[0];
        assert.ok(row);

        const active = await tx.$queryRaw<Array<{ reserved: bigint | null }>>`
          SELECT COALESCE(SUM(amount_minor), 0)::bigint AS reserved
          FROM refunds
          WHERE payment_id = ${payment.paymentId}::uuid
            AND status IN ('PENDING', 'PROCESSING', 'UNKNOWN')
        `;
        const reserved = active[0]?.reserved ?? 0n;

        if (row.refunded_minor + reserved + amount > row.amount_minor) {
          throw new Error('REFUND_EXCEEDS_CAPTURED_AMOUNT');
        }

        return tx.refund.create({
          data: {
            paymentId: payment.paymentId,
            merchantId: payment.merchantId,
            providerId: payment.providerId,
            amountMinor: amount,
            currency: payment.currency,
            status: 'PENDING',
            idempotencyKey: key,
            correlationId: `corr_${uid()}`,
          },
        });
      });

    // Two concurrent ₹70 refunds against a ₹100 payment: exactly one MUST succeed
    const results = await Promise.allSettled([
      reserveRefund(7000n, `rf_k1_${uid()}`),
      reserveRefund(7000n, `rf_k2_${uid()}`),
    ]);

    const succeeded = results.filter((r) => r.status === 'fulfilled');
    const failed = results.filter((r) => r.status === 'rejected');
    assert.equal(succeeded.length, 1);
    assert.equal(failed.length, 1);
  });

  // -------------------------------------------------------------------------
  // 9. Cross-merchant composite FK violations
  // -------------------------------------------------------------------------
  it('blocks cross-merchant refund and fraud_alert foreign keys', async () => {
    const payment = await createCapturedPayment({ merchantId: SEED_IDS.MERCHANT_A });

    await assert.rejects(() =>
      prisma.refund.create({
        data: {
          paymentId: payment.paymentId,
          merchantId: SEED_IDS.MERCHANT_B, // Wrong merchant!
          providerId: SEED_IDS.PROVIDER_MOCK,
          amountMinor: 100n,
          currency: 'INR',
          idempotencyKey: `rf_cross_${uid()}`,
          correlationId: `corr_${uid()}`,
        },
      }),
    );

    await assert.rejects(() =>
      prisma.fraudAlert.create({
        data: {
          paymentId: payment.paymentId,
          merchantId: SEED_IDS.MERCHANT_B, // Wrong merchant!
          stage: 'RULE',
          riskScore: 80,
          decision: 'FLAG',
        },
      }),
    );
  });

  // -------------------------------------------------------------------------
  // 10. Audit log immutability (DB-level)
  // -------------------------------------------------------------------------
  it('blocks UPDATE and DELETE on audit_logs', async () => {
    const log = await prisma.auditLog.create({
      data: {
        merchantId: SEED_IDS.MERCHANT_A,
        actorUserId: SEED_IDS.ADMIN_USER,
        action: 'TEST_ACTION',
        entityType: 'SYSTEM',
        correlationId: `corr_${uid()}`,
      },
    });

    await assert.rejects(() =>
      prisma.auditLog.update({
        where: { id: log.id },
        data: { action: 'TAMPERED' },
      }),
    );

    await assert.rejects(() =>
      prisma.auditLog.delete({ where: { id: log.id } }),
    );
  });

  // -------------------------------------------------------------------------
  // 11. Concurrent ledger posting vs. entry insertion (DB-level FOR UPDATE lock)
  // -------------------------------------------------------------------------
  it('serializes concurrent DRAFT->POSTED against entry INSERT via FOR UPDATE lock', async () => {
    const payment = await createCapturedPayment({ amountMinor: 5000n });
    const txId = uid();

    // Seed a balanced DRAFT transaction
    await prisma.$transaction(async (tx) => {
      await tx.ledgerTransaction.create({
        data: {
          id: txId,
          merchantId: payment.merchantId,
          paymentId: payment.paymentId,
          transactionType: 'PAYMENT_CAPTURE',
          status: 'DRAFT',
          currency: 'INR',
          reference: `payment_capture:${payment.paymentId}`,
        },
      });
      await tx.ledgerEntry.createMany({
        data: [
          {
            transactionId: txId,
            accountId: SEED_IDS.SYS_CLEARING_INR,
            direction: 'DEBIT',
            amountMinor: 5000n,
            currency: 'INR',
          },
          {
            transactionId: txId,
            accountId: SEED_IDS.MERCHANT_A_PAYABLE_INR,
            direction: 'CREDIT',
            amountMinor: 5000n,
            currency: 'INR',
          },
        ],
      });
    });

    // TX 1 promotes DRAFT -> POSTED and holds the row lock briefly before committing
    const postTx = prisma.$transaction(async (tx) => {
      await tx.ledgerTransaction.update({
        where: { id: txId },
        data: { status: 'POSTED', postedAt: new Date() },
      });
      await tx.$executeRaw`SELECT pg_sleep(0.15)`;
    });

    // TX 2 concurrently attempts to insert a stray unbalanced entry
    const insertEntryTx = (async () => {
      await new Promise((r) => setTimeout(r, 30));
      return prisma.ledgerEntry.create({
        data: {
          transactionId: txId,
          accountId: SEED_IDS.SYS_CLEARING_INR,
          direction: 'DEBIT',
          amountMinor: 100n,
          currency: 'INR',
        },
      });
    })();

    const [postRes, insertRes] = await Promise.allSettled([postTx, insertEntryTx]);
    assert.equal(postRes.status, 'fulfilled');
    assert.equal(insertRes.status, 'rejected');

    // Final invariant: POSTED with strictly 2 balanced entries
    const finalTx = await prisma.ledgerTransaction.findUniqueOrThrow({
      where: { id: txId },
      include: { entries: true },
    });
    assert.equal(finalTx.status, 'POSTED');
    assert.equal(finalTx.entries.length, 2);
  });

  // -------------------------------------------------------------------------
  // 12. Ledger account historical integrity (DB-level)
  // -------------------------------------------------------------------------
  it('blocks mutating account currency, merchant_id, and is_system after entries exist', async () => {
    const account = await prisma.ledgerAccount.create({
      data: {
        merchantId: SEED_IDS.MERCHANT_A,
        code: `HIST_${uid().slice(0, 8)}`,
        name: 'Historical Test Account',
        accountType: 'PAYABLE',
        currency: 'INR',
        isSystem: false,
      },
    });
    const payment = await createCapturedPayment({ amountMinor: 1000n });
    const txId = uid();

    await prisma.$transaction(async (tx) => {
      await tx.ledgerTransaction.create({
        data: {
          id: txId,
          merchantId: SEED_IDS.MERCHANT_A,
          paymentId: payment.paymentId,
          transactionType: 'PAYMENT_CAPTURE',
          status: 'DRAFT',
          currency: 'INR',
          reference: `payment_capture:${payment.paymentId}`,
        },
      });
      await tx.ledgerEntry.createMany({
        data: [
          {
            transactionId: txId,
            accountId: SEED_IDS.SYS_CLEARING_INR,
            direction: 'DEBIT',
            amountMinor: 1000n,
            currency: 'INR',
          },
          {
            transactionId: txId,
            accountId: account.id,
            direction: 'CREDIT',
            amountMinor: 1000n,
            currency: 'INR',
          },
        ],
      });
      await tx.ledgerTransaction.update({ where: { id: txId }, data: { status: 'POSTED' } });
    });

    // Mutate currency -> rejected
    await assert.rejects(() =>
      prisma.ledgerAccount.update({
        where: { id: account.id },
        data: { currency: 'USD' },
      }),
    );

    // Mutate merchant_id -> rejected
    await assert.rejects(() =>
      prisma.ledgerAccount.update({
        where: { id: account.id },
        data: { merchantId: SEED_IDS.MERCHANT_B },
      }),
    );

    // Mutate is_system (with null merchant_id) -> rejected
    await assert.rejects(() =>
      prisma.ledgerAccount.update({
        where: { id: account.id },
        data: { isSystem: true, merchantId: null },
      }),
    );
  });

  // -------------------------------------------------------------------------
  // 13. Outbox merchant ownership & composite FK on webhook_deliveries (DB-level)
  // -------------------------------------------------------------------------
  it('blocks cross-merchant and system-wide (NULL) outbox webhook deliveries', async () => {
    const endpointA = await prisma.webhookEndpoint.create({
      data: {
        merchantId: SEED_IDS.MERCHANT_A,
        url: `https://merchant-a.example.com/hook/${uid()}`,
        secretEncrypted: 'enc_dummy_secret',
        subscribedEvents: ['payment.succeeded'],
      },
    });

    const eventMerchantA = await prisma.outboxEvent.create({
      data: {
        merchantId: SEED_IDS.MERCHANT_A,
        aggregateType: 'Payment',
        aggregateId: uid(),
        eventType: 'payment.succeeded',
        correlationId: `corr_${uid()}`,
        payload: { ok: true },
      },
    });

    const eventMerchantB = await prisma.outboxEvent.create({
      data: {
        merchantId: SEED_IDS.MERCHANT_B,
        aggregateType: 'Payment',
        aggregateId: uid(),
        eventType: 'payment.succeeded',
        correlationId: `corr_${uid()}`,
        payload: { ok: true },
      },
    });

    const eventSystemWide = await prisma.outboxEvent.create({
      data: {
        merchantId: null,
        aggregateType: 'System',
        aggregateId: uid(),
        eventType: 'reconciliation.completed',
        correlationId: `corr_${uid()}`,
        payload: { system: true },
      },
    });

    // Same-merchant delivery succeeds
    const valid = await prisma.webhookDelivery.create({
      data: {
        endpointId: endpointA.id,
        merchantId: SEED_IDS.MERCHANT_A,
        outboxEventId: eventMerchantA.id,
        eventType: 'payment.succeeded',
      },
    });
    assert.equal(valid.merchantId, SEED_IDS.MERCHANT_A);

    // Cross-merchant event rejected by composite FK
    await assert.rejects(() =>
      prisma.webhookDelivery.create({
        data: {
          endpointId: endpointA.id,
          merchantId: SEED_IDS.MERCHANT_A,
          outboxEventId: eventMerchantB.id,
          eventType: 'payment.succeeded',
        },
      }),
    );

    // System-wide (NULL merchant_id) event rejected by composite FK
    await assert.rejects(() =>
      prisma.webhookDelivery.create({
        data: {
          endpointId: endpointA.id,
          merchantId: SEED_IDS.MERCHANT_A,
          outboxEventId: eventSystemWide.id,
          eventType: 'reconciliation.completed',
        },
      }),
    );
  });

  // -------------------------------------------------------------------------
  // 14. Refund lifecycle: duplicate confirmation, UNKNOWN reservation, terminal immutability
  //     (Clearly distinguishing DB-level guarantees vs. application protocol)
  // -------------------------------------------------------------------------
  it('[DB-level + app protocol] prevents duplicate refund confirmation and ledger posting', async () => {
    const payment = await createCapturedPayment({ amountMinor: 10000n });
    const refund = await prisma.refund.create({
      data: {
        paymentId: payment.paymentId,
        merchantId: payment.merchantId,
        providerId: payment.providerId,
        amountMinor: 4000n,
        currency: 'INR',
        status: 'PROCESSING',
        idempotencyKey: `rf_dup_${uid()}`,
        correlationId: `corr_${uid()}`,
      },
    });

    const confirmRefund = () =>
      prisma.$transaction(async (tx) => {
        // App protocol: always lock payments first, then refunds
        await tx.$queryRaw`SELECT id FROM payments WHERE id = ${payment.paymentId}::uuid FOR UPDATE`;
        const lockedRefund = await tx.$queryRaw<Array<{ status: string }>>`
          SELECT status FROM refunds WHERE id = ${refund.id}::uuid FOR UPDATE
        `;
        if (lockedRefund[0]?.status === 'SUCCEEDED') {
          return 'ALREADY_SUCCEEDED';
        }

        await tx.refund.update({
          where: { id: refund.id },
          data: { status: 'SUCCEEDED', providerRefundRef: `mock_rf_${uid()}` },
        });
        await tx.payment.update({
          where: { id: payment.paymentId },
          data: { refundedMinor: { increment: 4000n }, status: 'PARTIALLY_REFUNDED' },
        });

        const txId = uid();
        await tx.ledgerTransaction.create({
          data: {
            id: txId,
            merchantId: payment.merchantId,
            refundId: refund.id,
            transactionType: 'REFUND',
            status: 'DRAFT',
            currency: 'INR',
            reference: `refund:${refund.id}`,
          },
        });
        await tx.ledgerEntry.createMany({
          data: [
            {
              transactionId: txId,
              accountId: SEED_IDS.MERCHANT_A_PAYABLE_INR,
              direction: 'DEBIT',
              amountMinor: 4000n,
              currency: 'INR',
            },
            {
              transactionId: txId,
              accountId: SEED_IDS.SYS_CLEARING_INR,
              direction: 'CREDIT',
              amountMinor: 4000n,
              currency: 'INR',
            },
          ],
        });
        await tx.ledgerTransaction.update({ where: { id: txId }, data: { status: 'POSTED' } });
        return 'CONFIRMED';
      });

    const [r1, r2] = await Promise.all([confirmRefund(), confirmRefund()]);
    assert.deepEqual([r1, r2].sort(), ['ALREADY_SUCCEEDED', 'CONFIRMED']);

    const ledgerCount = await prisma.ledgerTransaction.count({
      where: { refundId: refund.id },
    });
    assert.equal(ledgerCount, 1);

    // Direct DB-level duplicate REFUND ledger transaction is also blocked by UNIQUE(reference)
    await assert.rejects(() =>
      prisma.ledgerTransaction.create({
        data: {
          merchantId: payment.merchantId,
          refundId: refund.id,
          transactionType: 'REFUND',
          status: 'DRAFT',
          currency: 'INR',
          reference: `refund:${refund.id}`,
        },
      }),
    );
  });

  it('[App protocol] UNKNOWN refund holds reservation and blocks overlapping over-refund', async () => {
    const payment = await createCapturedPayment({ amountMinor: 10000n });

    // An UNKNOWN refund for ₹60 must reserve funds until resolved
    await prisma.refund.create({
      data: {
        paymentId: payment.paymentId,
        merchantId: payment.merchantId,
        providerId: payment.providerId,
        amountMinor: 6000n,
        currency: 'INR',
        status: 'UNKNOWN',
        isAmbiguous: true,
        idempotencyKey: `rf_unk_${uid()}`,
        correlationId: `corr_${uid()}`,
      },
    });

    // Attempting a ₹50 refund while ₹60 is UNKNOWN must be rejected (60 + 50 > 100)
    await assert.rejects(() =>
      prisma.$transaction(async (tx) => {
        const locked = await tx.$queryRaw<
          Array<{ amount_minor: bigint; refunded_minor: bigint }>
        >`SELECT amount_minor, refunded_minor FROM payments WHERE id = ${payment.paymentId}::uuid FOR UPDATE`;
        const active = await tx.$queryRaw<Array<{ reserved: bigint }>>`
          SELECT COALESCE(SUM(amount_minor), 0)::bigint AS reserved
          FROM refunds
          WHERE payment_id = ${payment.paymentId}::uuid
            AND status IN ('PENDING', 'PROCESSING', 'UNKNOWN')
        `;
        const row = locked[0]!;
        const reserved = active[0]!.reserved;
        if (row.refunded_minor + reserved + 5000n > row.amount_minor) {
          throw new Error('BLOCKED_BY_UNKNOWN_RESERVATION');
        }
      }),
    );
  });

  it('[DB-level] blocks modifying or deleting a terminal SUCCEEDED refund', async () => {
    const payment = await createCapturedPayment({ amountMinor: 5000n });
    const refund = await prisma.refund.create({
      data: {
        paymentId: payment.paymentId,
        merchantId: payment.merchantId,
        providerId: payment.providerId,
        amountMinor: 2000n,
        currency: 'INR',
        status: 'PROCESSING',
        idempotencyKey: `rf_term_${uid()}`,
        correlationId: `corr_${uid()}`,
      },
    });

    await prisma.refund.update({
      where: { id: refund.id },
      data: { status: 'SUCCEEDED', providerRefundRef: `mock_rf_${uid()}` },
    });

    // UPDATE status back to PENDING -> rejected by trg_protect_terminal_refund
    await assert.rejects(() =>
      prisma.refund.update({
        where: { id: refund.id },
        data: { status: 'PENDING' },
      }),
    );

    // UPDATE amountMinor -> rejected by trg_protect_terminal_refund
    await assert.rejects(() =>
      prisma.refund.update({
        where: { id: refund.id },
        data: { amountMinor: 1000n },
      }),
    );

    // DELETE -> rejected by trg_protect_terminal_refund
    await assert.rejects(() =>
      prisma.refund.delete({ where: { id: refund.id } }),
    );
  });

  it('[DB-level] blocks changing ledger_entry.transaction_id', async () => {
    const paymentA = await createCapturedPayment({ amountMinor: 1000n });
    const paymentB = await createCapturedPayment({ amountMinor: 1000n });
    const txA = uid();
    const txB = uid();

    const entry = await prisma.$transaction(async (tx) => {
      await tx.ledgerTransaction.create({
        data: {
          id: txA,
          merchantId: paymentA.merchantId,
          paymentId: paymentA.paymentId,
          transactionType: 'PAYMENT_CAPTURE',
          status: 'DRAFT',
          currency: 'INR',
          reference: `payment_capture:${paymentA.paymentId}`,
        },
      });
      await tx.ledgerTransaction.create({
        data: {
          id: txB,
          merchantId: paymentB.merchantId,
          paymentId: paymentB.paymentId,
          transactionType: 'PAYMENT_CAPTURE',
          status: 'DRAFT',
          currency: 'INR',
          reference: `payment_capture:${paymentB.paymentId}`,
        },
      });
      return tx.ledgerEntry.create({
        data: {
          transactionId: txA,
          accountId: SEED_IDS.SYS_CLEARING_INR,
          direction: 'DEBIT',
          amountMinor: 1000n,
          currency: 'INR',
        },
      });
    });

    await assert.rejects(() =>
      prisma.ledgerEntry.update({
        where: { id: entry.id },
        data: { transactionId: txB },
      }),
    );
  });

  // -------------------------------------------------------------------------
  // 16. Phase 6 Hardening: Inactive account UPDATE & concurrent deactivation
  // -------------------------------------------------------------------------
  it('[DB-level] blocks INSERT and UPDATE of ledger_entry onto an inactive ledger_account', async () => {
    const inactiveAcct = await prisma.ledgerAccount.create({
      data: {
        merchantId: SEED_IDS.MERCHANT_A,
        code: `INACT_${uid().slice(0, 8)}`,
        name: 'Inactive Target Account',
        accountType: 'PAYABLE',
        currency: 'INR',
        isSystem: false,
        isActive: false,
      },
    });
    const payment = await createCapturedPayment({ amountMinor: 1000n });
    const txId = uid();

    // Direct INSERT onto inactive account -> rejected
    await assert.rejects(() =>
      prisma.$transaction(async (tx) => {
        await tx.ledgerTransaction.create({
          data: {
            id: txId,
            merchantId: SEED_IDS.MERCHANT_A,
            paymentId: payment.paymentId,
            transactionType: 'PAYMENT_CAPTURE',
            status: 'DRAFT',
            currency: 'INR',
            reference: `payment_capture:${payment.paymentId}`,
          },
        });
        await tx.ledgerEntry.create({
          data: {
            transactionId: txId,
            accountId: inactiveAcct.id,
            direction: 'CREDIT',
            amountMinor: 1000n,
            currency: 'INR',
          },
        });
      }),
    );

    // INSERT onto active account in DRAFT, then UPDATE account_id -> inactiveAcct -> rejected
    await assert.rejects(() =>
      prisma.$transaction(async (tx) => {
        const draftTxId = uid();
        await tx.ledgerTransaction.create({
          data: {
            id: draftTxId,
            merchantId: SEED_IDS.MERCHANT_A,
            paymentId: payment.paymentId,
            transactionType: 'PAYMENT_CAPTURE',
            status: 'DRAFT',
            currency: 'INR',
            reference: `payment_capture:${payment.paymentId}`,
          },
        });
        const entry = await tx.ledgerEntry.create({
          data: {
            transactionId: draftTxId,
            accountId: SEED_IDS.MERCHANT_A_PAYABLE_INR,
            direction: 'CREDIT',
            amountMinor: 1000n,
            currency: 'INR',
          },
        });
        await tx.ledgerEntry.update({
          where: { id: entry.id },
          data: { accountId: inactiveAcct.id },
        });
      }),
    );
  });

  it('[DB-level] serializes concurrent account deactivation vs ledger posting via FOR SHARE', async () => {
    const targetAcct = await prisma.ledgerAccount.create({
      data: {
        merchantId: SEED_IDS.MERCHANT_A,
        code: `CONC_${uid().slice(0, 8)}`,
        name: 'Concurrent Deactivation Account',
        accountType: 'PAYABLE',
        currency: 'INR',
        isSystem: false,
        isActive: true,
      },
    });
    const payment = await createCapturedPayment({ amountMinor: 2000n });

    // TX 1 acquires exclusive row lock on targetAcct, sets is_active = false, holds briefly
    const deactivateTx = prisma.$transaction(async (tx) => {
      await tx.ledgerAccount.update({
        where: { id: targetAcct.id },
        data: { isActive: false },
      });
      await tx.$executeRaw`SELECT pg_sleep(0.15)`;
    });

    // TX 2 attempts to post an entry to targetAcct concurrently
    const postTx = (async () => {
      await new Promise((r) => setTimeout(r, 30));
      return prisma.$transaction(async (tx) => {
        const txId = uid();
        await tx.ledgerTransaction.create({
          data: {
            id: txId,
            merchantId: SEED_IDS.MERCHANT_A,
            paymentId: payment.paymentId,
            transactionType: 'PAYMENT_CAPTURE',
            status: 'DRAFT',
            currency: 'INR',
            reference: `payment_capture:${payment.paymentId}`,
          },
        });
        await tx.ledgerEntry.createMany({
          data: [
            {
              transactionId: txId,
              accountId: SEED_IDS.SYS_CLEARING_INR,
              direction: 'DEBIT',
              amountMinor: 2000n,
              currency: 'INR',
            },
            {
              transactionId: txId,
              accountId: targetAcct.id,
              direction: 'CREDIT',
              amountMinor: 2000n,
              currency: 'INR',
            },
          ],
        });
        await tx.ledgerTransaction.update({
          where: { id: txId },
          data: { status: 'POSTED' },
        });
      });
    })();

    const [deactRes, postRes] = await Promise.allSettled([deactivateTx, postTx]);
    assert.equal(deactRes.status, 'fulfilled');
    assert.equal(postRes.status, 'rejected');

    // Zero entries committed to the deactivated account
    const entryCount = await prisma.ledgerEntry.count({
      where: { accountId: targetAcct.id },
    });
    assert.equal(entryCount, 0);
  });
});
