# Tallipay Double-Entry Ledger & Atomic Capture Architecture

## 1. Accounting Conventions

- **Minor units only**: All amounts are stored as PostgreSQL `BIGINT` (`amount_minor`) and `BigInt` in TypeScript (e.g., ₹2,000.00 = `200000` paise). Floating-point arithmetic is prohibited.
- **Normal balance rules**:
  - **Debit-normal** (`ASSET`, `EXPENSE`, `CLEARING`): `balance = SUM(DEBIT) - SUM(CREDIT)`
  - **Credit-normal** (`LIABILITY`, `REVENUE`, `EQUITY`, `PAYABLE`): `balance = SUM(CREDIT) - SUM(DEBIT)`
- **Only `POSTED` transactions affect balances**: `DRAFT` transactions are excluded from balance aggregations and statements.

## 2. Payment Capture Posting

On authoritative payment confirmation (`SUCCEEDED`), Tallipay posts:

| Account | Direction | Amount | Meaning |
| --- | --- | ---: | --- |
| `PAYMENT_CLEARING` (System, `CLEARING`) | `DEBIT` | ₹2,000.00 | Internal recognition of funds captured by the provider |
| `MERCHANT_PAYABLE` (Merchant, `PAYABLE`) | `CREDIT` | ₹2,000.00 | Tallipay's payable obligation to the merchant |

> **Important Distinction**: `PAYMENT_CLEARING` is an **internal accounting clearing account**, not proof that funds have settled into Tallipay's bank account. Bank settlement and reconciliation happen downstream.

## 3. Single-Transaction Atomic Capture

`PaymentsService.commitPaymentCaptureInTx()` executes inside **one PostgreSQL transaction**:
1. Lock `payments` row (`FOR UPDATE`).
2. Update `payment_attempts` to `SUCCEEDED`.
3. Update `payments` to `SUCCEEDED` with `successful_attempt_id`.
4. `LedgerPostingService.postInTransaction()`:
   - Insert `ledger_transactions` as `DRAFT` (`reference = 'payment_capture:<paymentId>'`).
   - Insert balanced `ledger_entries`.
   - Update `ledger_transactions` to `POSTED` (deferred DB triggers validate ≥ 2 entries, `DEBIT = CREDIT`, currency match, and tenant match at `COMMIT`).
5. Insert `outbox_events` (`event_type = 'payment.succeeded'`).

If any step fails, PostgreSQL rolls back the entire transaction atomically. Kafka consumers never perform initial ledger posting.

## 4. Platform Fee Accounting Foundation

`LedgerPostingService` supports arbitrary multi-entry balanced postings (e.g., `DEBIT Clearing ₹2,000` / `CREDIT Merchant Payable ₹1,960` / `CREDIT Platform Fee Revenue ₹40`). Production fee schedules are not hardcoded in Phase 6 and will be configured when fee recognition policy is finalized.

## 5. Reversals

Posted transactions are **immutable** (`trg_ledger_tx_immutability`, `trg_ledger_entry_immutability`). Corrections create a new `REVERSAL` transaction (`reversal_of_id`) flipping every `DEBIT ↔ CREDIT`, enforced at most once per original transaction by `uq_ledger_tx_single_reversal`.

## 6. Inactive Account & Concurrency Semantics (Phase 6 Hardening)

- **Trigger protection (`trg_reject_inactive_ledger_account_entry`)**: Fires `BEFORE INSERT OR UPDATE OF account_id` on `ledger_entries` and acquires `SELECT is_active FROM ledger_accounts WHERE id = NEW.account_id FOR SHARE`.
- **Concurrent deactivation vs. posting**:
  - If deactivation (`UPDATE ledger_accounts SET is_active = false`) acquires the exclusive row lock first, concurrent posting blocks on `FOR SHARE` until deactivation commits, then observes `is_active = false` and aborts.
  - If posting acquires `FOR SHARE` first, deactivation blocks until the balanced posting commits, ensuring zero entries are ever committed to an inactive account.
- **System clearing account protection**: `LedgerAccountService.setAccountActiveStatusAdmin()` rejects deactivating active system `PAYMENT_CLEARING` accounts (`409 Conflict`) so payment capture cannot be silently broken.

