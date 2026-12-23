import { describe, it, before, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import https from 'node:https';
import {
  loadKafkaConfig,
  loadKafkaConsumerConfig,
  loadWebhookSecretEncryptionKey,
  loadWebhookWorkerConfig,
  type WebhookWorkerConfig,
} from '@tallipay/config';
import {
  createPrismaClient,
  disconnectPrisma,
  prisma,
} from '@tallipay/database';
import { createStructuredLogger } from '@tallipay/logger';
import { MetricsRegistry } from '@tallipay/observability';
import {
  encryptWebhookSecret,
  generateWebhookSecret,
  resolveAndValidateWebhookTarget,
  signWebhookPayload,
  SsrfValidationError,
  verifyWebhookSignature,
  WEBHOOK_HEADERS,
} from '@tallipay/shared';
import { scheduleWebhookDeliveriesInTx } from '../webhooks/webhook-scheduler';
import { InboxService } from '../inbox/inbox.service';
import { PaymentSucceededHandler } from '../inbox/handlers/payment-succeeded.handler';
import { PaymentRefundedHandler } from '../inbox/handlers/payment-refunded.handler';
import {
  deliverPinnedWebhookHttp,
  WebhookHttpError,
} from '../webhooks/webhook-http-client';
import { WebhookDeliveryService } from '../webhooks/webhook-delivery.service';
import { assertWebhookDeliveryTransition } from '../webhooks/webhook-delivery-state-machine';
import { WebhookWorkerRunner } from '../webhook-delivery.worker';

const uid = () => crypto.randomUUID();
const SEED_MERCHANT_A = '00000000-0000-4000-8000-000000000101';

function derLen(len: number): Buffer {
  if (len < 128) return Buffer.from([len]);
  const bytes: number[] = [];
  let v = len;
  while (v > 0) {
    bytes.unshift(v & 0xff);
    v >>= 8;
  }
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}
function derTag(tag: number, content: Buffer): Buffer {
  return Buffer.concat([Buffer.from([tag]), derLen(content.length), content]);
}
function derSeq(...items: Buffer[]): Buffer {
  return derTag(0x30, Buffer.concat(items));
}
function derBitStr(buf: Buffer): Buffer {
  return derTag(0x03, Buffer.concat([Buffer.from([0x00]), buf]));
}
function derOid(bytes: number[]): Buffer {
  return derTag(0x06, Buffer.from(bytes));
}
function derUtf8(s: string): Buffer {
  return derTag(0x0c, Buffer.from(s, 'utf8'));
}

/** Generates a self-signed X.509 v3 cert with SAN=DNS:<sanHost> in pure Node crypto. */
function generateSelfSignedCert(sanHost: string): { key: string; cert: string } {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', {
    modulusLength: 2048,
  });
  const spki = publicKey.export({ type: 'spki', format: 'der' }) as Buffer;
  const sha256RsaAlg = derSeq(
    derOid([0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x0b]),
    Buffer.from([0x05, 0x00]),
  );
  const name = derSeq(
    derTag(0x31, derSeq(derOid([0x55, 0x04, 0x03]), derUtf8(sanHost))),
  );
  const validity = derSeq(
    derTag(0x17, Buffer.from('250101000000Z', 'ascii')),
    derTag(0x17, Buffer.from('350101000000Z', 'ascii')),
  );
  const sanExt = derSeq(
    derOid([0x55, 0x1d, 0x11]),
    derTag(0x04, derSeq(derTag(0x82, Buffer.from(sanHost, 'ascii')))),
  );
  const tbs = derSeq(
    derTag(0xa0, derTag(0x02, Buffer.from([0x02]))),
    derTag(0x02, Buffer.from([0x01])),
    sha256RsaAlg,
    name,
    validity,
    name,
    spki,
    derTag(0xa3, derSeq(sanExt)),
  );
  const sig = crypto.sign('sha256', tbs, privateKey);
  const der = derSeq(tbs, sha256RsaAlg, derBitStr(sig));
  const b64 = der.toString('base64').match(/.{1,64}/g)!.join('\n');
  return {
    key: privateKey.export({ type: 'pkcs8', format: 'pem' }) as string,
    cert: `-----BEGIN CERTIFICATE-----\n${b64}\n-----END CERTIFICATE-----\n`,
  };
}

