import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import request from 'supertest';
import { prisma, disconnectPrisma } from '@tallipay/database';
import { AppModule } from '../app.module';
import { configureApp } from '../main';
import { LedgerAccountService } from '../modules/ledger/ledger-account.service';
import { LedgerBalanceService } from '../modules/ledger/ledger-balance.service';
import { LedgerPostingService } from '../modules/ledger/ledger-posting.service';
import { LedgerReversalService } from '../modules/ledger/ledger-reversal.service';
import { isDebitNormalAccount } from '../modules/ledger/types/ledger.types';
import { MockPaymentProvider } from '../modules/payments/providers/mock-payment.provider';

const uid = () => crypto.randomUUID().slice(0, 8);
const STRONG_PW = 'TallipayPass2026!';

describe('Tallipay Phase 6 Double-Entry Ledger & Atomic Capture Tests', () => {
  let app: INestApplication;
  let httpServer: ReturnType<INestApplication['getHttpServer']>;
  let postingService: LedgerPostingService;
  let accountService: LedgerAccountService;
  let balanceService: LedgerBalanceService;
  let reversalService: LedgerReversalService;
  let mockProvider: MockPaymentProvider;

  let adminId: string;
  let adminToken: string;
  let merchantAToken: string;
  let merchantAId: string;
  let merchantALedgerReadKey: string;
  let merchantAPaymentsOnlyKey: string;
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

    postingService = app.get(LedgerPostingService);
    accountService = app.get(LedgerAccountService);
    balanceService = app.get(LedgerBalanceService);
    reversalService = app.get(LedgerReversalService);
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
    const adminEmail = `p6_admin_${uid()}@tallipay.test`;
    const adminReg = await registerAndLogin(adminEmail);
    adminId = adminReg.userId;
    await prisma.user.update({ where: { id: adminId }, data: { role: 'ADMIN' } });
    const adminLogin = await request(httpServer)
      .post('/api/auth/login')
      .send({ email: adminEmail, password: STRONG_PW })
      .expect(200);
    adminToken = adminLogin.body.tokens.accessToken;

    // Merchant A
    const emailA = `p6_mA_${uid()}@tallipay.test`;
    const regA = await registerAndLogin(emailA);
    const mA = await request(httpServer)
      .post('/api/merchants')
      .set('Authorization', `Bearer ${regA.token}`)
      .send({
        name: 'Phase6 Merchant A',
        slug: `p6-ma-${uid()}`,
        contactEmail: 'a6@tallipay.test',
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

    const kRead = await request(httpServer)
      .post('/api/merchants/api-keys')
      .set('Authorization', `Bearer ${merchantAToken}`)
      .send({ name: 'Ledger Read Key', scopes: ['ledger:read'] })
      .expect(201);
    merchantALedgerReadKey = kRead.body.apiKey;

    const kPayOnly = await request(httpServer)
      .post('/api/merchants/api-keys')
      .set('Authorization', `Bearer ${merchantAToken}`)
      .send({ name: 'Payments Only Key', scopes: ['payments:read'] })
      .expect(201);
    merchantAPaymentsOnlyKey = kPayOnly.body.apiKey;

    // Merchant B
    const emailB = `p6_mB_${uid()}@tallipay.test`;
    const regB = await registerAndLogin(emailB);
    const mB = await request(httpServer)
      .post('/api/merchants')
      .set('Authorization', `Bearer ${regB.token}`)
      .send({
        name: 'Phase6 Merchant B',
        slug: `p6-mb-${uid()}`,
        contactEmail: 'b6@tallipay.test',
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
  // 1. Unit: Normal Accounting Balance Conventions
  // -------------------------------------------------------------------------
  it('[Unit] distinguishes debit-normal vs credit-normal account types', () => {
    assert.equal(isDebitNormalAccount('ASSET'), true);
    assert.equal(isDebitNormalAccount('EXPENSE'), true);
    assert.equal(isDebitNormalAccount('CLEARING'), true);
    assert.equal(isDebitNormalAccount('LIABILITY'), false);
    assert.equal(isDebitNormalAccount('REVENUE'), false);
    assert.equal(isDebitNormalAccount('PAYABLE'), false);
    assert.equal(isDebitNormalAccount('EQUITY'), false);
  });

  // -------------------------------------------------------------------------
  // 2. Double-Entry Validation, Multi-Entry Fee Foundation & Inactive Accounts
  // -------------------------------------------------------------------------
  it('validates double-entry balance, positive amounts, currency, tenant, and inactive accounts', async () => {
    const clearingInr = await prisma.$transaction((tx) =>
      accountService.getOrCreateSystemClearingAccount(tx, 'INR'),
    );
    const payableAInr = await prisma.$transaction((tx) =>
      accountService.getOrCreateMerchantPayableAccount(tx, merchantAId, 'INR'),
    );
    const payableBInr = await prisma.$transaction((tx) =>
      accountService.getOrCreateMerchantPayableAccount(tx, merchantBId, 'INR'),
    );
    const payableAUsd = await prisma.$transaction((tx) =>
      accountService.getOrCreateMerchantPayableAccount(tx, merchantAId, 'USD'),
    );
    const feeRevInr = await prisma.ledgerAccount.upsert({
      where: { id: '00000000-0000-4000-8000-000000000399' },
      update: {},
      create: {
        id: '00000000-0000-4000-8000-000000000399',
        merchantId: null,
        isSystem: true,
        code: `PLATFORM_FEE_REV_${uid()}`,
        name: 'Platform Fee Revenue (INR)',
        accountType: 'REVENUE',
        currency: 'INR',
      },
    });

    // Unbalanced rejected
    await assert.rejects(() =>
      postingService.postTransaction({
        merchantId: merchantAId,
        transactionType: 'MANUAL_ADJUSTMENT',
        reference: `unbal_${uid()}`,
        currency: 'INR',
        entries: [
          { ledgerAccountId: clearingInr.id, direction: 'DEBIT', amountMinor: 1000n },
          { ledgerAccountId: payableAInr.id, direction: 'CREDIT', amountMinor: 999n },
        ],
      }),
    );

    // Zero & negative rejected
    await assert.rejects(() =>
      postingService.postTransaction({
        merchantId: merchantAId,
        transactionType: 'MANUAL_ADJUSTMENT',
        reference: `zero_${uid()}`,
        currency: 'INR',
        entries: [
          { ledgerAccountId: clearingInr.id, direction: 'DEBIT', amountMinor: 0n },
          { ledgerAccountId: payableAInr.id, direction: 'CREDIT', amountMinor: 0n },
        ],
      }),
    );

    // Currency mismatch rejected
    await assert.rejects(() =>
      postingService.postTransaction({
        merchantId: merchantAId,
        transactionType: 'MANUAL_ADJUSTMENT',
        reference: `curr_${uid()}`,
        currency: 'INR',
        entries: [
          { ledgerAccountId: clearingInr.id, direction: 'DEBIT', amountMinor: 500n },
          { ledgerAccountId: payableAUsd.id, direction: 'CREDIT', amountMinor: 500n },
        ],
      }),
    );

    // Cross-merchant account rejected
    await assert.rejects(() =>
      postingService.postTransaction({
        merchantId: merchantAId,
        transactionType: 'MANUAL_ADJUSTMENT',
        reference: `tenant_${uid()}`,
        currency: 'INR',
        entries: [
          { ledgerAccountId: clearingInr.id, direction: 'DEBIT', amountMinor: 500n },
          { ledgerAccountId: payableBInr.id, direction: 'CREDIT', amountMinor: 500n },
        ],
      }),
    );

    // Inactive account rejected at service AND DB trigger levels
    const inactiveAcct = await accountService.createAccountAdmin(adminId, {
      merchantId: merchantAId,
      isSystem: false,
      code: `INACT_${uid()}`,
      name: 'Temp Inactive',
      accountType: 'PAYABLE',
      currency: 'INR',
    });
    await accountService.setAccountActiveStatusAdmin(adminId, inactiveAcct.id, false);
    await assert.rejects(() =>
      postingService.postTransaction({
        merchantId: merchantAId,
        transactionType: 'MANUAL_ADJUSTMENT',
        reference: `inact_${uid()}`,
        currency: 'INR',
        entries: [
          { ledgerAccountId: clearingInr.id, direction: 'DEBIT', amountMinor: 500n },
          { ledgerAccountId: inactiveAcct.id, direction: 'CREDIT', amountMinor: 500n },
        ],
      }),
    );

    // Multi-entry balanced fee-split foundation succeeds (2000 = 1960 + 40)
    const feeRef = `fee_split_${uid()}`;
    const feePost = await postingService.postTransaction({
      merchantId: merchantAId,
      transactionType: 'MANUAL_ADJUSTMENT',
      reference: feeRef,
      currency: 'INR',
      entries: [
        { ledgerAccountId: clearingInr.id, direction: 'DEBIT', amountMinor: 200000n },
        { ledgerAccountId: payableAInr.id, direction: 'CREDIT', amountMinor: 196000n },
        { ledgerAccountId: feeRevInr.id, direction: 'CREDIT', amountMinor: 4000n },
      ],
    });
    assert.equal(feePost.duplicate, false);
    assert.equal(feePost.transaction.entries.length, 3);

    // Duplicate posting with same reference returns original without duplicating
    const dupPost = await postingService.postTransaction({
      merchantId: merchantAId,
      transactionType: 'MANUAL_ADJUSTMENT',
      reference: feeRef,
      currency: 'INR',
      entries: [
        { ledgerAccountId: clearingInr.id, direction: 'DEBIT', amountMinor: 200000n },
        { ledgerAccountId: payableAInr.id, direction: 'CREDIT', amountMinor: 196000n },
        { ledgerAccountId: feeRevInr.id, direction: 'CREDIT', amountMinor: 4000n },
      ],
    });
    assert.equal(dupPost.duplicate, true);
    assert.equal(dupPost.transaction.id, feePost.transaction.id);
  });

  // -------------------------------------------------------------------------
  // 3. Atomic Payment Capture, Outbox Event & Rollback
  // -------------------------------------------------------------------------
  it('atomically commits payment SUCCEEDED, balanced ledger entries, and payment.succeeded outbox event', async () => {
    const res = await request(httpServer)
      .post('/api/payments')
      .set('Authorization', `Bearer ${merchantAToken}`)
      .set('Idempotency-Key', `k_p6_cap_${uid()}`)
      .send({
        orderId: `ord_p6_cap_${uid()}`,
        amountMinor: 200000, // ₹2,000.00
        currency: 'INR',
      })
      .expect(201);

    assert.equal(res.body.status, 'SUCCEEDED');

    const ledgerTxs = await prisma.ledgerTransaction.findMany({
      where: { paymentId: res.body.id },
      include: { entries: true },
    });
    assert.equal(ledgerTxs.length, 1);
    assert.equal(ledgerTxs[0]!.status, 'POSTED');
    assert.equal(ledgerTxs[0]!.transactionType, 'PAYMENT_CAPTURE');
    assert.equal(ledgerTxs[0]!.entries.length, 2);

    const outbox = await prisma.outboxEvent.findMany({
      where: { aggregateType: 'Payment', aggregateId: res.body.id },
    });
    assert.equal(outbox.length, 1);
    assert.equal(outbox[0]!.eventType, 'payment.succeeded');
    assert.equal(outbox[0]!.merchantId, merchantAId);

    // Non-SUCCEEDED payments (FAILURE / UNKNOWN) produce ZERO ledger txs and ZERO outbox events
    const failRes = await request(httpServer)
      .post('/api/payments')
      .set('Authorization', `Bearer ${merchantAToken}`)
      .set('Idempotency-Key', `k_p6_fail_${uid()}`)
      .send({
        orderId: `ord_p6_fail_${uid()}`,
        amountMinor: 50000,
        currency: 'INR',
        metadata: { simulateOutcome: 'FAILURE' },
      })
      .expect(201);
    assert.equal(failRes.body.status, 'FAILED');
    assert.equal(
      await prisma.ledgerTransaction.count({ where: { paymentId: failRes.body.id } }),
      0,
    );
    assert.equal(
      await prisma.outboxEvent.count({ where: { aggregateId: failRes.body.id } }),
      0,
    );
  });

  it('rolls back entire capture transaction if ledger/outbox step fails', async () => {
    // Deactivate Merchant B's INR payable account so ledger entry trigger rejects capture
    const payableB = await prisma.$transaction((tx) =>
      accountService.getOrCreateMerchantPayableAccount(tx, merchantBId, 'INR'),
    );
    await accountService.setAccountActiveStatusAdmin(adminId, payableB.id, false);

    try {
      const orderId = `ord_p6_rb_${uid()}`;
      const res = await request(httpServer)
        .post('/api/payments')
        .set('Authorization', `Bearer ${merchantBToken}`)
        .set('Idempotency-Key', `k_p6_rb_${uid()}`)
        .send({ orderId, amountMinor: 10000, currency: 'INR' });

      assert.ok(res.status >= 400);

      // Payment must NOT be SUCCEEDED; 0 ledger txs; 0 outbox events
      const p = await prisma.payment.findFirstOrThrow({
        where: { merchantId: merchantBId, orderId },
      });
      assert.notEqual(p.status, 'SUCCEEDED');
      assert.equal(
        await prisma.ledgerTransaction.count({ where: { paymentId: p.id } }),
        0,
      );
      assert.equal(
        await prisma.outboxEvent.count({ where: { aggregateId: p.id } }),
        0,
      );
    } finally {
      await accountService.setAccountActiveStatusAdmin(adminId, payableB.id, true);
    }
  });

  // -------------------------------------------------------------------------
  // 4. Concurrent Capture Verification & Reversal
  // -------------------------------------------------------------------------
  it('handles concurrent /verify on UNKNOWN with strictly 1 ledger tx & 1 outbox event, and supports controlled reversal', async () => {
    const unk = await request(httpServer)
      .post('/api/payments')
      .set('Authorization', `Bearer ${merchantAToken}`)
      .set('Idempotency-Key', `k_p6_conc_${uid()}`)
      .send({
        orderId: `ord_p6_conc_${uid()}`,
        amountMinor: 150000,
        currency: 'INR',
        metadata: { simulateOutcome: 'TIMEOUT' },
      })
      .expect(201);
    assert.equal(unk.body.status, 'UNKNOWN');

    mockProvider.setStatusOverride(unk.body.providerRef, 'SUCCESS');

    const [v1, v2, v3] = await Promise.all([
      request(httpServer)
        .post(`/api/payments/${unk.body.id}/verify`)
        .set('Authorization', `Bearer ${merchantAToken}`),
      request(httpServer)
        .post(`/api/payments/${unk.body.id}/verify`)
        .set('Authorization', `Bearer ${merchantAToken}`),
      request(httpServer)
        .post(`/api/payments/${unk.body.id}/verify`)
        .set('Authorization', `Bearer ${merchantAToken}`),
    ]);

    for (const v of [v1, v2, v3]) {
      assert.equal(v.status, 200);
      assert.equal(v.body.status, 'SUCCEEDED');
    }

    const ledgerTxs = await prisma.ledgerTransaction.findMany({
      where: { paymentId: unk.body.id },
      include: { entries: true },
    });
    assert.equal(ledgerTxs.length, 1);
    assert.equal(
      await prisma.outboxEvent.count({ where: { aggregateId: unk.body.id } }),
      1,
    );

    // Reversal via Admin API
    const origTx = ledgerTxs[0]!;
    const revRes = await request(httpServer)
      .post(`/api/ledger/admin/transactions/${origTx.id}/reverse`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ reason: 'Test reversal' })
      .expect(201);
    assert.equal(revRes.body.transactionType, 'REVERSAL');
    assert.equal(revRes.body.reversalOfId, origTx.id);
    assert.equal(revRes.body.entries.length, 2);

    // Concurrent duplicate reversal rejected
    await assert.rejects(() =>
      reversalService.reverseTransaction(adminId, origTx.id, 'Duplicate reversal'),
    );
    await request(httpServer)
      .post(`/api/ledger/admin/transactions/${origTx.id}/reverse`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ reason: 'Duplicate' })
      .expect(409);
  });

  // -------------------------------------------------------------------------
  // 5. Balance Calculation, Ledger APIs, RBAC & Tenant Isolation
  // -------------------------------------------------------------------------
  it('computes accurate balances and enforces RBAC, API scopes, and merchant tenant isolation', async () => {
    const payableB = await prisma.$transaction((tx) =>
      accountService.getOrCreateMerchantPayableAccount(tx, merchantBId, 'INR'),
    );
    const clearingInr = await prisma.$transaction((tx) =>
      accountService.getOrCreateSystemClearingAccount(tx, 'INR'),
    );

    const beforeBal = await balanceService.getAccountBalance(payableB.id, merchantBId);
    await request(httpServer)
      .post('/api/payments')
      .set('Authorization', `Bearer ${merchantBToken}`)
      .set('Idempotency-Key', `k_p6_bal_${uid()}`)
      .send({ orderId: `ord_p6_bal_${uid()}`, amountMinor: 75000, currency: 'INR' })
      .expect(201);

    const afterBal = await balanceService.getAccountBalance(payableB.id, merchantBId);
    assert.equal(afterBal.balanceMinor - beforeBal.balanceMinor, 75000);
    assert.equal(afterBal.normalBalance, 'CREDIT');

    // Merchant A with ledger:read API key can read own accounts
    const accsA = await request(httpServer)
      .get('/api/ledger/accounts')
      .set('x-api-key', merchantALedgerReadKey)
      .expect(200);
    assert.ok(Array.isArray(accsA.body));
    assert.equal(accsA.body.every((a: { merchantId: string; isSystem: boolean }) => a.merchantId === merchantAId && !a.isSystem), true);

    // API key without ledger:read scope -> 403
    await request(httpServer)
      .get('/api/ledger/accounts')
      .set('x-api-key', merchantAPaymentsOnlyKey)
      .expect(403);

    // Merchant A cannot read Merchant B's account or balance -> 404
    await request(httpServer)
      .get(`/api/ledger/accounts/${payableB.id}`)
      .set('Authorization', `Bearer ${merchantAToken}`)
      .expect(404);
    await request(httpServer)
      .get(`/api/ledger/accounts/${payableB.id}/balance`)
      .set('Authorization', `Bearer ${merchantAToken}`)
      .expect(404);

    // Merchant A cannot read system accounts via merchant endpoints -> 404
    await request(httpServer)
      .get(`/api/ledger/accounts/${clearingInr.id}`)
      .set('Authorization', `Bearer ${merchantAToken}`)
      .expect(404);

    // Merchant cannot access ADMIN ledger endpoints -> 403
    await request(httpServer)
      .get(`/api/ledger/admin/accounts/${clearingInr.id}/balance`)
      .set('Authorization', `Bearer ${merchantAToken}`)
      .expect(403);

    // ADMIN can inspect system account balance
    const sysBal = await request(httpServer)
      .get(`/api/ledger/admin/accounts/${clearingInr.id}/balance`)
      .set('Authorization', `Bearer ${adminToken}`)
      .expect(200);
    assert.equal(sysBal.body.normalBalance, 'DEBIT');
    assert.ok(sysBal.body.balanceMinor > 0);

    // System PAYMENT_CLEARING account cannot be deactivated silently
    await request(httpServer)
      .patch(`/api/ledger/admin/accounts/${clearingInr.id}/status`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ isActive: false })
      .expect(409);
  });

  // -------------------------------------------------------------------------
  // 6. Phase 6 Hardening: 5-Point Atomic Capture Failure Injection
  // -------------------------------------------------------------------------
  it('rolls back entire capture transaction on failure at every stage (ledger tx, entry 1, entry 2, POSTED, outbox)', async () => {
    const scenarios = [
      {
        name: 'ledger_tx_create',
        table: 'ledger_transactions',
        timing: 'BEFORE INSERT',
        condition: (corrId: string) =>
          `NEW.transaction_type = 'PAYMENT_CAPTURE' AND NEW.correlation_id = '${corrId}'`,
      },
      {
        name: 'entry_1_insert',
        table: 'ledger_entries',
        timing: 'BEFORE INSERT',
        condition: (corrId: string) =>
          `NEW.direction = 'DEBIT' AND EXISTS (SELECT 1 FROM ledger_transactions t WHERE t.id = NEW.transaction_id AND t.correlation_id = '${corrId}')`,
      },
      {
        name: 'entry_2_insert',
        table: 'ledger_entries',
        timing: 'BEFORE INSERT',
        condition: (corrId: string) =>
          `NEW.direction = 'CREDIT' AND EXISTS (SELECT 1 FROM ledger_transactions t WHERE t.id = NEW.transaction_id AND t.correlation_id = '${corrId}')`,
      },
      {
        name: 'draft_to_posted',
        table: 'ledger_transactions',
        timing: 'BEFORE UPDATE',
        condition: (corrId: string) =>
          `OLD.status = 'DRAFT' AND NEW.status = 'POSTED' AND NEW.correlation_id = '${corrId}'`,
      },
      {
        name: 'outbox_insert',
        table: 'outbox_events',
        timing: 'BEFORE INSERT',
        condition: (corrId: string) =>
          `NEW.event_type = 'payment.succeeded' AND NEW.correlation_id = '${corrId}'`,
      },
    ] as const;

    for (const s of scenarios) {
      const fnName = `fn_test_fail_${s.name}`;
      const trgName = `trg_test_fail_${s.name}`;
      const orderId = `ord_fi_${s.name}_${uid()}`;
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
          .post('/api/payments')
          .set('Authorization', `Bearer ${merchantAToken}`)
          .set('Idempotency-Key', `k_fi_${s.name}_${uid()}`)
          .set('x-correlation-id', corrId)
          .send({ orderId, amountMinor: 10000, currency: 'INR' });

        assert.ok(
          res.status >= 400,
          `Expected failure for ${s.name}, got ${res.status}`,
        );

        const payment = await prisma.payment.findFirstOrThrow({
          where: { merchantId: merchantAId, orderId },
        });
        assert.notEqual(
          payment.status,
          'SUCCEEDED',
          `${s.name}: Payment must not be SUCCEEDED`,
        );

        const txCount = await prisma.ledgerTransaction.count({
          where: { paymentId: payment.id },
        });
        assert.equal(txCount, 0, `${s.name}: Zero ledger transactions allowed`);

        const outboxCount = await prisma.outboxEvent.count({
          where: { aggregateId: payment.id },
        });
        assert.equal(outboxCount, 0, `${s.name}: Zero outbox events allowed`);
      } finally {
        await prisma.$executeRawUnsafe(
          `DROP TRIGGER IF EXISTS ${trgName} ON "${s.table}";`,
        );
        await prisma.$executeRawUnsafe(`DROP FUNCTION IF EXISTS ${fnName}();`);
      }
    }
  });
});
