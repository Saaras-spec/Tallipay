import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import request from 'supertest';
import { prisma, disconnectPrisma } from '@tallipay/database';
import { AppModule } from '../app.module';
import { configureApp } from '../main';

const uid = () => crypto.randomUUID().slice(0, 8);
const STRONG_PW = 'TallipayPass2026!';

describe('Tallipay Phase 10 Webhook Registration, Management & Security Tests', () => {
  let app: INestApplication;
  let httpServer: ReturnType<INestApplication['getHttpServer']>;

  let merchantAToken: string;
  let merchantAId: string;
  let merchantAReadKey: string;
  let merchantAWriteKey: string;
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
    app = await NestFactory.create(AppModule, { logger: false });
    configureApp(app);
    await app.init();
    httpServer = app.getHttpServer();

    const adminEmail = `wh_admin_${uid()}@tallipay.test`;
    const admin = await registerAndLogin(adminEmail);
    await prisma.user.update({
      where: { id: admin.userId },
      data: { role: 'ADMIN' },
    });
    const adminLogin = await request(httpServer)
      .post('/api/auth/login')
      .send({ email: adminEmail, password: STRONG_PW })
      .expect(200);
    const adminToken = adminLogin.body.tokens.accessToken as string;

    const uA = await registerAndLogin(`wh_ma_${uid()}@tallipay.test`);
    const mA = await request(httpServer)
      .post('/api/merchants')
      .set('Authorization', `Bearer ${uA.token}`)
      .send({
        name: `Webhook Merchant A ${uid()}`,
        slug: `wh-ma-${uid()}`,
        contactEmail: `wh-ma-${uid()}@merchant.test`,
        defaultCurrency: 'INR',
      })
      .expect(201);
    merchantAId = mA.body.id;

    await request(httpServer)
      .patch(`/api/merchants/${merchantAId}/status`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ status: 'ACTIVE' })
      .expect(200);

    // Re-login Merchant A to get MERCHANT role token
    const mAUser = await prisma.user.findUniqueOrThrow({ where: { id: uA.userId } });
    const loginA = await request(httpServer)
      .post('/api/auth/login')
      .send({ email: mAUser.email, password: STRONG_PW })
      .expect(200);
    merchantAToken = loginA.body.tokens.accessToken;

    const kRead = await request(httpServer)
      .post('/api/merchants/api-keys')
      .set('Authorization', `Bearer ${merchantAToken}`)
      .send({ name: 'wh-read', scopes: ['webhooks:read'] })
      .expect(201);
    merchantAReadKey = kRead.body.apiKey;

    const kWrite = await request(httpServer)
      .post('/api/merchants/api-keys')
      .set('Authorization', `Bearer ${merchantAToken}`)
      .send({ name: 'wh-write', scopes: ['webhooks:read', 'webhooks:write'] })
      .expect(201);
    merchantAWriteKey = kWrite.body.apiKey;

    const uB = await registerAndLogin(`wh_mb_${uid()}@tallipay.test`);
    const mB = await request(httpServer)
      .post('/api/merchants')
      .set('Authorization', `Bearer ${uB.token}`)
      .send({
        name: `Webhook Merchant B ${uid()}`,
        slug: `wh-mb-${uid()}`,
        contactEmail: `wh-mb-${uid()}@merchant.test`,
        defaultCurrency: 'INR',
      })
      .expect(201);
    merchantBId = mB.body.id;

    await request(httpServer)
      .patch(`/api/merchants/${merchantBId}/status`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ status: 'ACTIVE' })
      .expect(200);

    const mBUser = await prisma.user.findUniqueOrThrow({ where: { id: uB.userId } });
    const loginB = await request(httpServer)
      .post('/api/auth/login')
      .send({ email: mBUser.email, password: STRONG_PW })
      .expect(200);
    merchantBToken = loginB.body.tokens.accessToken;
  });

  after(async () => {
    await app.close();
    await disconnectPrisma();
  });

  it('registers, retrieves, updates, disables, rotates secret, and safely deletes/deactivates endpoints without exposing secrets', async () => {
    const createRes = await request(httpServer)
      .post('/api/webhooks/endpoints')
      .set('x-api-key', merchantAWriteKey)
      .send({
        url: 'https://webhooks.example.com/tallipay',
        subscribedEvents: ['payment.succeeded'],
      })
      .expect(201);

    const endpointId = createRes.body.id as string;
    assert.ok(createRes.body.secret.startsWith('whsec_'));
    assert.equal(createRes.body.secretVersion, 1);
    assert.equal(createRes.body.isActive, true);
    assert.equal(createRes.body.secretEncrypted, undefined);

    // Subsequent GET must never expose secret or secretEncrypted
    const getRes = await request(httpServer)
      .get(`/api/webhooks/endpoints/${endpointId}`)
      .set('x-api-key', merchantAReadKey)
      .expect(200);
    assert.equal(getRes.body.secret, undefined);
    assert.equal(getRes.body.secretEncrypted, undefined);
    assert.equal(getRes.body.previousSecretEncrypted, undefined);

    // List endpoints
    const listRes = await request(httpServer)
      .get('/api/webhooks/endpoints?page=1&limit=10')
      .set('x-api-key', merchantAReadKey)
      .expect(200);
    assert.ok(listRes.body.items.some((i: { id: string }) => i.id === endpointId));

    // Update URL, subscriptions, and disable
    const patchRes = await request(httpServer)
      .patch(`/api/webhooks/endpoints/${endpointId}`)
      .set('Authorization', `Bearer ${merchantAToken}`)
      .send({
        url: 'https://webhooks.example.com/v2/tallipay',
        subscribedEvents: ['payment.succeeded', 'payment.refunded'],
        isActive: false,
      })
      .expect(200);
    assert.equal(patchRes.body.url, 'https://webhooks.example.com/v2/tallipay');
    assert.deepEqual(patchRes.body.subscribedEvents, [
      'payment.succeeded',
      'payment.refunded',
    ]);
    assert.equal(patchRes.body.isActive, false);

    // Rotate secret
    const rotRes = await request(httpServer)
      .post(`/api/webhooks/endpoints/${endpointId}/rotate-secret`)
      .set('x-api-key', merchantAWriteKey)
      .send({ gracePeriodSeconds: 1800 })
      .expect(200);
    assert.ok(rotRes.body.secret.startsWith('whsec_'));
    assert.notEqual(rotRes.body.secret, createRes.body.secret);
    assert.equal(rotRes.body.secretVersion, 2);
    assert.ok(rotRes.body.previousSecretExpiresAt !== null);

    // Read-only API key cannot mutate endpoints
    await request(httpServer)
      .patch(`/api/webhooks/endpoints/${endpointId}`)
      .set('x-api-key', merchantAReadKey)
      .send({ isActive: true })
      .expect(403);

    // Delete endpoint with 0 deliveries -> hard deleted
    const delRes = await request(httpServer)
      .delete(`/api/webhooks/endpoints/${endpointId}`)
      .set('Authorization', `Bearer ${merchantAToken}`)
      .expect(200);
    assert.equal(delRes.body.deleted, true);

    await request(httpServer)
      .get(`/api/webhooks/endpoints/${endpointId}`)
      .set('Authorization', `Bearer ${merchantAToken}`)
      .expect(404);
  });

  it('rejects invalid URLs, SSRF targets, invalid event subscriptions, and cross-merchant access', async () => {
    const ssrfUrls = [
      'ftp://webhooks.example.com/hook',
      'http://localhost:8080/hook',
      'http://127.0.0.1:9000/hook',
      'http://10.0.0.5/hook',
      'http://172.16.0.1/hook',
      'http://192.168.1.10/hook',
      'http://169.254.169.254/latest/meta-data/',
      'http://[::1]:8080/hook',
      'http://[fd00:ec2::254]/latest/meta-data/',
      'https://user:pass@webhooks.example.com/hook',
    ];

    for (const url of ssrfUrls) {
      await request(httpServer)
        .post('/api/webhooks/endpoints')
        .set('Authorization', `Bearer ${merchantAToken}`)
        .send({ url, subscribedEvents: ['payment.succeeded'] })
        .expect(400);
    }

    // Invalid event subscription
    await request(httpServer)
      .post('/api/webhooks/endpoints')
      .set('Authorization', `Bearer ${merchantAToken}`)
      .send({
        url: 'https://webhooks.example.com/hook',
        subscribedEvents: ['payment.hacked'],
      })
      .expect(400);

    // Cross-merchant isolation
    const epA = await request(httpServer)
      .post('/api/webhooks/endpoints')
      .set('Authorization', `Bearer ${merchantAToken}`)
      .send({
        url: 'https://merchant-a.example.com/hook',
        subscribedEvents: ['payment.succeeded'],
      })
      .expect(201);

    await request(httpServer)
      .get(`/api/webhooks/endpoints/${epA.body.id}`)
      .set('Authorization', `Bearer ${merchantBToken}`)
      .expect(404);

    await request(httpServer)
      .patch(`/api/webhooks/endpoints/${epA.body.id}`)
      .set('Authorization', `Bearer ${merchantBToken}`)
      .send({ isActive: false })
      .expect(404);

    await request(httpServer)
      .post(`/api/webhooks/endpoints/${epA.body.id}/rotate-secret`)
      .set('Authorization', `Bearer ${merchantBToken}`)
      .send({ gracePeriodSeconds: 60 })
      .expect(404);
  });

  it('lists deliveries, preserves history on manual redelivery, rejects duplicate redelivery, and blocks cross-merchant delivery access', async () => {
    const ep = await request(httpServer)
      .post('/api/webhooks/endpoints')
      .set('Authorization', `Bearer ${merchantAToken}`)
      .send({
        url: 'https://merchant-a-del.example.com/hook',
        subscribedEvents: ['payment.succeeded'],
      })
      .expect(201);

    const outbox = await prisma.outboxEvent.create({
      data: {
        merchantId: merchantAId,
        aggregateType: 'Payment',
        aggregateId: crypto.randomUUID(),
        eventType: 'payment.succeeded',
        correlationId: `corr_wh_${uid()}`,
        payload: { paymentId: crypto.randomUUID(), amountMinor: 1000, currency: 'INR' },
      },
    });

    const delivery = await prisma.webhookDelivery.create({
      data: {
        endpointId: ep.body.id,
        merchantId: merchantAId,
        outboxEventId: outbox.id,
        eventType: 'payment.succeeded',
        payload: { eventId: outbox.id },
        status: 'FAILED',
        attemptCount: 3,
        lastHttpStatus: 500,
        lastError: 'HTTP 500',
        attemptHistory: [{ attemptNumber: 1, httpStatus: 500, outcome: 'RETRY_SCHEDULED' }],
      },
    });

    // List deliveries filtered by status & eventType
    const listRes = await request(httpServer)
      .get('/api/webhooks/deliveries?status=FAILED&eventType=payment.succeeded')
      .set('x-api-key', merchantAReadKey)
      .expect(200);
    assert.ok(listRes.body.items.some((d: { id: string }) => d.id === delivery.id));

    // Cross-merchant delivery access blocked
    await request(httpServer)
      .get(`/api/webhooks/deliveries/${delivery.id}`)
      .set('Authorization', `Bearer ${merchantBToken}`)
      .expect(404);

    // Manual redelivery transitions FAILED -> PENDING while preserving attemptCount & attemptHistory
    const redelRes = await request(httpServer)
      .post(`/api/webhooks/deliveries/${delivery.id}/redeliver`)
      .set('x-api-key', merchantAWriteKey)
      .expect(200);
    assert.equal(redelRes.body.status, 'PENDING');
    assert.equal(redelRes.body.attemptCount, 3);
    assert.equal(redelRes.body.attemptHistory.length, 1);

    // Duplicate redelivery while PENDING returns 409 Conflict
    await request(httpServer)
      .post(`/api/webhooks/deliveries/${delivery.id}/redeliver`)
      .set('x-api-key', merchantAWriteKey)
      .expect(409);

    // Deleting an endpoint with existing deliveries soft-deactivates it instead of destroying history
    const delWithHistory = await request(httpServer)
      .delete(`/api/webhooks/endpoints/${ep.body.id}`)
      .set('Authorization', `Bearer ${merchantAToken}`)
      .expect(200);
    assert.equal(delWithHistory.body.deleted, false);
    assert.equal(delWithHistory.body.isActive, false);
  });

  it('serializes concurrent secret rotations, rejects SUCCEEDED redelivery, and blocks concurrent manual redelivery', async () => {
    const ep = await request(httpServer)
      .post('/api/webhooks/endpoints')
      .set('Authorization', `Bearer ${merchantAToken}`)
      .send({
        url: 'https://concurrent-audit.example.com/hook',
        subscribedEvents: ['payment.succeeded'],
      })
      .expect(201);

    // Concurrent secret rotations must serialize cleanly (versions 2 and 3)
    const [r1, r2] = await Promise.all([
      request(httpServer)
        .post(`/api/webhooks/endpoints/${ep.body.id}/rotate-secret`)
        .set('Authorization', `Bearer ${merchantAToken}`)
        .send({ gracePeriodSeconds: 300 }),
      request(httpServer)
        .post(`/api/webhooks/endpoints/${ep.body.id}/rotate-secret`)
        .set('Authorization', `Bearer ${merchantAToken}`)
        .send({ gracePeriodSeconds: 300 }),
    ]);
    assert.equal(r1.status, 200);
    assert.equal(r2.status, 200);
    assert.deepEqual([r1.body.secretVersion, r2.body.secretVersion].sort(), [2, 3]);

    // SUCCEEDED delivery cannot be manually redelivered (409 Conflict)
    const outboxOk = await prisma.outboxEvent.create({
      data: {
        merchantId: merchantAId,
        aggregateType: 'Payment',
        aggregateId: crypto.randomUUID(),
        eventType: 'payment.succeeded',
        correlationId: `corr_ok_${uid()}`,
        payload: { paymentId: crypto.randomUUID(), amountMinor: 1000, currency: 'INR' },
      },
    });
    const okDelivery = await prisma.webhookDelivery.create({
      data: {
        endpointId: ep.body.id,
        merchantId: merchantAId,
        outboxEventId: outboxOk.id,
        eventType: 'payment.succeeded',
        status: 'SUCCEEDED',
        attemptCount: 1,
      },
    });
    await request(httpServer)
      .post(`/api/webhooks/deliveries/${okDelivery.id}/redeliver`)
      .set('Authorization', `Bearer ${merchantAToken}`)
      .expect(409);

    // Concurrent manual redelivery on FAILED -> one 200, one 409
    const outboxFail = await prisma.outboxEvent.create({
      data: {
        merchantId: merchantAId,
        aggregateType: 'Payment',
        aggregateId: crypto.randomUUID(),
        eventType: 'payment.succeeded',
        correlationId: `corr_cf_${uid()}`,
        payload: { paymentId: crypto.randomUUID(), amountMinor: 1000, currency: 'INR' },
      },
    });
    const failDelivery = await prisma.webhookDelivery.create({
      data: {
        endpointId: ep.body.id,
        merchantId: merchantAId,
        outboxEventId: outboxFail.id,
        eventType: 'payment.succeeded',
        status: 'FAILED',
        attemptCount: 2,
      },
    });
    const [rd1, rd2] = await Promise.all([
      request(httpServer)
        .post(`/api/webhooks/deliveries/${failDelivery.id}/redeliver`)
        .set('Authorization', `Bearer ${merchantAToken}`),
      request(httpServer)
        .post(`/api/webhooks/deliveries/${failDelivery.id}/redeliver`)
        .set('Authorization', `Bearer ${merchantAToken}`),
    ]);
    assert.deepEqual([rd1.status, rd2.status].sort(), [200, 409]);

    // Verify signingSecretEncrypted is never exposed in delivery APIs and manual redelivery
    // updates the delivery's secretVersion to the endpoint's current secretVersion (3)
    const winner = rd1.status === 200 ? rd1 : rd2;
    assert.equal(winner.body.signingSecretEncrypted, undefined);
    assert.equal(winner.body.secretVersion, 3);

    const getDel = await request(httpServer)
      .get(`/api/webhooks/deliveries/${failDelivery.id}`)
      .set('Authorization', `Bearer ${merchantAToken}`)
      .expect(200);
    assert.equal(getDel.body.signingSecretEncrypted, undefined);
  });
});
