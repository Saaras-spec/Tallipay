import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import jwt from 'jsonwebtoken';
import request from 'supertest';
import { prisma, disconnectPrisma } from '@tallipay/database';
import { AppModule } from '../app.module';
import { configureApp } from '../main';
import { scrubSensitiveMetadata } from '../modules/audit/audit.module';
import { sha256Hex } from '../modules/auth/auth.service';

const uid = () => crypto.randomUUID().slice(0, 8);
const STRONG_PW = 'TallipayPass2026!';

describe('Tallipay Phase 4 Auth, RBAC, Tenant Isolation & API Key Tests', () => {
  let app: INestApplication;
  let httpServer: ReturnType<INestApplication['getHttpServer']>;

  before(async () => {
    process.env.JWT_ACCESS_SECRET =
      process.env.JWT_ACCESS_SECRET ??
      'test_tallipay_jwt_access_secret_min_32_characters_long';
    process.env.JWT_ISSUER = 'tallipay-api';
    process.env.JWT_AUDIENCE = 'tallipay-clients';
    // Allow multiple test-user registrations in this suite without hitting the 5/min IP cap;
    // the dedicated rate-limit test below explicitly tests the default 10/min login cap.
    process.env.THROTTLE_REGISTER_LIMIT = '50';

    app = await NestFactory.create(AppModule, { logger: false });
    configureApp(app);
    await app.init();
    httpServer = app.getHttpServer();
  });

  after(async () => {
    await app.close();
    await disconnectPrisma();
  });

  // -------------------------------------------------------------------------
  // Unit tests: credential scrubbing & hashing helpers
  // -------------------------------------------------------------------------
  it('[Unit] scrubs sensitive credentials recursively from audit metadata', () => {
    const scrubbed = scrubSensitiveMetadata({
      action: 'test',
      password: 'secret-password',
      nested: {
        refreshToken: 'rt_123',
        apiKey: 'tp_live_abc',
        safeField: 'ok',
      },
    }) as Record<string, unknown>;

    assert.equal(scrubbed.password, '[REDACTED]');
    assert.equal((scrubbed.nested as Record<string, unknown>).refreshToken, '[REDACTED]');
    assert.equal((scrubbed.nested as Record<string, unknown>).apiKey, '[REDACTED]');
    assert.equal((scrubbed.nested as Record<string, unknown>).safeField, 'ok');
  });

  // -------------------------------------------------------------------------
  // Authentication & Refresh Token Lifecycle
  // -------------------------------------------------------------------------
  it('registers a new CUSTOMER, prevents duplicate email, and blocks role self-elevation', async () => {
    const email = `cust_${uid()}@tallipay.test`;

    // Attempt self-elevation to ADMIN -> rejected by strict Zod schema
    await request(httpServer)
      .post('/api/auth/register')
      .send({ email, password: STRONG_PW, role: 'ADMIN' })
      .expect(400);

    const res = await request(httpServer)
      .post('/api/auth/register')
      .send({ email, password: STRONG_PW })
      .expect(201);

    assert.equal(res.body.user.email, email);
    assert.equal(res.body.user.role, 'CUSTOMER');
    assert.equal(res.body.user.passwordHash, undefined);
    assert.ok(res.body.tokens.accessToken);
    assert.ok(res.body.tokens.refreshToken);

    // Duplicate email -> 409
    await request(httpServer)
      .post('/api/auth/register')
      .send({ email, password: STRONG_PW })
      .expect(409);
  });

  it('logs in, rejects wrong password generically, rejects expired/invalid JWTs', async () => {
    const email = `login_${uid()}@tallipay.test`;
    await request(httpServer)
      .post('/api/auth/register')
      .send({ email, password: STRONG_PW })
      .expect(201);

    // Wrong password -> 401 generic
    const badPw = await request(httpServer)
      .post('/api/auth/login')
      .send({ email, password: 'WrongPassword123!' })
      .expect(401);
    assert.equal(badPw.body.message, 'Invalid credentials');

    // Unknown user -> same generic 401
    const badUser = await request(httpServer)
      .post('/api/auth/login')
      .send({ email: `missing_${uid()}@tallipay.test`, password: STRONG_PW })
      .expect(401);
    assert.equal(badUser.body.message, 'Invalid credentials');

    // Valid login
    const loginRes = await request(httpServer)
      .post('/api/auth/login')
      .send({ email, password: STRONG_PW })
      .expect(200);
    const accessToken = loginRes.body.tokens.accessToken as string;

    // Missing auth -> 401
    await request(httpServer).get('/api/auth/me').expect(401);

    // Invalid JWT signature -> 401
    const badSigToken = jwt.sign(
      { sub: loginRes.body.user.id, email, role: 'CUSTOMER', tv: 0 },
      'wrong_secret_wrong_secret_wrong_secret_1234',
      { issuer: 'tallipay-api', audience: 'tallipay-clients', expiresIn: 60 },
    );
    await request(httpServer)
      .get('/api/auth/me')
      .set('Authorization', `Bearer ${badSigToken}`)
      .expect(401);

    // Expired JWT -> 401
    const expiredToken = jwt.sign(
      { sub: loginRes.body.user.id, email, role: 'CUSTOMER', tv: 0 },
      process.env.JWT_ACCESS_SECRET!,
      { issuer: 'tallipay-api', audience: 'tallipay-clients', expiresIn: -10 },
    );
    await request(httpServer)
      .get('/api/auth/me')
      .set('Authorization', `Bearer ${expiredToken}`)
      .expect(401);

    // Valid JWT -> 200
    const meRes = await request(httpServer)
      .get('/api/auth/me')
      .set('Authorization', `Bearer ${accessToken}`)
      .expect(200);
    assert.equal(meRes.body.user.email, email);
  });

  it('rotates refresh token, detects reuse attack & revokes family + access JWT', async () => {
    const email = `rot_${uid()}@tallipay.test`;
    const reg = await request(httpServer)
      .post('/api/auth/register')
      .send({ email, password: STRONG_PW })
      .expect(201);

    const rt1 = reg.body.tokens.refreshToken as string;
    const at1 = reg.body.tokens.accessToken as string;

    // Rotate rt1 -> rt2
    const rot1 = await request(httpServer)
      .post('/api/auth/refresh')
      .send({ refreshToken: rt1 })
      .expect(200);
    const rt2 = rot1.body.tokens.refreshToken as string;
    const at2 = rot1.body.tokens.accessToken as string;
    assert.notEqual(rt1, rt2);

    // Replay rt1 -> reuse detected -> 401 & revokes entire family + bumps tokenVersion
    await request(httpServer)
      .post('/api/auth/refresh')
      .send({ refreshToken: rt1 })
      .expect(401);

    // rt2 in the same family is now also revoked!
    await request(httpServer)
      .post('/api/auth/refresh')
      .send({ refreshToken: rt2 })
      .expect(401);

    // Existing access tokens (at1, at2) are also invalidated immediately via tokenVersion
    await request(httpServer)
      .get('/api/auth/me')
      .set('Authorization', `Bearer ${at1}`)
      .expect(401);
    await request(httpServer)
      .get('/api/auth/me')
      .set('Authorization', `Bearer ${at2}`)
      .expect(401);

    // Audit log recorded reuse detection
    const reuseAudit = await prisma.auditLog.findFirst({
      where: { actorUserId: reg.body.user.id, action: 'auth.refresh.reuse_detected' },
    });
    assert.ok(reuseAudit);
  });

  it('rejects expired refresh token and supports logout / logout-all', async () => {
    const email = `logout_${uid()}@tallipay.test`;
    const reg = await request(httpServer)
      .post('/api/auth/register')
      .send({ email, password: STRONG_PW })
      .expect(201);

    const userId = reg.body.user.id as string;
    const rt = reg.body.tokens.refreshToken as string;
    const at = reg.body.tokens.accessToken as string;

    // Logout revokes single refresh token
    await request(httpServer)
      .post('/api/auth/logout')
      .set('Authorization', `Bearer ${at}`)
      .send({ refreshToken: rt })
      .expect(204);

    await request(httpServer)
      .post('/api/auth/refresh')
      .send({ refreshToken: rt })
      .expect(401);

    // New login -> logout-all invalidates both refresh & access tokens
    const login2 = await request(httpServer)
      .post('/api/auth/login')
      .send({ email, password: STRONG_PW })
      .expect(200);
    await request(httpServer)
      .post('/api/auth/logout-all')
      .set('Authorization', `Bearer ${login2.body.tokens.accessToken}`)
      .expect(204);

    await request(httpServer)
      .get('/api/auth/me')
      .set('Authorization', `Bearer ${login2.body.tokens.accessToken}`)
      .expect(401);

    // Expired refresh token in DB
    const expiredRaw = crypto.randomBytes(48).toString('base64url');
    await prisma.refreshToken.create({
      data: {
        userId,
        familyId: crypto.randomUUID(),
        tokenHash: sha256Hex(expiredRaw),
        createdAt: new Date(Date.now() - 120_000),
        expiresAt: new Date(Date.now() - 60_000),
      },
    });
    await request(httpServer)
      .post('/api/auth/refresh')
      .send({ refreshToken: expiredRaw })
      .expect(401);
  });

  // -------------------------------------------------------------------------
  // RBAC, Merchant Tenant Isolation & API Keys
  // -------------------------------------------------------------------------
  it('enforces RBAC, strict merchant tenant isolation, and API key security', async () => {
    // Create Admin directly in DB (admins cannot self-register)
    const adminEmail = `admin_${uid()}@tallipay.test`;
    const custReg = await request(httpServer)
      .post('/api/auth/register')
      .send({ email: adminEmail, password: STRONG_PW })
      .expect(201);
    await prisma.user.update({
      where: { id: custReg.body.user.id },
      data: { role: 'ADMIN' },
    });
    const adminLogin = await request(httpServer)
      .post('/api/auth/login')
      .send({ email: adminEmail, password: STRONG_PW })
      .expect(200);
    const adminToken = adminLogin.body.tokens.accessToken as string;

    // Plain CUSTOMER cannot access merchant-only endpoints
    const plainCust = await request(httpServer)
      .post('/api/auth/register')
      .send({ email: `plain_${uid()}@tallipay.test`, password: STRONG_PW })
      .expect(201);
    await request(httpServer)
      .get('/api/merchants/me')
      .set('Authorization', `Bearer ${plainCust.body.tokens.accessToken}`)
      .expect(403);

    // Register Merchant A and Merchant B owners
    const ownerA = await request(httpServer)
      .post('/api/auth/register')
      .send({ email: `ownA_${uid()}@tallipay.test`, password: STRONG_PW })
      .expect(201);
    const ownerB = await request(httpServer)
      .post('/api/auth/register')
      .send({ email: `ownB_${uid()}@tallipay.test`, password: STRONG_PW })
      .expect(201);

    const merchA = await request(httpServer)
      .post('/api/merchants')
      .set('Authorization', `Bearer ${ownerA.body.tokens.accessToken}`)
      .send({
        name: 'Merchant Alpha',
        slug: `alpha-${uid()}`,
        contactEmail: 'ops@alpha.test',
        defaultCurrency: 'INR',
      })
      .expect(201);
    assert.equal(merchA.body.status, 'PENDING_REVIEW');

    const merchB = await request(httpServer)
      .post('/api/merchants')
      .set('Authorization', `Bearer ${ownerB.body.tokens.accessToken}`)
      .send({
        name: 'Merchant Beta',
        slug: `beta-${uid()}`,
        contactEmail: 'ops@beta.test',
        defaultCurrency: 'INR',
      })
      .expect(201);

    // Re-login owners to obtain MERCHANT-role JWTs
    const loginA = await request(httpServer)
      .post('/api/auth/login')
      .send({ email: ownerA.body.user.email, password: STRONG_PW })
      .expect(200);
    const tokenA = loginA.body.tokens.accessToken as string;

    const loginB = await request(httpServer)
      .post('/api/auth/login')
      .send({ email: ownerB.body.user.email, password: STRONG_PW })
      .expect(200);
    const tokenB = loginB.body.tokens.accessToken as string;

    // MERCHANT cannot modify their own status or access ADMIN endpoints
    await request(httpServer)
      .patch('/api/merchants/me')
      .set('Authorization', `Bearer ${tokenA}`)
      .send({ status: 'ACTIVE' })
      .expect(400);

    await request(httpServer)
      .patch(`/api/merchants/${merchA.body.id}/status`)
      .set('Authorization', `Bearer ${tokenA}`)
      .send({ status: 'ACTIVE' })
      .expect(403);

    await request(httpServer)
      .get(`/api/merchants/${merchB.body.id}`)
      .set('Authorization', `Bearer ${tokenA}`)
      .expect(403);

    // ADMIN activates both merchants
    await request(httpServer)
      .patch(`/api/merchants/${merchA.body.id}/status`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ status: 'ACTIVE', reason: 'KYC verified' })
      .expect(200);
    await request(httpServer)
      .patch(`/api/merchants/${merchB.body.id}/status`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ status: 'ACTIVE', reason: 'KYC verified' })
      .expect(200);

    // Merchant B creates an API key
    const keyBRes = await request(httpServer)
      .post('/api/merchants/api-keys')
      .set('Authorization', `Bearer ${tokenB}`)
      .send({
        name: 'Beta Read Key',
        scopes: ['merchant:read'],
      })
      .expect(201);
    const rawKeyB = keyBRes.body.apiKey as string;
    assert.ok(rawKeyB.startsWith('tp_live_'));

    // Plaintext key is NEVER stored in DB or returned in list
    const storedKeyB = await prisma.apiKey.findUniqueOrThrow({
      where: { id: keyBRes.body.id },
    });
    assert.notEqual(storedKeyB.keyHash, rawKeyB);
    assert.equal(storedKeyB.keyHash, sha256Hex(rawKeyB));

    const listB = await request(httpServer)
      .get('/api/merchants/api-keys')
      .set('Authorization', `Bearer ${tokenB}`)
      .expect(200);
    assert.equal(listB.body[0].apiKey, undefined);
    assert.equal(listB.body[0].keyHash, undefined);

    // Cross-merchant isolation: Merchant A cannot access Merchant B's profile, keys, users, or audit logs
    await request(httpServer)
      .get('/api/merchants/me')
      .set('Authorization', `Bearer ${tokenA}`)
      .set('x-merchant-id', merchB.body.id)
      .expect(403);

    await request(httpServer)
      .get(`/api/merchants/api-keys/${keyBRes.body.id}`)
      .set('Authorization', `Bearer ${tokenA}`)
      .expect(404);

    await request(httpServer)
      .delete(`/api/merchants/api-keys/${keyBRes.body.id}`)
      .set('Authorization', `Bearer ${tokenA}`)
      .expect(404);

    await request(httpServer)
      .patch(`/api/merchants/users/${ownerB.body.user.id}`)
      .set('Authorization', `Bearer ${tokenA}`)
      .send({ role: 'VIEWER' })
      .expect(404);

    await request(httpServer)
      .get('/api/merchants/audit-logs')
      .set('Authorization', `Bearer ${tokenA}`)
      .set('x-merchant-id', merchB.body.id)
      .expect(403);

    // API Key authentication & scope enforcement
    const apiKeyMe = await request(httpServer)
      .get('/api/merchants/me')
      .set('x-api-key', rawKeyB)
      .expect(200);
    assert.equal(apiKeyMe.body.id, merchB.body.id);

    // API key cannot spoof another merchant
    await request(httpServer)
      .get('/api/merchants/me')
      .set('x-api-key', rawKeyB)
      .set('x-merchant-id', merchA.body.id)
      .expect(403);

    // Scope enforcement: Beta Read Key only has merchant:read, not api_keys:read
    await request(httpServer)
      .get('/api/merchants/api-keys')
      .set('x-api-key', rawKeyB)
      .expect(403);

    // API key cannot access JWT-only endpoints
    await request(httpServer)
      .post('/api/merchants/api-keys')
      .set('x-api-key', rawKeyB)
      .send({ name: 'Escalated', scopes: ['merchant:read'] })
      .expect(403);

    // Invalid API key -> 401
    await request(httpServer)
      .get('/api/merchants/me')
      .set('x-api-key', 'tp_live_000000000000_ffffffffffffffffffffffffffffffffffffffffffffffff')
      .expect(401);

    // Rotate API key -> old key invalid, new key works
    const rotKeyRes = await request(httpServer)
      .post(`/api/merchants/api-keys/${keyBRes.body.id}/rotate`)
      .set('Authorization', `Bearer ${tokenB}`)
      .expect(201);
    const newRawKeyB = rotKeyRes.body.apiKey as string;
    assert.notEqual(newRawKeyB, rawKeyB);

    await request(httpServer)
      .get('/api/merchants/me')
      .set('x-api-key', rawKeyB)
      .expect(401);

    await request(httpServer)
      .get('/api/merchants/me')
      .set('x-api-key', newRawKeyB)
      .expect(200);

    // Revoke rotated key -> rejected
    await request(httpServer)
      .delete(`/api/merchants/api-keys/${rotKeyRes.body.id}`)
      .set('Authorization', `Bearer ${tokenB}`)
      .expect(204);

    await request(httpServer)
      .get('/api/merchants/me')
      .set('x-api-key', newRawKeyB)
      .expect(401);

    // Expired API key -> rejected
    const expKeyRes = await request(httpServer)
      .post('/api/merchants/api-keys')
      .set('Authorization', `Bearer ${tokenB}`)
      .send({
        name: 'Expiring Key',
        scopes: ['merchant:read'],
        expiresAt: new Date(Date.now() - 5000).toISOString(),
      })
      .expect(201);
    await request(httpServer)
      .get('/api/merchants/me')
      .set('x-api-key', expKeyRes.body.apiKey)
      .expect(401);

    // Audit records never contain credentials
    const audits = await prisma.auditLog.findMany({
      where: { merchantId: merchB.body.id },
    });
    assert.ok(audits.length >= 3);
    for (const a of audits) {
      const serialized = JSON.stringify(a.metadata ?? {});
      assert.equal(serialized.includes(rawKeyB), false);
      assert.equal(serialized.includes(newRawKeyB), false);
      assert.equal(serialized.includes(STRONG_PW), false);
    }
  });

  // -------------------------------------------------------------------------
  // Rate Limiting (isolated NestJS app instance to keep throttle counter clean)
  // -------------------------------------------------------------------------
  it('enforces rate limiting (HTTP 429) on authentication endpoints', async () => {
    const throttledApp = await NestFactory.create(AppModule, { logger: false });
    configureApp(throttledApp);
    await throttledApp.init();
    const server = throttledApp.getHttpServer();

    try {
      const email = `rl_${uid()}@tallipay.test`;
      // Login throttle limit is 10 per 60s
      for (let i = 0; i < 10; i++) {
        await request(server)
          .post('/api/auth/login')
          .send({ email, password: 'WrongPassword1!' })
          .expect(401);
      }

      await request(server)
        .post('/api/auth/login')
        .send({ email, password: 'WrongPassword1!' })
        .expect(429);
    } finally {
      await throttledApp.close();
    }
  });
});