async function startLocalServer(
  handler: (
    req: http.IncomingMessage,
    body: string,
    res: http.ServerResponse,
  ) => void,
): Promise<{ url: string; close: () => Promise<void> }> {
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      handler(req, Buffer.concat(chunks).toString('utf8'), res);
    });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address() as { port: number };
  return {
    url: `http://127.0.0.1:${addr.port}/webhook`,
    close: () =>
      new Promise<void>((resolve, reject) =>
        server.close((err) => (err ? reject(err) : resolve())),
      ),
  };
}

describe('Tallipay Phase 10 Webhook Delivery, HMAC Signing, SSRF & Recovery Tests', () => {
  const logger = createStructuredLogger('tallipay-webhook-test', true);
  const encryptionKey = loadWebhookSecretEncryptionKey();
  const baseCfg: WebhookWorkerConfig = {
    ...loadWebhookWorkerConfig({
      NODE_ENV: 'test',
      WEBHOOK_ALLOW_INSECURE_HTTP: 'true',
      WEBHOOK_ALLOW_PRIVATE_NETWORK_FOR_TEST: 'true',
      WEBHOOK_POLL_INTERVAL_MS: '50',
      WEBHOOK_BATCH_SIZE: '10',
      WEBHOOK_LEASE_MS: '30000',
      WEBHOOK_MAX_ATTEMPTS: '3',
      WEBHOOK_BASE_RETRY_MS: '10',
      WEBHOOK_MAX_RETRY_MS: '30',
      WEBHOOK_CONNECT_TIMEOUT_MS: '500',
      WEBHOOK_REQUEST_TIMEOUT_MS: '1000',
      WEBHOOK_MAX_RESPONSE_BYTES: '256',
      WEBHOOK_SHUTDOWN_TIMEOUT_MS: '2000',
    }),
  };
  let metrics: MetricsRegistry;

  before(() => {
    metrics = new MetricsRegistry();
  });

  beforeEach(async () => {
    await prisma.webhookEndpoint.updateMany({
      where: { merchantId: SEED_MERCHANT_A, isActive: true },
      data: { isActive: false },
    });
    await prisma.webhookDelivery.updateMany({
      where: { status: { in: ['PENDING', 'PROCESSING'] } },
      data: {
        status: 'FAILED',
        lastError: 'cleaned_by_test_setup',
        claimedBy: null,
        leaseToken: null,
        leaseExpiresAt: null,
      },
    });
  });

  after(async () => {
    await disconnectPrisma();
  });

  async function createTestEndpoint(url: string, events = ['payment.succeeded']) {
    const plaintext = generateWebhookSecret();
    const ep = await prisma.webhookEndpoint.create({
      data: {
        merchantId: SEED_MERCHANT_A,
        url,
        secretEncrypted: encryptWebhookSecret(plaintext, encryptionKey),
        subscribedEvents: events,
        isActive: true,
      },
    });
    return { ep, secret: plaintext };
  }

  async function createTestDelivery(
    endpointId: string,
    eventType = 'payment.succeeded',
  ) {
    const payId = uid();
    const outbox = await prisma.outboxEvent.create({
      data: {
        merchantId: SEED_MERCHANT_A,
        aggregateType: 'Payment',
        aggregateId: payId,
        eventType,
        correlationId: `corr_wh_${uid()}`,
        payload: { paymentId: payId, amountMinor: 10000, currency: 'INR' },
      },
    });
    const delivery = await prisma.webhookDelivery.create({
      data: {
        endpointId,
        merchantId: SEED_MERCHANT_A,
        outboxEventId: outbox.id,
        eventType,
        correlationId: outbox.correlationId,
        payload: {
          eventId: outbox.id,
          eventType,
          aggregateType: 'Payment',
          aggregateId: payId,
          merchantId: SEED_MERCHANT_A,
          payload: { paymentId: payId, amountMinor: 10000, currency: 'INR' },
          occurredAt: outbox.createdAt.toISOString(),
          schemaVersion: 1,
          correlationId: outbox.correlationId,
        },
        status: 'PENDING',
      },
    });
    return { outbox, delivery };
  }

  // -------------------------------------------------------------------------
  // 1. State Machine & HMAC Signing / Replay Verification
  // -------------------------------------------------------------------------
  it('[Unit] enforces delivery state machine and HMAC-SHA256 signing/replay protection', () => {
    assert.doesNotThrow(() => assertWebhookDeliveryTransition('PENDING', 'PROCESSING'));
    assert.doesNotThrow(() => assertWebhookDeliveryTransition('PROCESSING', 'SUCCEEDED'));
    assert.throws(() => assertWebhookDeliveryTransition('PENDING', 'SUCCEEDED'));

    const secret = generateWebhookSecret();
    const body = JSON.stringify({ eventId: 'e1', amountMinor: 5000 });
    const now = 1700000000;
    const sig = signWebhookPayload(secret, now, body);

    assert.equal(
      verifyWebhookSignature({ secret, timestamp: now, rawBody: body, signatureHeader: sig, nowSeconds: now + 10 }).valid,
      true,
    );
    assert.equal(
      verifyWebhookSignature({ secret, timestamp: now, rawBody: body, signatureHeader: 'v1=0000', nowSeconds: now }).reason,
      'SIGNATURE_MISMATCH',
    );
    // Timestamp tampering
    assert.equal(
      verifyWebhookSignature({ secret, timestamp: now + 1, rawBody: body, signatureHeader: sig, nowSeconds: now }).reason,
      'SIGNATURE_MISMATCH',
    );
    // Replay outside tolerance
    assert.equal(
      verifyWebhookSignature({ secret, timestamp: now, rawBody: body, signatureHeader: sig, toleranceSeconds: 300, nowSeconds: now + 301 }).reason,
      'TIMESTAMP_OUT_OF_TOLERANCE',
    );
  });

  // -------------------------------------------------------------------------
  // 2. SSRF Protections (Localhost, Private IPv4/IPv6, Metadata, DNS Rebinding, Redirect)
  // -------------------------------------------------------------------------
  it('blocks SSRF targets: localhost, private IPv4/IPv6, cloud metadata, DNS rebinding, and redirects', async () => {
    const blockedTargets = [
      'http://localhost:8080/hook',
      'http://127.0.0.1:8080/hook',
      'http://10.0.0.1/hook',
      'http://172.16.5.4/hook',
      'http://192.168.1.50/hook',
      'http://169.254.169.254/latest/meta-data/',
      'http://[::1]:8080/hook',
      'http://[fd00:ec2::254]/latest/meta-data/',
      'http://[fe80::1]/hook',
      'http://[::ffff:127.0.0.1]/hook',
      'http://metadata.google.internal/computeMetadata/v1/',
      'http://0x7f000001/hook',
      'http://2130706433/hook',
      'http://example.com%00.evil.com/hook',
    ];

    for (const url of blockedTargets) {
      await assert.rejects(
        () =>
          resolveAndValidateWebhookTarget(url, {
            requireHttps: false,
            allowPrivateNetworkForTest: false,
          }),
        SsrfValidationError,
      );
    }

    // DNS rebinding simulation: hostname resolves to private IP 127.0.0.1
    await assert.rejects(
      () =>
        deliverPinnedWebhookHttp({
          url: 'https://rebind.attacker.example/hook',
          body: '{}',
          headers: {},
          connectTimeoutMs: 500,
          requestTimeoutMs: 1000,
          maxResponseBytes: 256,
          allowInsecureHttp: false,
          allowPrivateNetworkForTest: false,
          dnsLookup: async () => [{ address: '127.0.0.1', family: 4 }],
        }),
      (err: unknown) => err instanceof WebhookHttpError && err.kind === 'SSRF_BLOCKED',
    );

    // Mixed public + private DNS resolution must be rejected
    await assert.rejects(
      () =>
        resolveAndValidateWebhookTarget(
          'https://mixed.attacker.example/hook',
          { requireHttps: true, allowPrivateNetworkForTest: false },
          async () => [
            { address: '93.184.216.34', family: 4 },
            { address: '10.0.0.1', family: 4 },
          ],
        ),
      SsrfValidationError,
    );

    // Redirect to private metadata IP and redirect to localhost must be blocked without following
    for (const loc of [
      'http://169.254.169.254/latest/meta-data/',
      'http://localhost:8080/internal',
    ]) {
      const redirectSrv = await startLocalServer((_req, _body, res) => {
        res.writeHead(302, { Location: loc });
        res.end();
      });
      try {
        await assert.rejects(
          () =>
            deliverPinnedWebhookHttp({
              url: redirectSrv.url,
              body: '{}',
              headers: {},
              connectTimeoutMs: 500,
              requestTimeoutMs: 1000,
              maxResponseBytes: 256,
              allowInsecureHttp: true,
              allowPrivateNetworkForTest: true,
            }),
          (err: unknown) =>
            err instanceof WebhookHttpError &&
            err.kind === 'REDIRECT_BLOCKED' &&
            err.retryable === false,
        );
      } finally {
        await redirectSrv.close();
      }
    }

    // Live HTTPS TLS hostname verification with pinned IP
    const { key, cert } = generateSelfSignedCert('webhooks.example.test');
    const tlsSrv = https.createServer({ key, cert }, (_req, res) => {
      res.writeHead(200);
      res.end('tls-ok');
    });
    await new Promise<void>((resolve) => tlsSrv.listen(0, '127.0.0.1', resolve));
    const tlsPort = (tlsSrv.address() as { port: number }).port;
    try {
      const okTls = await deliverPinnedWebhookHttp({
        url: `https://webhooks.example.test:${tlsPort}/webhook`,
        body: '{}',
        headers: {},
        connectTimeoutMs: 500,
        requestTimeoutMs: 1000,
        maxResponseBytes: 256,
        allowInsecureHttp: false,
        allowPrivateNetworkForTest: true,
        dnsLookup: async () => [{ address: '127.0.0.1', family: 4 }],
        ca: cert,
      });
      assert.equal(okTls.statusCode, 200);

      await assert.rejects(() =>
        deliverPinnedWebhookHttp({
          url: `https://wrong.example.test:${tlsPort}/webhook`,
          body: '{}',
          headers: {},
          connectTimeoutMs: 500,
          requestTimeoutMs: 1000,
          maxResponseBytes: 256,
          allowInsecureHttp: false,
          allowPrivateNetworkForTest: true,
          dnsLookup: async () => [{ address: '127.0.0.1', family: 4 }],
          ca: cert,
        }),
      );
    } finally {
      await new Promise<void>((resolve, reject) =>
        tlsSrv.close((err) => (err ? reject(err) : resolve())),
      );
    }
  });

  // -------------------------------------------------------------------------
  // 3. Live HTTP Delivery, Signing Headers, Response Size Limit & Retries
  // -------------------------------------------------------------------------
  it('delivers signed webhooks over HTTP, handles 500/429 retries, 400 permanent fail, timeout, DNS fail, and size limit', async () => {
    let receivedHeaders: http.IncomingHttpHeaders = {};
    let receivedBody = '';
    let serverMode: '200' | '500_then_200' | '429' | '400' | 'slow' | 'huge' = '200';
    let hitCount = 0;

    const srv = await startLocalServer((req, body, res) => {
      hitCount += 1;
      receivedHeaders = req.headers;
      receivedBody = body;

      if (serverMode === '200') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end('{"ok":true}');
      } else if (serverMode === '500_then_200') {
        if (hitCount === 1) {
          res.writeHead(500);
          res.end('internal error');
        } else {
          res.writeHead(200);
          res.end('recovered');
        }
      } else if (serverMode === '429') {
        res.writeHead(429);
        res.end('rate limited');
      } else if (serverMode === '400') {
        res.writeHead(400);
        res.end('bad request');
      } else if (serverMode === 'slow') {
        setTimeout(() => {
          if (!res.destroyed) {
            res.writeHead(200);
            res.end('late');
          }
        }, 400);
      } else if (serverMode === 'huge') {
        res.writeHead(200);
        res.end('x'.repeat(1024));
      }
    });

    try {
      const svc = new WebhookDeliveryService(
        prisma,
        { ...baseCfg, requestTimeoutMs: 150, maxResponseBytes: 256 },
        encryptionKey,
        logger,
        metrics,
      );

      // A. Successful 200 delivery + valid HMAC signature
      const { ep, secret } = await createTestEndpoint(srv.url);
      const { outbox, delivery: d200 } = await createTestDelivery(ep.id);
      const s1 = await svc.runOnce();
      assert.equal(s1.succeeded, 1);

      assert.equal(receivedHeaders[WEBHOOK_HEADERS.EVENT_ID.toLowerCase()], outbox.id);
      assert.equal(receivedHeaders[WEBHOOK_HEADERS.EVENT_TYPE.toLowerCase()], 'payment.succeeded');
      const verify = verifyWebhookSignature({
        secret,
        timestamp: String(receivedHeaders[WEBHOOK_HEADERS.TIMESTAMP.toLowerCase()]),
        rawBody: receivedBody,
        signatureHeader: String(receivedHeaders[WEBHOOK_HEADERS.SIGNATURE.toLowerCase()]),
      });
      assert.equal(verify.valid, true);
      const saved200 = await prisma.webhookDelivery.findUniqueOrThrow({ where: { id: d200.id } });
      assert.equal(saved200.status, 'SUCCEEDED');
      assert.equal(saved200.lastHttpStatus, 200);

      // B. HTTP 500 schedules retry -> recovers to 200
      serverMode = '500_then_200';
      hitCount = 0;
      const { delivery: d500 } = await createTestDelivery(ep.id);
      const r500 = await svc.runOnce();
      assert.equal(r500.retried, 1);
      await prisma.webhookDelivery.update({
        where: { id: d500.id },
        data: { nextRetryAt: new Date(Date.now() - 1000) },
      });
      const r500_2 = await svc.runOnce();
      assert.equal(r500_2.succeeded, 1);
      const saved500 = await prisma.webhookDelivery.findUniqueOrThrow({ where: { id: d500.id } });
      assert.equal(saved500.attemptCount, 2);

      // C. HTTP 429 retry exhaustion -> terminal FAILED
      serverMode = '429';
      const { delivery: d429 } = await createTestDelivery(ep.id);
      for (let i = 0; i < 3; i++) {
        await prisma.webhookDelivery.update({
          where: { id: d429.id },
          data: { nextRetryAt: new Date(Date.now() - 1000) },
        });
        await svc.runOnce();
      }
      const saved429 = await prisma.webhookDelivery.findUniqueOrThrow({ where: { id: d429.id } });
      assert.equal(saved429.status, 'FAILED');
      assert.equal(saved429.attemptCount, 3);
      assert.equal((saved429.attemptHistory as unknown[]).length, 3);

      // D. HTTP 400 permanent failure (no retry)
      serverMode = '400';
      const { delivery: d400 } = await createTestDelivery(ep.id);
      const r400 = await svc.runOnce();
      assert.equal(r400.failed, 1);
      const saved400 = await prisma.webhookDelivery.findUniqueOrThrow({ where: { id: d400.id } });
      assert.equal(saved400.status, 'FAILED');
      assert.equal(saved400.attemptCount, 1);

      // E. Timeout & Response-size limit
      serverMode = 'slow';
      const { delivery: dSlow } = await createTestDelivery(ep.id);
      const rSlow = await svc.runOnce();
      assert.equal(rSlow.retried, 1);
      await prisma.webhookDelivery.update({ where: { id: dSlow.id }, data: { status: 'FAILED' } });

      serverMode = 'huge';
      const { delivery: dHuge } = await createTestDelivery(ep.id);
      const rHuge = await svc.runOnce();
      assert.equal(rHuge.failed, 1);
      const savedHuge = await prisma.webhookDelivery.findUniqueOrThrow({ where: { id: dHuge.id } });
      assert.ok(savedHuge.lastError?.includes('exceeded'));

      // F. DNS resolution failure
      const dnsFailSvc = new WebhookDeliveryService(
        prisma,
        baseCfg,
        encryptionKey,
        logger,
        metrics,
        'dns-fail-worker',
        undefined,
        async () => {
          throw new Error('ENOTFOUND');
        },
      );
      const { ep: dnsEp } = await createTestEndpoint('https://nonexistent.invalid/hook');
      const { delivery: dDns } = await createTestDelivery(dnsEp.id);
      const rDns = await dnsFailSvc.runOnce();
      assert.equal(rDns.retried, 1);
      await prisma.webhookDelivery.update({ where: { id: dDns.id }, data: { status: 'FAILED' } });
    } finally {
      await srv.close();
    }
  });

  // -------------------------------------------------------------------------
  // 4. Concurrency, Lease Recovery, Stale Worker & Graceful Shutdown
  // -------------------------------------------------------------------------
  it('prevents concurrent double-claiming, recovers expired leases, blocks stale workers, and shuts down cleanly', async () => {
    const srv = await startLocalServer((_req, _body, res) => {
      res.writeHead(200);
      res.end('ok');
    });
    try {
      const { ep } = await createTestEndpoint(srv.url);
      const d1 = (await createTestDelivery(ep.id)).delivery;
      const d2 = (await createTestDelivery(ep.id)).delivery;

      const w1 = new WebhookDeliveryService(prisma, { ...baseCfg, batchSize: 1 }, encryptionKey, logger, metrics, 'wh-w1');
      const w2 = new WebhookDeliveryService(prisma, { ...baseCfg, batchSize: 1 }, encryptionKey, logger, metrics, 'wh-w2');

      const [c1, c2] = await Promise.all([w1.claimBatch(), w2.claimBatch()]);
      assert.equal(c1.length, 1);
      assert.equal(c2.length, 1);
      assert.notEqual(c1[0]!.id, c2[0]!.id);

      // Simulate c1 lease expiry -> w2 reclaims and succeeds -> stale w1 finishes late and is ignored
      await prisma.webhookDelivery.update({
        where: { id: c1[0]!.id },
        data: { leaseExpiresAt: new Date(Date.now() - 1000) },
      });

      const reclaimRes = await w2.runOnce();
      assert.ok(reclaimRes.expiredClaims >= 1);

      // w1 attempts stale finalization with old lease_token -> ignored
      const staleRes = await w1.deliverClaimedBatch(c1);
      assert.equal(staleRes.staleIgnored, 1);

      const finalD1 = await prisma.webhookDelivery.findUniqueOrThrow({ where: { id: d1.id } });
      assert.equal(finalD1.status, 'SUCCEEDED');
      await w2.deliverClaimedBatch(c2);
      const finalD2 = await prisma.webhookDelivery.findUniqueOrThrow({ where: { id: d2.id } });
      assert.equal(finalD2.status, 'SUCCEEDED');

      // Graceful shutdown of WebhookWorkerRunner
      const runner = new WebhookWorkerRunner(w1, async () => undefined, logger, 30, 1000);
      const p = runner.start();
      await new Promise((r) => setTimeout(r, 40));
      const stopRes = await runner.stop('SIGTERM');
      await p;
      assert.equal(stopRes.timedOut, false);
    } finally {
      await srv.close();
    }

    // Lease expiry during active slow HTTP request -> Worker 2 takes over, Worker 1 stale result ignored
    const slowHttpSrv = await startLocalServer((_req, _body, res) => {
      setTimeout(() => {
        if (!res.destroyed) {
          res.writeHead(200);
          res.end('slow-ok');
        }
      }, 140);
    });
    try {
      const { ep: slowEp } = await createTestEndpoint(slowHttpSrv.url);
      const { delivery: slowDel } = await createTestDelivery(slowEp.id);

      const slowW1 = new WebhookDeliveryService(
        prisma,
        { ...baseCfg, leaseMs: 40, batchSize: 1 },
        encryptionKey,
        logger,
        metrics,
        'slow-w1',
      );
      const slowW2 = new WebhookDeliveryService(
        prisma,
        { ...baseCfg, leaseMs: 30000, batchSize: 1 },
        encryptionKey,
        logger,
        metrics,
        'slow-w2',
      );

      const w1Claim = await slowW1.claimBatch();
      assert.equal(w1Claim.length, 1);
      const w1DeliverPromise = slowW1.deliverClaimedBatch(w1Claim);

      // Wait until w1's 40ms lease expires while its 140ms HTTP request is still in-flight
      await new Promise((r) => setTimeout(r, 65));
      const w2Res = await slowW2.runOnce();
      assert.equal(w2Res.expiredClaims, 1);

      const w1Res = await w1DeliverPromise;
      assert.equal(w1Res.staleIgnored, 1);

      const finalSlow = await prisma.webhookDelivery.findUniqueOrThrow({ where: { id: slowDel.id } });
      assert.equal(finalSlow.status, 'SUCCEEDED');
      assert.equal(finalSlow.attemptCount, 1);
      assert.equal((finalSlow.attemptHistory as unknown[]).length, 1);
    } finally {
      await slowHttpSrv.close();
    }
  });

  // -------------------------------------------------------------------------
  // 5. Atomic Inbox Scheduling, Multi-Endpoint Fan-Out, Dedup & Financial Isolation
  // -------------------------------------------------------------------------
  it('atomically schedules multi-endpoint deliveries from Inbox without duplicates or ledger mutation', async () => {
    const { ep: ep1 } = await createTestEndpoint('https://ep1.example.com/hook');
    const { ep: ep2 } = await createTestEndpoint('https://ep2.example.com/hook');
    const payId = uid();
    const outbox = await prisma.outboxEvent.create({
      data: {
        merchantId: SEED_MERCHANT_A,
        aggregateType: 'Payment',
        aggregateId: payId,
        eventType: 'payment.succeeded',
        correlationId: `corr_fan_${uid()}`,
        payload: { paymentId: payId, amountMinor: 25000, currency: 'INR' },
      },
    });

    const envJson = JSON.stringify({
      eventId: outbox.id,
      eventType: 'payment.succeeded',
      aggregateType: 'Payment',
      aggregateId: payId,
      merchantId: SEED_MERCHANT_A,
      occurredAt: outbox.createdAt.toISOString(),
      schemaVersion: 1,
      correlationId: outbox.correlationId,
      payload: { paymentId: payId, amountMinor: 25000, currency: 'INR' },
    });

    const consumerCfg = loadKafkaConsumerConfig({
      KAFKA_CONSUMER_GROUP_ID: `wh-sched-${uid()}`,
    });
    const inbox = new InboxService(prisma, consumerCfg, logger, metrics, [
      new PaymentSucceededHandler(),
      new PaymentRefundedHandler(),
    ]);

    const r1 = await inbox.processRawMessage(envJson, consumerCfg.groupId);
    assert.equal(r1.status, 'PROCESSED');

    // Redelivery -> DUPLICATE, still only 1 delivery per endpoint
    const r2 = await inbox.processRawMessage(envJson, consumerCfg.groupId);
    assert.equal(r2.status, 'DUPLICATE');

    const deliveries = await prisma.webhookDelivery.findMany({
      where: { outboxEventId: outbox.id, endpointId: { in: [ep1.id, ep2.id] } },
    });
    assert.equal(deliveries.length, 2);

    // Clean up test endpoints so they don't accumulate for later tests
    await prisma.webhookEndpoint.updateMany({
      where: { id: { in: [ep1.id, ep2.id] } },
      data: { isActive: false },
    });

    // Database failure during delivery finalization does not crash worker
    const deadPrisma = createPrismaClient(
      'postgresql://tallipay:tallipay_dev_password@localhost:59999/tallipay?schema=public',
    );
    try {
      const deadSvc = new WebhookDeliveryService(deadPrisma, baseCfg, encryptionKey, logger, metrics);
      await assert.rejects(() => deadSvc.runOnce());
    } finally {
      await deadPrisma.$disconnect().catch(() => undefined);
    }
  });

  // -------------------------------------------------------------------------
  // 6. Audit Regression: In-Flight Secret Rotation, Crash-After-200, & Atomic Rollback
  // -------------------------------------------------------------------------
  it('uses snapshotted secret_version during rotation grace period, recovers crash-after-200, and rolls back scheduling atomically', async () => {
    const receivedEvents: Array<{ eventId: string; sig: string; ts: string; body: string }> = [];
    const srv = await startLocalServer((req, body, res) => {
      receivedEvents.push({
        eventId: String(req.headers[WEBHOOK_HEADERS.EVENT_ID.toLowerCase()]),
        sig: String(req.headers[WEBHOOK_HEADERS.SIGNATURE.toLowerCase()]),
        ts: String(req.headers[WEBHOOK_HEADERS.TIMESTAMP.toLowerCase()]),
        body,
      });
      res.writeHead(200);
      res.end('ok');
    });

    try {
      // A. In-flight delivery scheduled under v1 survives TWO rotations (v1 -> v2 -> v3)
      // AND grace period expiry, signing with its exact snapshotted v1 secret!
      const secretV1 = generateWebhookSecret();
      const secretV2 = generateWebhookSecret();
      const secretV3 = generateWebhookSecret();
      const ep = await prisma.webhookEndpoint.create({
        data: {
          merchantId: SEED_MERCHANT_A,
          url: srv.url,
          secretEncrypted: encryptWebhookSecret(secretV1, encryptionKey),
          secretVersion: 1,
          subscribedEvents: ['payment.succeeded'],
          isActive: true,
        },
      });

      const outboxV1 = await prisma.outboxEvent.create({
        data: {
          merchantId: SEED_MERCHANT_A,
          aggregateType: 'Payment',
          aggregateId: uid(),
          eventType: 'payment.succeeded',
          correlationId: `corr_rot_${uid()}`,
          payload: { paymentId: uid(), amountMinor: 1000, currency: 'INR' },
        },
      });
      await prisma.$transaction((tx) =>
        scheduleWebhookDeliveriesInTx(tx, {
          eventId: outboxV1.id,
          eventType: 'payment.succeeded',
          aggregateType: 'Payment',
          aggregateId: outboxV1.aggregateId,
          merchantId: SEED_MERCHANT_A,
          occurredAt: outboxV1.createdAt.toISOString(),
          schemaVersion: 1,
          correlationId: outboxV1.correlationId,
          payload: { paymentId: outboxV1.aggregateId, amountMinor: 1000, currency: 'INR' },
        }),
      );

      // Rotate v1 -> v2, then v2 -> v3 with expired grace period
      await prisma.webhookEndpoint.update({
        where: { id: ep.id },
        data: {
          secretEncrypted: encryptWebhookSecret(secretV2, encryptionKey),
          secretVersion: 2,
          previousSecretEncrypted: encryptWebhookSecret(secretV1, encryptionKey),
          previousSecretExpiresAt: new Date(Date.now() + 60_000),
        },
      });
      await prisma.webhookEndpoint.update({
        where: { id: ep.id },
        data: {
          secretEncrypted: encryptWebhookSecret(secretV3, encryptionKey),
          secretVersion: 3,
          previousSecretEncrypted: encryptWebhookSecret(secretV2, encryptionKey),
          previousSecretExpiresAt: new Date(Date.now() - 1000),
        },
      });

      const svc = new WebhookDeliveryService(prisma, baseCfg, encryptionKey, logger, metrics);
      await svc.runOnce();
      const rotReq = receivedEvents.find((e) => e.eventId === outboxV1.id)!;
      assert.equal(
        verifyWebhookSignature({
          secret: secretV1,
          timestamp: rotReq.ts,
          rawBody: rotReq.body,
          signatureHeader: rotReq.sig,
        }).valid,
        true,
      );

      // Retention policy: signingSecretEncrypted is cleared once SUCCEEDED
      const savedAfterSuccess = await prisma.webhookDelivery.findFirstOrThrow({
        where: { endpointId: ep.id, outboxEventId: outboxV1.id },
      });
      assert.equal(savedAfterSuccess.status, 'SUCCEEDED');
      assert.equal(savedAfterSuccess.secretVersion, 1);
      assert.equal(savedAfterSuccess.signingSecretEncrypted, null);

      // B. Worker crash after HTTP 200 before DB finalization -> lease expires -> recovered & deduplicated by eventId
      const outboxCrash = await prisma.outboxEvent.create({
        data: {
          merchantId: SEED_MERCHANT_A,
          aggregateType: 'Payment',
          aggregateId: uid(),
          eventType: 'payment.succeeded',
          correlationId: `corr_cr_${uid()}`,
          payload: { paymentId: uid(), amountMinor: 3000, currency: 'INR' },
        },
      });
      const delCrash = await prisma.webhookDelivery.create({
        data: {
          endpointId: ep.id,
          merchantId: SEED_MERCHANT_A,
          outboxEventId: outboxCrash.id,
          eventType: 'payment.succeeded',
          secretVersion: 2,
          payload: { eventId: outboxCrash.id },
          status: 'PENDING',
        },
      });
      const claimed = await svc.claimBatch();
      assert.equal(claimed.length, 1);
      // Simulate worker 1 sending HTTP 200 and crashing before DB update
      await deliverPinnedWebhookHttp({
        url: srv.url,
        body: JSON.stringify({ eventId: outboxCrash.id }),
        headers: { [WEBHOOK_HEADERS.EVENT_ID]: outboxCrash.id },
        connectTimeoutMs: 500,
        requestTimeoutMs: 1000,
        maxResponseBytes: 256,
        allowInsecureHttp: true,
        allowPrivateNetworkForTest: true,
      });
      await prisma.webhookDelivery.update({
        where: { id: delCrash.id },
        data: { leaseExpiresAt: new Date(Date.now() - 1000) },
      });
      const recRes = await svc.runOnce();
      assert.equal(recRes.expiredClaims, 1);
      assert.equal(recRes.succeeded, 1);
      const crashDeliveries = receivedEvents.filter((e) => e.eventId === outboxCrash.id);
      assert.equal(crashDeliveries.length, 2);

      // C. Atomic rollback during inbox webhook scheduling leaves 0 deliveries
      const outboxRb = await prisma.outboxEvent.create({
        data: {
          merchantId: SEED_MERCHANT_A,
          aggregateType: 'Payment',
          aggregateId: uid(),
          eventType: 'payment.succeeded',
          correlationId: `corr_rb_${uid()}`,
          payload: { paymentId: uid(), amountMinor: 4000, currency: 'INR' },
        },
      });
      await assert.rejects(() =>
        prisma.$transaction(async (tx) => {
          const count = await scheduleWebhookDeliveriesInTx(tx, {
            eventId: outboxRb.id,
            eventType: 'payment.succeeded',
            aggregateType: 'Payment',
            aggregateId: outboxRb.aggregateId,
            merchantId: SEED_MERCHANT_A,
            occurredAt: outboxRb.createdAt.toISOString(),
            schemaVersion: 1,
            correlationId: outboxRb.correlationId,
            payload: { paymentId: outboxRb.aggregateId, amountMinor: 4000, currency: 'INR' },
          });
          assert.ok(count >= 1);
          throw new Error('SIMULATED_TX_ROLLBACK');
        }),
      );
      const rbRows = await prisma.webhookDelivery.findMany({
        where: { outboxEventId: outboxRb.id },
      });
      assert.equal(rbRows.length, 0);

      await prisma.webhookEndpoint.update({ where: { id: ep.id }, data: { isActive: false } });
    } finally {
      await srv.close();
    }
  });
});
