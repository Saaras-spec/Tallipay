# Tallipay Phase 10: Merchant Webhooks & Reliable Event Delivery

## 1. Architecture Overview

Tallipay delivers merchant notifications (`payment.succeeded`, `payment.refunded`) asynchronously via the transactional outbox -> Kafka -> inbox pipeline:

1. **API Management (`apps/api/src/modules/webhooks`)**: Merchants register, update, enable/disable, rotate secrets, and inspect endpoints and deliveries under JWT or API-key auth (`webhooks:read`, `webhooks:write`) with strict tenant isolation.
2. **Atomic Inbox Scheduling (`apps/workers/src/webhooks/webhook-scheduler.ts`)**: `PaymentSucceededHandler` and `PaymentRefundedHandler` schedule `webhook_deliveries` (`PENDING`) inside the same PostgreSQL transaction as `inbox_events` using `ON CONFLICT (endpoint_id, outbox_event_id) DO NOTHING`. No HTTP calls occur inside database transactions.
3. **Delivery Worker (`apps/workers/src/webhook-delivery.worker.ts`)**: Independently runnable worker (`start:webhooks`) claiming due deliveries via `FOR UPDATE SKIP LOCKED` with per-claim `lease_token`.

## 2. Delivery State Machine

States: `PENDING`, `PROCESSING`, `SUCCEEDED`, `FAILED` (preserving legacy `DELIVERED` and `DLQ` enum values).

- `PENDING -> PROCESSING` (worker lease claim with `lease_token` and `lease_expires_at`)
- `PROCESSING -> SUCCEEDED` (HTTP `2xx`)
- `PROCESSING -> PENDING` (retryable `408`, `429`, `5xx`, network/timeout/DNS error while `attemptCount < maxAttempts`)
- `PROCESSING -> FAILED` (permanent `3xx`/`4xx`/SSRF/size-limit or retry exhaustion)
- `FAILED | DLQ -> PENDING` (manual redelivery via `POST /api/webhooks/deliveries/:id/redeliver`, preserving `attemptCount` and `attemptHistory`; `SUCCEEDED`/`DELIVERED` redelivery is rejected with `409 Conflict`)

## 3. HMAC-SHA256 Signing & Merchant Verification

Outgoing headers:
- `X-Tallipay-Event-Id`
- `X-Tallipay-Event-Type`
- `X-Tallipay-Timestamp` (epoch seconds)
- `X-Tallipay-Signature` (`v1=<hex>`)

Signature formula: `HMAC_SHA256(secret, "${timestamp}.${rawRequestBody}")` over the exact UTF-8 bytes sent.

### Merchant Verification Example (`@tallipay/shared`)
```ts
import { verifyWebhookSignature, WEBHOOK_HEADERS } from '@tallipay/shared';

const result = verifyWebhookSignature({
  secret: process.env.TALLIPAY_WEBHOOK_SECRET!,
  timestamp: req.headers[WEBHOOK_HEADERS.TIMESTAMP.toLowerCase()] as string,
  rawBody: req.rawBody, // exact raw bytes
  signatureHeader: req.headers[WEBHOOK_HEADERS.SIGNATURE.toLowerCase()] as string,
  toleranceSeconds: 300, // 5-minute replay protection window
});
```

## 4. Secret Management & Rotation

- Secrets (`whsec_...`) are generated via `crypto.randomBytes(24)` and returned **once** at creation or rotation.
- Stored encrypted at rest using **AES-256-GCM** (`v1:<iv>:<tag>:<ciphertext>`) via `WEBHOOK_SECRET_ENCRYPTION_KEY`.
- Rotation (`POST /api/webhooks/endpoints/:id/rotate-secret`) acquires a `FOR UPDATE` row lock, increments `secretVersion`, and retains `previousSecretEncrypted` until `previousSecretExpiresAt` (`gracePeriodSeconds`).
- **Encrypted Secret Snapshot & Retention**: When `scheduleWebhookDeliveriesInTx()` schedules a delivery, it atomically snapshots both `secret_version` and `signing_secret_encrypted` (AES-256-GCM) onto `webhook_deliveries`. Every automatic retry signs with that exact snapshotted secret even across multiple rotations (`v1 -> v2 -> v3`) or expired grace periods. Once a delivery reaches `SUCCEEDED`, `signing_secret_encrypted` is cleared (`NULL`) per retention policy. Manual redelivery (`POST /api/webhooks/deliveries/:id/redeliver`) refreshes `secret_version` and `signing_secret_encrypted` to the endpoint's current active secret.

## 5. SSRF & Network Protections

- URL validation at registration/update and pre-connect DNS resolution (`resolveAndValidateWebhookTarget`) reject:
  - Non-HTTPS in production (`NODE_ENV=production`)
  - Embedded credentials (`user:pass@`)
  - `localhost`, `*.localhost`, `*.internal`, `*.local`, `*.localdomain`, `metadata.google.internal`
  - Private/loopback/link-local/CGNAT/ULA/multicast IPv4 (`127.0.0.0/8`, `10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16`, `169.254.0.0/16`, `100.64.0.0/10`, etc.) and IPv6 (`::1`, `fc00::/7` incl. `fd00:ec2::254`, `fe80::/10`, `::ffff:0:0/96` IPv4-mapped).
- **DNS Rebinding Mitigation**: `deliverPinnedWebhookHttp` resolves DNS once, validates all returned IPs, and pins the chosen IP via a per-request `http.Agent`/`https.Agent` `lookup` callback while keeping `hostname` for TLS SNI/certificate verification.
- **Redirects & Proxies**: `3xx` redirects are rejected without following; proxy env vars are not inherited; connect timeout, total request timeout, and response byte limits are enforced.

## 6. Known Limitations

- **At-least-once HTTP delivery**: If a worker crashes after the merchant endpoint returns HTTP `200` but before Tallipay commits `SUCCEEDED` in PostgreSQL, the lease expires and another worker delivers the event again; merchants must deduplicate using `X-Tallipay-Event-Id`.
- **Single-region egress**: Outgoing webhook delivery does not yet use a dedicated egress proxy fleet; SSRF pinning relies on Node.js `http`/`https` Agent `lookup` pinning.
