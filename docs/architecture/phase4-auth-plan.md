# Tallipay Phase 4 Architecture Plan: Auth, RBAC, Merchant & API Key Management

## 1. Existing Architecture Findings
- `packages/database/prisma/schema.prisma` already defines `User`, `Merchant`, `MerchantUser`, `ApiKey`, and append-only `AuditLog` (with `trg_audit_logs_immutable`).
- `apps/api` is a clean NestJS modular monolith stub wired into Turborepo and `@tallipay/*` packages.
- All Phase 3 database invariants (22/22 tests) are enforced in PostgreSQL 16 on port `5433`.

## 2. Incremental Schema Changes (`20261223010000_phase4_auth_security`)
- Add `REJECTED` to `merchant_status` enum; add nullable `contact_email` on `merchants`; default `status` to `PENDING_REVIEW`.
- Add `token_version INT NOT NULL DEFAULT 0` to `users` for instant access-token invalidation on `logout-all` or refresh-token reuse detection.
- Add `refresh_tokens` table storing SHA-256 `token_hash` only, `family_id` for rotation chains, `replaced_by_token_id`, `expires_at`, `revoked_at`, `revoked_reason`, and `CHECK (expires_at > created_at)`.
- Add unique index on `api_keys.key_prefix` (fast O(log n) lookup before `timingSafeEqual` hash check) and `UNIQUE (id, merchant_id)`.

## 3. Authentication & Refresh-Token Rotation Flow
- **Password hashing**: Argon2id via `@node-rs/argon2`. Minimum 10 chars with upper, lower, and digit.
- **Access JWT**: HS256 signed with `JWT_ACCESS_SECRET` (≥ 32 chars from env), short-lived (default 15m), validates `iss`, `aud`, `exp`, and matches `payload.tv === user.tokenVersion` in DB.
- **Refresh tokens**: 48-byte CSPRNG opaque token returned to client; SHA-256 hash stored in `refresh_tokens` inside a `family_id`.
- **Rotation**: `POST /auth/refresh` runs in a DB transaction locking the token row (`FOR UPDATE`). If the token is already revoked (`replaced_by_token_id IS NOT NULL` or `revoked_at IS NOT NULL`), it treats it as **reuse attack**, revokes the **entire token family**, increments `users.token_version`, logs `auth.refresh_reuse_detected`, and returns `401`.
- **Logout / Logout-all**: `logout` revokes the single refresh token; `logout-all` revokes all active refresh tokens and increments `users.token_version`.

## 4. RBAC & Merchant Tenant Isolation
- Roles: `CUSTOMER`, `MERCHANT`, `ADMIN` with explicit `ROLE_PERMISSIONS` matrix in `@tallipay/shared`.
- Strict Zod `.strict()` DTOs prevent self-assigning `role`, `isActive`, or merchant `status`.
- Guards & decorators: `AuthGuard` (JWT OR API key, distinct `authType: 'JWT' | 'API_KEY'` context), `RolesGuard` (`@Roles(...)`), `ScopesGuard` (`@Scopes(...)`), `@CurrentUser()`, `@Public()`.
- Tenant identity is **always** derived from the authenticated user's validated `MerchantUser` membership (or `ApiKey.merchantId`), never from a client-supplied `merchant_id`.

## 5. API Key Security
- Format: `tp_live_<12-hex-prefix>_<48-hex-secret>`.
- Plaintext returned **once** at creation/rotation.
- Lookup by unique `keyPrefix`; compare SHA-256 hash using `crypto.timingSafeEqual`.
- Checks `revokedAt IS NULL`, `expiresAt > now()` (if set), and merchant `status === 'ACTIVE'` (for non-admin operational calls where required) + scope enforcement via `@Scopes(...)`.
- Rotation runs in one DB transaction: revokes old key and creates new key with same name/scopes/optional expiry.

## 6. Security Guarantees: DB vs. Application Layer
- **Database-enforced**: unique emails/slugs/token hashes/key prefixes, `expires_at > created_at`, append-only `audit_logs`, composite FK tenant boundaries.
- **Application-enforced**: Argon2id hashing, JWT `iss`/`aud`/`tv` verification, refresh-token reuse detection & family revocation, RBAC & scope checks, merchant membership checks, rate limiting, credential scrubbing in audit metadata.
