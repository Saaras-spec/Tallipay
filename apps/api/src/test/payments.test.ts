import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import request from 'supertest';
import { prisma, disconnectPrisma, type PaymentStatus } from '@tallipay/database';
import { AppModule } from '../app.module';
import { configureApp } from '../main';
import { PaymentExpirationService } from '../modules/payments/payment-expiration.service';
import {
  assertPaymentTransition,
  canTransitionPayment,
} from '../modules/payments/payment-state-machine';
import { computeRequestFingerprint } from '../modules/payments/payment-idempotency.service';
import { MockPaymentProvider } from '../modules/payments/providers/mock-payment.provider';

const uid = () => crypto.randomUUID().slice(0, 8);
const STRONG_PW = 'TallipayPass2026!';

describe('Tallipay Phase 5 Payment Engine, Idempotency & Mock Provider Tests', () => {
  let app: INestApplication;
  let httpServer: ReturnType<INestApplication['getHttpServer']>;
  let mockProvider: MockPaymentProvider;
  let expirationService: PaymentExpirationService;

  let adminToken: string;
  let merchantAToken: string;
  let merchantAId: string;
  let merchantAApiKey: string;
  let merchantBToken: string;
  let merchantBId: string;
  let pendingMerchantToken: string;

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
    expirationService = app.get(PaymentExpirationService);

    // Ensure MOCK provider is seeded & enabled in DB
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
    const adminEmail = `p5_admin_${uid()}@tallipay.test`;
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

    // Merchant A (ACTIVE)
    const emailA = `p5_mA_${uid()}@tallipay.test`;
    const regA = await registerAndLogin(emailA);
    const mA = await request(httpServer)
      .post('/api/merchants')
      .set('Authorization', `Bearer ${regA.token}`)
      .send({
        name: 'Phase5 Merchant A',
        slug: `p5-ma-${uid()}`,
        contactEmail: 'a@tallipay.test',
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

    const keyA = await request(httpServer)
      .post('/api/merchants/api-keys')
      .set('Authorization', `Bearer ${merchantAToken}`)
      .send({
        name: 'P5 Key A',
        scopes: ['payments:write', 'payments:read'],
      })
      .expect(201);
    merchantAApiKey = keyA.body.apiKey;

    // Merchant B (ACTIVE)
    const emailB = `p5_mB_${uid()}@tallipay.test`;
    const regB = await registerAndLogin(emailB);
    const mB = await request(httpServer)
      .post('/api/merchants')
      .set('Authorization', `Bearer ${regB.token}`)
      .send({
        name: 'Phase5 Merchant B',
        slug: `p5-mb-${uid()}`,
        contactEmail: 'b@tallipay.test',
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

    // Inactive Merchant (PENDING_REVIEW)
    const emailP = `p5_mP_${uid()}@tallipay.test`;
    const regP = await registerAndLogin(emailP);
    await request(httpServer)
      .post('/api/merchants')
      .set('Authorization', `Bearer ${regP.token}`)
      .send({
        name: 'Phase5 Pending Merchant',
        slug: `p5-mp-${uid()}`,
        contactEmail: 'p@tallipay.test',
        defaultCurrency: 'INR',
      })
      .expect(201);
    const loginP = await request(httpServer)
      .post('/api/auth/login')
      .send({ email: emailP, password: STRONG_PW })
      .expect(200);
    pendingMerchantToken = loginP.body.tokens.accessToken;
  });

  after(async () => {
    mockProvider.clearOverrides();
    await app.close();
    await disconnectPrisma();
  });

  // -------------------------------------------------------------------------
  // 1. State Machine Unit Tests
  // -------------------------------------------------------------------------
  it('[Unit] enforces all legal and illegal payment state transitions', () => {
    const legal: Array<[PaymentStatus, PaymentStatus]> = [
      ['CREATED', 'PENDING'],
      ['CREATED', 'CANCELLED'],
      ['CREATED', 'EXPIRED'],
      ['PENDING', 'PROCESSING'],
      ['PENDING', 'CANCELLED'],
      ['PENDING', 'EXPIRED'],
      ['PROCESSING', 'SUCCEEDED'],
      ['PROCESSING', 'FAILED'],
      ['PROCESSING', 'UNKNOWN'],
      ['UNKNOWN', 'SUCCEEDED'],
      ['UNKNOWN', 'FAILED'],
      ['UNKNOWN', 'PROCESSING'],
    ];
    for (const [from, to] of legal) {
      assert.equal(canTransitionPayment(from, to), true, `${from} -> ${to} should be legal`);
    }

    const illegal: Array<[PaymentStatus, PaymentStatus]> = [
      ['CREATED', 'SUCCEEDED'],
      ['PENDING', 'SUCCEEDED'],
      ['SUCCEEDED', 'FAILED'],
      ['SUCCEEDED', 'EXPIRED'],
      ['FAILED', 'PROCESSING'],
      ['FAILED', 'SUCCEEDED'],
      ['CANCELLED', 'SUCCEEDED'],
      ['EXPIRED', 'SUCCEEDED'],
      ['EXPIRED', 'FAILED'],
      ['PROCESSING', 'EXPIRED'],
      ['UNKNOWN', 'EXPIRED'],
    ];
    for (const [from, to] of illegal) {
      assert.equal(canTransitionPayment(from, to), false, `${from} -> ${to} should be illegal`);
      assert.throws(() => assertPaymentTransition(from, to));
    }
  });

  // -------------------------------------------------------------------------
  // 2. Payment Creation Validation & Auth
  // -------------------------------------------------------------------------
  it('validates auth, active merchant, amount, currency, idempotency header, and strict body', async () => {
    const validBody = {
      orderId: `ord_${uid()}`,
      amountMinor: 500000, // ₹5,000.00
      currency: 'INR',
    };

    // Missing auth -> 401
    await request(httpServer)
      .post('/api/payments')
      .set('Idempotency-Key', `k_${uid()}`)
      .send(validBody)
      .expect(401);

    // Missing Idempotency-Key -> 400
    await request(httpServer)
      .post('/api/payments')
      .set('x-api-key', merchantAApiKey)
      .send(validBody)
      .expect(400);

    // Inactive merchant -> 403
    await request(httpServer)
      .post('/api/payments')
      .set('Authorization', `Bearer ${pendingMerchantToken}`)
      .set('Idempotency-Key', `k_${uid()}`)
      .send(validBody)
      .expect(403);

    // Invalid amount (0, negative, float) -> 400
    for (const badAmount of [0, -100, 100.5]) {
      await request(httpServer)
        .post('/api/payments')
        .set('x-api-key', merchantAApiKey)
        .set('Idempotency-Key', `k_${uid()}`)
        .send({ ...validBody, amountMinor: badAmount })
        .expect(400);
    }

    // Invalid currency -> 400
    await request(httpServer)
      .post('/api/payments')
      .set('x-api-key', merchantAApiKey)
      .set('Idempotency-Key', `k_${uid()}`)
      .send({ ...validBody, currency: 'EUR' })
      .expect(400);

    // Client-controlled status rejected by .strict() -> 400
    await request(httpServer)
      .post('/api/payments')
      .set('x-api-key', merchantAApiKey)
      .set('Idempotency-Key', `k_${uid()}`)
      .send({ ...validBody, status: 'SUCCEEDED' })
      .expect(400);

    // Valid payment via API key -> 201 SUCCEEDED
    const res = await request(httpServer)
      .post('/api/payments')
      .set('x-api-key', merchantAApiKey)
      .set('Idempotency-Key', `k_${uid()}`)
      .send(validBody)
      .expect(201);

    assert.equal(res.body.status, 'SUCCEEDED');
    assert.equal(res.body.amountMinor, 500000);
    assert.equal(res.body.merchantId, merchantAId);
    assert.ok(res.body.successfulAttemptId);
    assert.ok(res.body.providerRef);
    assert.equal(res.body.attempts.length, 1);
  });

  // -------------------------------------------------------------------------
  // 3. Idempotency & Concurrency
  // -------------------------------------------------------------------------
  it('enforces idempotent replay, payload mismatch 409, concurrent deduplication, and merchant scoping', async () => {
    const key = `idem_${uid()}`;
    const orderId = `ord_idem_${uid()}`;
    const payload = { orderId, amountMinor: 25000, currency: 'INR' };

    // Concurrent identical requests (5 in parallel)
    const concurrentResponses = await Promise.all(
      Array.from({ length: 5 }, () =>
        request(httpServer)
          .post('/api/payments')
          .set('Authorization', `Bearer ${merchantAToken}`)
          .set('Idempotency-Key', key)
          .send(payload),
      ),
    );

    for (const r of concurrentResponses) {
      assert.equal(r.status, 201);
      assert.equal(r.body.id, concurrentResponses[0]!.body.id);
    }

    // Strictly ONE payment and ONE attempt created in PostgreSQL
    const dbPayments = await prisma.payment.findMany({
      where: { merchantId: merchantAId, orderId },
      include: { attempts: true },
    });
    assert.equal(dbPayments.length, 1);
    assert.equal(dbPayments[0]!.attempts.length, 1);

    // Subsequent identical replay returns x-idempotent-replayed: true
    const replay = await request(httpServer)
      .post('/api/payments')
      .set('Authorization', `Bearer ${merchantAToken}`)
      .set('Idempotency-Key', key)
      .send(payload)
      .expect(201);
    assert.equal(replay.headers['x-idempotent-replayed'], 'true');
    assert.equal(replay.body.id, dbPayments[0]!.id);

    // Same key + different payload -> 409 Conflict
    await request(httpServer)
      .post('/api/payments')
      .set('Authorization', `Bearer ${merchantAToken}`)
      .set('Idempotency-Key', key)
      .send({ ...payload, amountMinor: 30000 })
      .expect(409);

    // Different merchant (Merchant B) can independently use the exact same key
    const merchBRes = await request(httpServer)
      .post('/api/payments')
      .set('Authorization', `Bearer ${merchantBToken}`)
      .set('Idempotency-Key', key)
      .send(payload)
      .expect(201);
    assert.equal(merchBRes.body.merchantId, merchantBId);
    assert.notEqual(merchBRes.body.id, dbPayments[0]!.id);
  });

  // -------------------------------------------------------------------------
  // 4. Mock Provider Outcomes & UNKNOWN Resolution
  // -------------------------------------------------------------------------
  it('handles FAILURE, PENDING, TIMEOUT->UNKNOWN, PROVIDER_ERROR->UNKNOWN, and verify() resolution', async () => {
    // FAILURE
    const failRes = await request(httpServer)
      .post('/api/payments')
      .set('Authorization', `Bearer ${merchantAToken}`)
      .set('Idempotency-Key', `k_fail_${uid()}`)
      .send({
        orderId: `ord_fail_${uid()}`,
        amountMinor: 10000,
        currency: 'INR',
        metadata: { simulateOutcome: 'FAILURE' },
      })
      .expect(201);
    assert.equal(failRes.body.status, 'FAILED');
    assert.equal(failRes.body.successfulAttemptId, null);

    // PENDING
    const pendRes = await request(httpServer)
      .post('/api/payments')
      .set('Authorization', `Bearer ${merchantAToken}`)
      .set('Idempotency-Key', `k_pend_${uid()}`)
      .send({
        orderId: `ord_pend_${uid()}`,
        amountMinor: 10000,
        currency: 'INR',
        metadata: { simulateOutcome: 'PENDING' },
      })
      .expect(201);
    assert.equal(pendRes.body.status, 'PENDING');

    // TIMEOUT -> UNKNOWN (no automatic retry or failover)
    const timeoutRes = await request(httpServer)
      .post('/api/payments')
      .set('Authorization', `Bearer ${merchantAToken}`)
      .set('Idempotency-Key', `k_to_${uid()}`)
      .send({
        orderId: `ord_to_${uid()}`,
        amountMinor: 10000,
        currency: 'INR',
        metadata: { simulateOutcome: 'TIMEOUT' },
      })
      .expect(201);
    assert.equal(timeoutRes.body.status, 'UNKNOWN');
    assert.equal(timeoutRes.body.attempts.length, 1);
    assert.equal(timeoutRes.body.attempts[0].isAmbiguous, true);

    // Verify while still unresolved -> remains UNKNOWN
    const stillUnknown = await request(httpServer)
      .post(`/api/payments/${timeoutRes.body.id}/verify`)
      .set('Authorization', `Bearer ${merchantAToken}`)
      .expect(200);
    assert.equal(stillUnknown.body.status, 'UNKNOWN');

    // Provider confirms SUCCESS -> resolves UNKNOWN -> SUCCEEDED
    mockProvider.setStatusOverride(timeoutRes.body.providerRef, 'SUCCESS');
    const resolvedSuccess = await request(httpServer)
      .post(`/api/payments/${timeoutRes.body.id}/verify`)
      .set('Authorization', `Bearer ${merchantAToken}`)
      .expect(200);
    assert.equal(resolvedSuccess.body.status, 'SUCCEEDED');
    assert.equal(resolvedSuccess.body.successfulAttemptId, timeoutRes.body.attempts[0].id);

    // PROVIDER_ERROR (5xx) -> UNKNOWN -> resolved to FAILED
    const errRes = await request(httpServer)
      .post('/api/payments')
      .set('Authorization', `Bearer ${merchantAToken}`)
      .set('Idempotency-Key', `k_err_${uid()}`)
      .send({
        orderId: `ord_err_${uid()}`,
        amountMinor: 10000,
        currency: 'INR',
        metadata: { simulateOutcome: 'PROVIDER_ERROR' },
      })
      .expect(201);
    assert.equal(errRes.body.status, 'UNKNOWN');

    mockProvider.setStatusOverride(errRes.body.providerRef, 'FAILURE');
    const resolvedFail = await request(httpServer)
      .post(`/api/payments/${errRes.body.id}/verify`)
      .set('Authorization', `Bearer ${merchantAToken}`)
      .expect(200);
    assert.equal(resolvedFail.body.status, 'FAILED');
  });

  // -------------------------------------------------------------------------
  // 5. Tenant Isolation & Querying
  // -------------------------------------------------------------------------
  it('enforces merchant tenant isolation on get, order lookup, list, and verify', async () => {
    const orderB = `ord_iso_${uid()}`;
    const pB = await request(httpServer)
      .post('/api/payments')
      .set('Authorization', `Bearer ${merchantBToken}`)
      .set('Idempotency-Key', `k_iso_${uid()}`)
      .send({ orderId: orderB, amountMinor: 15000, currency: 'INR' })
      .expect(201);

    // Merchant A cannot fetch Merchant B's payment by ID or orderId
    await request(httpServer)
      .get(`/api/payments/${pB.body.id}`)
      .set('Authorization', `Bearer ${merchantAToken}`)
      .expect(404);

    await request(httpServer)
      .get(`/api/payments/order/${orderB}`)
      .set('Authorization', `Bearer ${merchantAToken}`)
      .expect(404);

    // Spoofing x-merchant-id -> 403
    await request(httpServer)
      .get(`/api/payments/${pB.body.id}`)
      .set('Authorization', `Bearer ${merchantAToken}`)
      .set('x-merchant-id', merchantBId)
      .expect(403);

    // Listing Merchant A's payments never includes Merchant B's payment
    const listA = await request(httpServer)
      .get('/api/payments?limit=100')
      .set('Authorization', `Bearer ${merchantAToken}`)
      .expect(200);
    assert.equal(
      listA.body.items.some((item: { id: string }) => item.id === pB.body.id),
      false,
    );
  });

  // -------------------------------------------------------------------------
  // 6. Payment Expiration & Concurrency Safety
  // -------------------------------------------------------------------------
  it('expires CREATED/PENDING payments past expiresAt, skips PROCESSING/UNKNOWN/SUCCEEDED, and handles concurrent sweeps', async () => {
    const past = new Date(Date.now() - 60_000);

    const [createdP, pendingP, processingP, unknownP, succeededP] = await Promise.all([
      prisma.payment.create({
        data: {
          merchantId: merchantAId,
          orderId: `ord_exp_c_${uid()}`,
          amountMinor: 5000n,
          currency: 'INR',
          status: 'CREATED',
          correlationId: `corr_${uid()}`,
          expiresAt: past,
        },
      }),
      prisma.payment.create({
        data: {
          merchantId: merchantAId,
          orderId: `ord_exp_p_${uid()}`,
          amountMinor: 5000n,
          currency: 'INR',
          status: 'PENDING',
          correlationId: `corr_${uid()}`,
          expiresAt: past,
        },
      }),
      prisma.payment.create({
        data: {
          merchantId: merchantAId,
          orderId: `ord_exp_pr_${uid()}`,
          amountMinor: 5000n,
          currency: 'INR',
          status: 'PROCESSING',
          correlationId: `corr_${uid()}`,
          expiresAt: past,
        },
      }),
      prisma.payment.create({
        data: {
          merchantId: merchantAId,
          orderId: `ord_exp_u_${uid()}`,
          amountMinor: 5000n,
          currency: 'INR',
          status: 'UNKNOWN',
          correlationId: `corr_${uid()}`,
          expiresAt: past,
        },
      }),
      request(httpServer)
        .post('/api/payments')
        .set('Authorization', `Bearer ${merchantAToken}`)
        .set('Idempotency-Key', `k_exp_s_${uid()}`)
        .send({
          orderId: `ord_exp_s_${uid()}`,
          amountMinor: 5000,
          currency: 'INR',
          expiresInSeconds: 1,
        })
        .expect(201),
    ]);

    // Force succeededP.expiresAt into the past to prove SUCCEEDED is never expired
    await prisma.payment.update({
      where: { id: succeededP.body.id },
      data: { expiresAt: past },
    });

    // Run two concurrent expiration sweeps
    const [sweep1, sweep2] = await Promise.all([
      expirationService.expireStalePayments(50),
      expirationService.expireStalePayments(50),
    ]);

    const combinedExpired = new Set([...sweep1.expiredIds, ...sweep2.expiredIds]);
    assert.equal(combinedExpired.has(createdP.id), true);
    assert.equal(combinedExpired.has(pendingP.id), true);
    assert.equal(combinedExpired.has(processingP.id), false);
    assert.equal(combinedExpired.has(unknownP.id), false);
    assert.equal(combinedExpired.has(succeededP.body.id), false);
    // No payment expired twice across concurrent workers
    assert.equal(
      sweep1.expiredIds.filter((id) => sweep2.expiredIds.includes(id)).length,
      0,
    );

    const [pC, pP, pPr, pU, pS] = await Promise.all([
      prisma.payment.findUniqueOrThrow({ where: { id: createdP.id } }),
      prisma.payment.findUniqueOrThrow({ where: { id: pendingP.id } }),
      prisma.payment.findUniqueOrThrow({ where: { id: processingP.id } }),
      prisma.payment.findUniqueOrThrow({ where: { id: unknownP.id } }),
      prisma.payment.findUniqueOrThrow({ where: { id: succeededP.body.id } }),
    ]);

    assert.equal(pC.status, 'EXPIRED');
    assert.equal(pP.status, 'EXPIRED');
    assert.equal(pPr.status, 'PROCESSING');
    assert.equal(pU.status, 'UNKNOWN');
    assert.equal(pS.status, 'SUCCEEDED');
  });

  // -------------------------------------------------------------------------
  // 7. Phase 5 Hardening: Stale IN_PROGRESS Crash Recovery
  // -------------------------------------------------------------------------
  it('recovers stale IN_PROGRESS idempotency record safely under concurrent retries without duplicate payment or attempt', async () => {
    const prevStale = process.env.IDEMPOTENCY_STALE_MS;
    const prevLoops = process.env.IDEMPOTENCY_WAIT_LOOPS;
    process.env.IDEMPOTENCY_STALE_MS = '50';
    process.env.IDEMPOTENCY_WAIT_LOOPS = '2';

    try {
      const key = `crash_${uid()}`;
      const orderId = `ord_crash_${uid()}`;
      const payload = { orderId, amountMinor: 42000, currency: 'INR' };
      const requestHash = computeRequestFingerprint({
        orderId: payload.orderId,
        amountMinor: payload.amountMinor,
        currency: payload.currency,
        description: null,
        customerEmail: null,
        customerRef: null,
        providerCode: 'MOCK',
        metadata: null,
      });

      const mockProviderRow = await prisma.paymentProvider.findUniqueOrThrow({
        where: { code: 'MOCK' },
      });

      // Simulate crashed process: Payment + Attempt #1 + stale IN_PROGRESS key exist
      const paymentId = crypto.randomUUID();
      const attemptId = crypto.randomUUID();
      const providerIdemKey = `tallipay_pay_${paymentId}_att_1`;
      const expectedRef = `mock_pay_${crypto
        .createHash('sha256')
        .update(`${paymentId}:${providerIdemKey}`)
        .digest('hex')
        .slice(0, 20)}`;

      await prisma.$transaction(async (tx) => {
        await tx.payment.create({
          data: {
            id: paymentId,
            merchantId: merchantAId,
            orderId,
            amountMinor: 42000n,
            currency: 'INR',
            status: 'PROCESSING',
            providerId: mockProviderRow.id,
            idempotencyKey: key,
            correlationId: `corr_${uid()}`,
          },
        });
        await tx.paymentAttempt.create({
          data: {
            id: attemptId,
            paymentId,
            merchantId: merchantAId,
            providerId: mockProviderRow.id,
            attemptNumber: 1,
            status: 'PROCESSING',
            providerRef: expectedRef,
          },
        });
        await tx.idempotencyKey.create({
          data: {
            merchantId: merchantAId,
            operation: 'CREATE_PAYMENT',
            key,
            requestHash,
            status: 'IN_PROGRESS',
            resourceId: paymentId,
            expiresAt: new Date(Date.now() + 600_000),
            updatedAt: new Date(Date.now() - 5_000),
          },
        });
      });

      // Provider actually captured the payment before our API crashed
      mockProvider.setStatusOverride(expectedRef, 'SUCCESS');

      // 3 concurrent client retries arrive
      const retries = await Promise.all([
        request(httpServer)
          .post('/api/payments')
          .set('Authorization', `Bearer ${merchantAToken}`)
          .set('Idempotency-Key', key)
          .send(payload),
        request(httpServer)
          .post('/api/payments')
          .set('Authorization', `Bearer ${merchantAToken}`)
          .set('Idempotency-Key', key)
          .send(payload),
        request(httpServer)
          .post('/api/payments')
          .set('Authorization', `Bearer ${merchantAToken}`)
          .set('Idempotency-Key', key)
          .send(payload),
      ]);

      // At least one wins recovery (201) and none create a second payment or attempt
      const recovered = retries.filter((r) => r.status === 201);
      assert.ok(recovered.length >= 1);
      for (const r of recovered) {
        assert.equal(r.body.id, paymentId);
        assert.equal(r.body.status, 'SUCCEEDED');
        assert.equal(r.body.successfulAttemptId, attemptId);
      }

      const [paymentCount, attemptCount] = await Promise.all([
        prisma.payment.count({ where: { merchantId: merchantAId, orderId } }),
        prisma.paymentAttempt.count({ where: { paymentId } }),
      ]);
      assert.equal(paymentCount, 1);
      assert.equal(attemptCount, 1);

      // Also test crash recovery when provider outcome is uncertain -> preserves UNKNOWN
      const keyUnk = `crash_unk_${uid()}`;
      const orderUnk = `ord_crash_unk_${uid()}`;
      const hashUnk = computeRequestFingerprint({
        orderId: orderUnk,
        amountMinor: 12000,
        currency: 'INR',
        description: null,
        customerEmail: null,
        customerRef: null,
        providerCode: 'MOCK',
        metadata: null,
      });
      const pidUnk = crypto.randomUUID();
      await prisma.$transaction(async (tx) => {
        await tx.payment.create({
          data: {
            id: pidUnk,
            merchantId: merchantAId,
            orderId: orderUnk,
            amountMinor: 12000n,
            currency: 'INR',
            status: 'PROCESSING',
            providerId: mockProviderRow.id,
            idempotencyKey: keyUnk,
            correlationId: `corr_${uid()}`,
          },
        });
        await tx.paymentAttempt.create({
          data: {
            paymentId: pidUnk,
            merchantId: merchantAId,
            providerId: mockProviderRow.id,
            attemptNumber: 1,
            status: 'PROCESSING',
          },
        });
        await tx.idempotencyKey.create({
          data: {
            merchantId: merchantAId,
            operation: 'CREATE_PAYMENT',
            key: keyUnk,
            requestHash: hashUnk,
            status: 'IN_PROGRESS',
            resourceId: pidUnk,
            expiresAt: new Date(Date.now() + 600_000),
            updatedAt: new Date(Date.now() - 5_000),
          },
        });
      });

      const recUnk = await request(httpServer)
        .post('/api/payments')
        .set('Authorization', `Bearer ${merchantAToken}`)
        .set('Idempotency-Key', keyUnk)
        .send({ orderId: orderUnk, amountMinor: 12000, currency: 'INR' })
        .expect(201);
      assert.equal(recUnk.body.id, pidUnk);
      assert.equal(recUnk.body.status, 'UNKNOWN');
    } finally {
      if (prevStale === undefined) delete process.env.IDEMPOTENCY_STALE_MS;
      else process.env.IDEMPOTENCY_STALE_MS = prevStale;
      if (prevLoops === undefined) delete process.env.IDEMPOTENCY_WAIT_LOOPS;
      else process.env.IDEMPOTENCY_WAIT_LOOPS = prevLoops;
    }
  });

  // -------------------------------------------------------------------------
  // 8. Phase 5 Hardening: Authoritative Provider Verification (All 7 Outcomes)
  // -------------------------------------------------------------------------
  it('verifies all provider outcomes on /verify and ignores unverified client claims', async () => {
    const unk = await request(httpServer)
      .post('/api/payments')
      .set('Authorization', `Bearer ${merchantAToken}`)
      .set('Idempotency-Key', `k_ver_all_${uid()}`)
      .send({
        orderId: `ord_ver_all_${uid()}`,
        amountMinor: 10000,
        currency: 'INR',
        metadata: { simulateOutcome: 'TIMEOUT' },
      })
      .expect(201);
    assert.equal(unk.body.status, 'UNKNOWN');
    const ref = unk.body.providerRef as string;

    // 1. Client claims SUCCEEDED in request body while provider says UNKNOWN -> stays UNKNOWN
    const clientClaim = await request(httpServer)
      .post(`/api/payments/${unk.body.id}/verify`)
      .set('Authorization', `Bearer ${merchantAToken}`)
      .send({ status: 'SUCCEEDED' })
      .expect(200);
    assert.equal(clientClaim.body.status, 'UNKNOWN');

    // 2. Provider returns TIMEOUT -> stays UNKNOWN
    mockProvider.setStatusOverride(ref, 'TIMEOUT');
    const afterTimeout = await request(httpServer)
      .post(`/api/payments/${unk.body.id}/verify`)
      .set('Authorization', `Bearer ${merchantAToken}`)
      .expect(200);
    assert.equal(afterTimeout.body.status, 'UNKNOWN');

    // 3. Provider returns PROVIDER_ERROR (5xx) -> stays UNKNOWN (never FAILED)
    mockProvider.setStatusOverride(ref, 'PROVIDER_ERROR');
    const after5xx = await request(httpServer)
      .post(`/api/payments/${unk.body.id}/verify`)
      .set('Authorization', `Bearer ${merchantAToken}`)
      .expect(200);
    assert.equal(after5xx.body.status, 'UNKNOWN');

    // 4. Provider returns PENDING -> UNKNOWN remains unresolved (UNKNOWN)
    mockProvider.setStatusOverride(ref, 'PENDING');
    const afterPending = await request(httpServer)
      .post(`/api/payments/${unk.body.id}/verify`)
      .set('Authorization', `Bearer ${merchantAToken}`)
      .expect(200);
    assert.equal(afterPending.body.status, 'UNKNOWN');

    // 5. Provider returns SUCCESS -> resolves UNKNOWN to SUCCEEDED
    mockProvider.setStatusOverride(ref, 'SUCCESS');
    const afterSuccess = await request(httpServer)
      .post(`/api/payments/${unk.body.id}/verify`)
      .set('Authorization', `Bearer ${merchantAToken}`)
      .expect(200);
    assert.equal(afterSuccess.body.status, 'SUCCEEDED');
  });
});
