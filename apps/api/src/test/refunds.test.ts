import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import request from 'supertest';
import { prisma, disconnectPrisma, type RefundStatus } from '@tallipay/database';
import { AppModule } from '../app.module';
import { configureApp } from '../main';
import { computeRequestFingerprint } from '../modules/payments/payment-idempotency.service';
import { MockPaymentProvider } from '../modules/payments/providers/mock-payment.provider';
import {
  assertRefundTransition,
  canTransitionRefund,
} from '../modules/refunds/refund-state-machine';

const uid = () => crypto.randomUUID().slice(0, 8);
const STRONG_PW = 'TallipayPass2026!';

describe('Tallipay Phase 7 Refund Management & Lifecycle Tests', () => {
  let app: INestApplication;
  let httpServer: ReturnType<INestApplication['getHttpServer']>;
  let mockProvider: MockPaymentProvider;

  let adminToken: string;
  let merchantAToken: string;
  let merchantAId: string;
  let merchantARefundKey: string;
  let merchantBToken: string;
  let merchantBId: string;

  async function registerAndLogin(email: string) {
    const reg = await request(httpServer)
      .post('/api/auth/register')
      .send({ email, password: STRONG_PW })
      .expect(201);
    return {
      userId: reg.body.user.id as string,
      token: reg.body.tokens.accessToken as string,
    };
  }

  async function createCapturedPayment(
    token: string,
    amountMinor = 100000,
    simulateOutcome?: string,
  ) {
    const res = await request(httpServer)
      .post('/api/payments')
      .set('Authorization', `Bearer ${token}`)
      .set('Idempotency-Key', `k_p7_pay_${uid()}`)
      .send({
        orderId: `ord_p7_${uid()}`,
        amountMinor,
        currency: 'INR',
        ...(simulateOutcome ? { metadata: { simulateOutcome } } : {}),
      })
      .expect(201);
    return res.body;
  }

  before(async () => {
    process.env.JWT_ACCESS_SECRET =
      process.env.JWT_ACCESS_SECRET ??
      'test_tallipay_jwt_access_secret_min_32_characters_long';
    process.env.JWT_ISSUER = 'tallipay-api';
    process.env.JWT_AUDIENCE = 'tallipay-clients';
    process.env.THROTTLE_REGISTER_LIMIT = '100';
    process.env.THROTTLE_LOGIN_LIMIT = '100';

    app = await NestFactory.create(AppModule, { logger: false });
    configureApp(app);
    await app.init();
    httpServer = app.getHttpServer();
    mockProvider = app.get(MockPaymentProvider);

    await prisma.paymentProvider.upsert({
      where: { code: 'MOCK' },
      update: { isEnabled: true, supportedCurrencies: ['INR', 'USD'] },
      create: {
        code: 'MOCK',
        name: 'Tallipay Mock Provider',
        isEnabled: true,
        supportedCurrencies: ['INR', 'USD'],
        priority: 10,
        minAmountMinor: 100n,
        maxAmountMinor: 50000000n,
      },
    });

    // Admin
    const adminEmail = `p7_admin_${uid()}@tallipay.test`;
    const adminReg = await registerAndLogin(adminEmail);
    await prisma.user.update({
      where: { id: adminReg.userId },
      data: { role: 'ADMIN' },
    });
    const adminLogin = await request(httpServer)
      .post('/api/auth/login')
      .send({ email: adminEmail, password: STRONG_PW })
      .expect(200);
    adminToken = adminLogin.body.tokens.accessToken;

    // Merchant A
    const emailA = `p7_mA_${uid()}@tallipay.test`;
    const regA = await registerAndLogin(emailA);
    const mA = await request(httpServer)
      .post('/api/merchants')
      .set('Authorization', `Bearer ${regA.token}`)
      .send({
        name: 'Phase7 Merchant A',
        slug: `p7-ma-${uid()}`,
        contactEmail: 'a7@tallipay.test',
        defaultCurrency: 'INR',
      })
      .expect(201);
    merchantAId = mA.body.id;
    await request(httpServer)
      .patch(`/api/merchants/${merchantAId}/status`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ status: 'ACTIVE' })
      .expect(200);
    const loginA = await request(httpServer)
      .post('/api/auth/login')
      .send({ email: emailA, password: STRONG_PW })
      .expect(200);
    merchantAToken = loginA.body.tokens.accessToken;

    const kRef = await request(httpServer)
      .post('/api/merchants/api-keys')
      .set('Authorization', `Bearer ${merchantAToken}`)
      .send({
        name: 'Refund Key A',
        scopes: ['refunds:write', 'payments:read'],
      })
      .expect(201);
    merchantARefundKey = kRef.body.apiKey;

    // Merchant B
    const emailB = `p7_mB_${uid()}@tallipay.test`;
    const regB = await registerAndLogin(emailB);
    const mB = await request(httpServer)
      .post('/api/merchants')
      .set('Authorization', `Bearer ${regB.token}`)
      .send({
        name: 'Phase7 Merchant B',
        slug: `p7-mb-${uid()}`,
        contactEmail: 'b7@tallipay.test',
        defaultCurrency: 'INR',
      })
      .expect(201);
    merchantBId = mB.body.id;
    await request(httpServer)
      .patch(`/api/merchants/${merchantBId}/status`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ status: 'ACTIVE' })
      .expect(200);
    const loginB = await request(httpServer)
      .post('/api/auth/login')
      .send({ email: emailB, password: STRONG_PW })
      .expect(200);
    merchantBToken = loginB.body.tokens.accessToken;
  });

  after(async () => {
    mockProvider.clearOverrides();
    await app.close();
    await disconnectPrisma();
  });

  // -------------------------------------------------------------------------
  // 1. Unit: Refund State Machine
  // -------------------------------------------------------------------------
  it('[Unit] enforces legal and illegal refund state transitions', () => {
    const legal: Array<[RefundStatus, RefundStatus]> = [
      ['PENDING', 'PROCESSING'],
      ['PENDING', 'SUCCEEDED'],
      ['PENDING', 'FAILED'],
      ['PROCESSING', 'SUCCEEDED'],
      ['PROCESSING', 'FAILED'],
      ['PROCESSING', 'UNKNOWN'],
      ['PROCESSING', 'PENDING'],
      ['UNKNOWN', 'SUCCEEDED'],
      ['UNKNOWN', 'FAILED'],
      ['UNKNOWN', 'PROCESSING'],
    ];
    for (const [from, to] of legal) {
      assert.equal(canTransitionRefund(from, to), true);
    }

    const illegal: Array<[RefundStatus, RefundStatus]> = [
      ['SUCCEEDED', 'FAILED'],
      ['SUCCEEDED', 'PENDING'],
      ['FAILED', 'PENDING'],
      ['FAILED', 'PROCESSING'],
      ['FAILED', 'SUCCEEDED'],
      ['PENDING', 'UNKNOWN'],
    ];
    for (const [from, to] of illegal) {
      assert.equal(canTransitionRefund(from, to), false);
      assert.throws(() => assertRefundTransition(from, to));
    }
  });

  // -------------------------------------------------------------------------
  // 2. Full Refund, Multiple Partial Refunds & Ledger Accounting
  // -------------------------------------------------------------------------
  it('supports full refund and multiple partial refunds with immutable capture and balanced REFUND ledger postings', async () => {
    // Full refund
    const fullPay = await createCapturedPayment(merchantAToken, 50000); // ₹500
    const captureTxBefore = await prisma.ledgerTransaction.findUniqueOrThrow({
      where: { reference: `payment_capture:${fullPay.id}` },
      include: { entries: true },
    });

    const fullRf = await request(httpServer)
      .post('/api/refunds')
      .set('x-api-key', merchantARefundKey)
      .set('Idempotency-Key', `rf_full_${uid()}`)
      .send({ paymentId: fullPay.id, amountMinor: 50000, reason: 'Full return' })
      .expect(201);
    assert.equal(fullRf.body.status, 'SUCCEEDED');
    assert.ok(fullRf.body.providerRefundRef);

    const updatedFullPay = await prisma.payment.findUniqueOrThrow({
      where: { id: fullPay.id },
    });
    assert.equal(updatedFullPay.status, 'REFUNDED');
    assert.equal(updatedFullPay.refundedMinor, 50000n);

    // Original capture ledger tx untouched
    const captureTxAfter = await prisma.ledgerTransaction.findUniqueOrThrow({
      where: { reference: `payment_capture:${fullPay.id}` },
      include: { entries: true },
    });
    assert.equal(captureTxAfter.id, captureTxBefore.id);
    assert.equal(captureTxAfter.entries.length, 2);

    // Refund ledger tx created (DEBIT Merchant Payable, CREDIT Payment Clearing)
    const refundLedger = await prisma.ledgerTransaction.findUniqueOrThrow({
      where: { reference: `refund:${fullRf.body.id}` },
      include: { entries: true },
    });
    assert.equal(refundLedger.transactionType, 'REFUND');
    assert.equal(refundLedger.status, 'POSTED');
    assert.equal(refundLedger.entries.length, 2);

    const outbox = await prisma.outboxEvent.findMany({
      where: { aggregateType: 'Refund', aggregateId: fullRf.body.id },
    });
    assert.equal(outbox.length, 1);
    assert.equal(outbox[0]!.eventType, 'payment.refunded');

    // Multiple partial refunds: 40000 + 60000 = 100000
    const partPay = await createCapturedPayment(merchantAToken, 100000);
    const part1 = await request(httpServer)
      .post('/api/refunds')
      .set('Authorization', `Bearer ${merchantAToken}`)
      .set('Idempotency-Key', `rf_p1_${uid()}`)
      .send({ paymentId: partPay.id, amountMinor: 40000 })
      .expect(201);
    assert.equal(part1.body.status, 'SUCCEEDED');

    const midPay = await prisma.payment.findUniqueOrThrow({ where: { id: partPay.id } });
    assert.equal(midPay.status, 'PARTIALLY_REFUNDED');
    assert.equal(midPay.refundedMinor, 40000n);

    // Over-refund (70000 > remaining 60000) rejected
    await request(httpServer)
      .post('/api/refunds')
      .set('Authorization', `Bearer ${merchantAToken}`)
      .set('Idempotency-Key', `rf_over_${uid()}`)
      .send({ paymentId: partPay.id, amountMinor: 70000 })
      .expect(409);

    const part2 = await request(httpServer)
      .post('/api/refunds')
      .set('Authorization', `Bearer ${merchantAToken}`)
      .set('Idempotency-Key', `rf_p2_${uid()}`)
      .send({ paymentId: partPay.id, amountMinor: 60000 })
      .expect(201);
    assert.equal(part2.body.status, 'SUCCEEDED');

    const endPay = await prisma.payment.findUniqueOrThrow({ where: { id: partPay.id } });
    assert.equal(endPay.status, 'REFUNDED');
    assert.equal(endPay.refundedMinor, 100000n);
  });

  // -------------------------------------------------------------------------
  // 3. Validation, Idempotency & Tenant Isolation
  // -------------------------------------------------------------------------
  it('validates amounts, eligibility, idempotency replay/409, and cross-merchant isolation', async () => {
    const failedPay = await createCapturedPayment(merchantAToken, 50000, 'FAILURE');
    await request(httpServer)
      .post('/api/refunds')
      .set('Authorization', `Bearer ${merchantAToken}`)
      .set('Idempotency-Key', `rf_noncap_${uid()}`)
      .send({ paymentId: failedPay.id, amountMinor: 10000 })
      .expect(409);

    const payA = await createCapturedPayment(merchantAToken, 50000);
    for (const badAmt of [0, -500, 10.5]) {
      await request(httpServer)
        .post('/api/refunds')
        .set('Authorization', `Bearer ${merchantAToken}`)
        .set('Idempotency-Key', `rf_bad_${uid()}`)
        .send({ paymentId: payA.id, amountMinor: badAmt })
        .expect(400);
    }

    // Idempotency replay & mismatch
    const key = `rf_idem_${uid()}`;
    const body = { paymentId: payA.id, amountMinor: 10000, reason: 'Partial' };
    const r1 = await request(httpServer)
      .post('/api/refunds')
      .set('Authorization', `Bearer ${merchantAToken}`)
      .set('Idempotency-Key', key)
      .send(body)
      .expect(201);

    const r2 = await request(httpServer)
      .post('/api/refunds')
      .set('Authorization', `Bearer ${merchantAToken}`)
      .set('Idempotency-Key', key)
      .send(body)
      .expect(201);
    assert.equal(r2.headers['x-idempotent-replayed'], 'true');
    assert.equal(r2.body.id, r1.body.id);

    await request(httpServer)
      .post('/api/refunds')
      .set('Authorization', `Bearer ${merchantAToken}`)
      .set('Idempotency-Key', key)
      .send({ ...body, amountMinor: 20000 })
      .expect(409);

    // Cross-merchant isolation (Merchant B cannot refund or read Merchant A's payment/refund)
    await request(httpServer)
      .post('/api/refunds')
      .set('Authorization', `Bearer ${merchantBToken}`)
      .set('Idempotency-Key', `rf_cross_${uid()}`)
      .send({ paymentId: payA.id, amountMinor: 5000 })
      .expect(404);

    await request(httpServer)
      .get(`/api/refunds/${r1.body.id}`)
      .set('Authorization', `Bearer ${merchantBToken}`)
      .expect(404);
    await request(httpServer)
      .get(`/api/refunds/${r1.body.id}/status`)
      .set('Authorization', `Bearer ${merchantBToken}`)
      .expect(404);
    await request(httpServer)
      .get(`/api/refunds/payment/${payA.id}`)
      .set('Authorization', `Bearer ${merchantBToken}`)
      .expect(404);
    await request(httpServer)
      .post(`/api/refunds/${r1.body.id}/verify`)
      .set('Authorization', `Bearer ${merchantBToken}`)
      .expect(404);
  });

  // -------------------------------------------------------------------------
  // 4. Concurrency & Reservation (FAILED releases; UNKNOWN retains)
  // -------------------------------------------------------------------------
  it('prevents concurrent over-refunds and retains UNKNOWN reservations until verified', async () => {
    const pay = await createCapturedPayment(merchantAToken, 100000);

    // Two concurrent ₹70 refunds against ₹100 payment -> strictly 1 succeeds, 1 rejected
    const [c1, c2] = await Promise.all([
      request(httpServer)
        .post('/api/refunds')
        .set('Authorization', `Bearer ${merchantAToken}`)
        .set('Idempotency-Key', `rf_conc_1_${uid()}`)
        .send({ paymentId: pay.id, amountMinor: 70000 }),
      request(httpServer)
        .post('/api/refunds')
        .set('Authorization', `Bearer ${merchantAToken}`)
        .set('Idempotency-Key', `rf_conc_2_${uid()}`)
        .send({ paymentId: pay.id, amountMinor: 70000 }),
    ]);

    const statuses = [c1.status, c2.status].sort();
    assert.deepEqual(statuses, [201, 409]);

    // FAILED refund releases reservation & posts zero ledger entries
    const pay2 = await createCapturedPayment(merchantAToken, 100000);
    const failedRf = await request(httpServer)
      .post('/api/refunds')
      .set('Authorization', `Bearer ${merchantAToken}`)
      .set('Idempotency-Key', `rf_fail_${uid()}`)
      .send({
        paymentId: pay2.id,
        amountMinor: 100000,
        metadata: { simulateOutcome: 'FAILURE' },
      })
      .expect(201);
    assert.equal(failedRf.body.status, 'FAILED');
    assert.equal(
      await prisma.ledgerTransaction.count({ where: { refundId: failedRf.body.id } }),
      0,
    );

    // New refund with new key can now use the released ₹100 balance
    const unkRf = await request(httpServer)
      .post('/api/refunds')
      .set('Authorization', `Bearer ${merchantAToken}`)
      .set('Idempotency-Key', `rf_unk_${uid()}`)
      .send({
        paymentId: pay2.id,
        amountMinor: 60000,
        metadata: { simulateOutcome: 'TIMEOUT' },
      })
      .expect(201);
    assert.equal(unkRf.body.status, 'UNKNOWN');
    assert.equal(unkRf.body.isAmbiguous, true);
    assert.equal(
      await prisma.ledgerTransaction.count({ where: { refundId: unkRf.body.id } }),
      0,
    );

    // UNKNOWN reservation blocks overlapping ₹50 refund (60 + 50 > 100)
    await request(httpServer)
      .post('/api/refunds')
      .set('Authorization', `Bearer ${merchantAToken}`)
      .set('Idempotency-Key', `rf_blk_${uid()}`)
      .send({ paymentId: pay2.id, amountMinor: 50000 })
      .expect(409);

    // Provider resolves UNKNOWN -> SUCCEEDED concurrently -> strictly 1 ledger tx & 1 outbox event
    mockProvider.setRefundStatusOverride(unkRf.body.providerRefundRef, 'SUCCESS');
    const [v1, v2] = await Promise.all([
      request(httpServer)
        .post(`/api/refunds/${unkRf.body.id}/verify`)
        .set('Authorization', `Bearer ${merchantAToken}`),
      request(httpServer)
        .post(`/api/refunds/${unkRf.body.id}/verify`)
        .set('Authorization', `Bearer ${merchantAToken}`),
    ]);
    assert.equal(v1.status, 200);
    assert.equal(v2.status, 200);
    assert.equal(v1.body.status, 'SUCCEEDED');
    assert.equal(v2.body.status, 'SUCCEEDED');
    assert.equal(
      await prisma.ledgerTransaction.count({ where: { refundId: unkRf.body.id } }),
      1,
    );
    assert.equal(
      await prisma.outboxEvent.count({ where: { aggregateId: unkRf.body.id } }),
      1,
    );
  });

  // -------------------------------------------------------------------------
  // 5. 5-Point Atomic Failure Injection & Stale IN_PROGRESS Crash Recovery
  // -------------------------------------------------------------------------
  it('rolls back entire refund finalization on failure at every stage and recovers stale IN_PROGRESS crashes', async () => {
    const pay = await createCapturedPayment(merchantAToken, 100000);
    const scenarios = [
      {
        name: 'rf_ledger_tx',
        table: 'ledger_transactions',
        timing: 'BEFORE INSERT',
        condition: (corrId: string) =>
          `NEW.transaction_type = 'REFUND' AND NEW.correlation_id = '${corrId}'`,
      },
      {
        name: 'rf_entry_debit',
        table: 'ledger_entries',
        timing: 'BEFORE INSERT',
        condition: (corrId: string) =>
          `NEW.direction = 'DEBIT' AND EXISTS (SELECT 1 FROM ledger_transactions t WHERE t.id = NEW.transaction_id AND t.correlation_id = '${corrId}')`,
      },
      {
        name: 'rf_entry_credit',
        table: 'ledger_entries',
        timing: 'BEFORE INSERT',
        condition: (corrId: string) =>
          `NEW.direction = 'CREDIT' AND EXISTS (SELECT 1 FROM ledger_transactions t WHERE t.id = NEW.transaction_id AND t.correlation_id = '${corrId}')`,
      },
      {
        name: 'rf_draft_posted',
        table: 'ledger_transactions',
        timing: 'BEFORE UPDATE',
        condition: (corrId: string) =>
          `OLD.status = 'DRAFT' AND NEW.status = 'POSTED' AND NEW.correlation_id = '${corrId}'`,
      },
      {
        name: 'rf_outbox',
        table: 'outbox_events',
        timing: 'BEFORE INSERT',
        condition: (corrId: string) =>
          `NEW.event_type = 'payment.refunded' AND NEW.correlation_id = '${corrId}'`,
      },
    ] as const;

    for (const s of scenarios) {
      const fnName = `fn_test_fail_${s.name}`;
      const trgName = `trg_test_fail_${s.name}`;
      const corrId = `corr_fi_${s.name}_${uid()}`;

      await prisma.$executeRawUnsafe(`
        CREATE OR REPLACE FUNCTION ${fnName}() RETURNS TRIGGER AS $$
        BEGIN
          IF ${s.condition(corrId)} THEN
            RAISE EXCEPTION 'INJECTED_FAILURE_${s.name}';
          END IF;
          RETURN NEW;
        END;
        $$ LANGUAGE plpgsql;
      `);
      await prisma.$executeRawUnsafe(`
        CREATE TRIGGER ${trgName}
        ${s.timing} ON "${s.table}"
        FOR EACH ROW
        EXECUTE FUNCTION ${fnName}();
      `);

      try {
        const res = await request(httpServer)
          .post('/api/refunds')
          .set('Authorization', `Bearer ${merchantAToken}`)
          .set('Idempotency-Key', `k_fi_${s.name}_${uid()}`)
          .set('x-correlation-id', corrId)
          .send({ paymentId: pay.id, amountMinor: 10000 });

        assert.ok(res.status >= 400);

        const rf = await prisma.refund.findFirstOrThrow({
          where: { correlationId: corrId },
        });
        assert.notEqual(rf.status, 'SUCCEEDED');
        assert.equal(
          await prisma.ledgerTransaction.count({ where: { refundId: rf.id } }),
          0,
        );
        assert.equal(
          await prisma.outboxEvent.count({ where: { aggregateId: rf.id } }),
          0,
        );
        const pAfter = await prisma.payment.findUniqueOrThrow({ where: { id: pay.id } });
        assert.equal(pAfter.refundedMinor, 0n);

        // Clean up the reservation by marking FAILED so subsequent loop iterations don't accumulate reservations
        await prisma.refund.update({ where: { id: rf.id }, data: { status: 'FAILED' } });
      } finally {
        await prisma.$executeRawUnsafe(`DROP TRIGGER IF EXISTS ${trgName} ON "${s.table}";`);
        await prisma.$executeRawUnsafe(`DROP FUNCTION IF EXISTS ${fnName}();`);
      }
    }

    // Crash recovery: stale IN_PROGRESS refund with provider SUCCESS
    const prevStale = process.env.IDEMPOTENCY_STALE_MS;
    const prevLoops = process.env.IDEMPOTENCY_WAIT_LOOPS;
    process.env.IDEMPOTENCY_STALE_MS = '50';
    process.env.IDEMPOTENCY_WAIT_LOOPS = '2';

    try {
      const key = `rf_crash_${uid()}`;
      const payload = { paymentId: pay.id, amountMinor: 25000 };
      const reqHash = computeRequestFingerprint({
        paymentId: payload.paymentId,
        amountMinor: payload.amountMinor,
        reason: null,
        metadata: null,
      });

      const refundId = crypto.randomUUID();
      const expectedRef = `mock_rf_${crypto
        .createHash('sha256')
        .update(`${refundId}:tallipay_ref_${refundId}`)
        .digest('hex')
        .slice(0, 20)}`;
      const mockProv = await prisma.paymentProvider.findUniqueOrThrow({
        where: { code: 'MOCK' },
      });

      await prisma.$transaction(async (tx) => {
        await tx.refund.create({
          data: {
            id: refundId,
            paymentId: pay.id,
            merchantId: merchantAId,
            providerId: mockProv.id,
            amountMinor: 25000n,
            currency: 'INR',
            status: 'PROCESSING',
            idempotencyKey: key,
            providerRefundRef: expectedRef,
            correlationId: `corr_crash_${uid()}`,
          },
        });
        await tx.idempotencyKey.create({
          data: {
            merchantId: merchantAId,
            operation: 'CREATE_REFUND',
            key,
            requestHash: reqHash,
            status: 'IN_PROGRESS',
            resourceId: refundId,
            expiresAt: new Date(Date.now() + 600_000),
            updatedAt: new Date(Date.now() - 5_000),
          },
        });
      });

      mockProvider.setRefundStatusOverride(expectedRef, 'SUCCESS');
      const recovered = await request(httpServer)
        .post('/api/refunds')
        .set('Authorization', `Bearer ${merchantAToken}`)
        .set('Idempotency-Key', key)
        .send(payload)
        .expect(201);

      assert.equal(recovered.body.id, refundId);
      assert.equal(recovered.body.status, 'SUCCEEDED');
      assert.equal(
        await prisma.refund.count({ where: { paymentId: pay.id, idempotencyKey: key } }),
        1,
      );
    } finally {
      if (prevStale === undefined) delete process.env.IDEMPOTENCY_STALE_MS;
      else process.env.IDEMPOTENCY_STALE_MS = prevStale;
      if (prevLoops === undefined) delete process.env.IDEMPOTENCY_WAIT_LOOPS;
      else process.env.IDEMPOTENCY_WAIT_LOOPS = prevLoops;
    }
  });
});
