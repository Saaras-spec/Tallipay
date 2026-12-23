# Tallipay Payment Lifecycle State Machine

## 1. States & Legal Transitions

```mermaid
stateDiagram-v2
    [*] --> CREATED
    CREATED --> PENDING
    CREATED --> CANCELLED
    CREATED --> EXPIRED
    PENDING --> PROCESSING
    PENDING --> CANCELLED
    PENDING --> EXPIRED
    PROCESSING --> PENDING: Async provider action
    PROCESSING --> SUCCEEDED
    PROCESSING --> FAILED
    PROCESSING --> UNKNOWN
    AUTHORIZED --> PROCESSING
    AUTHORIZED --> SUCCEEDED
    AUTHORIZED --> FAILED
    AUTHORIZED --> UNKNOWN
    AUTHORIZED --> CANCELLED
    UNKNOWN --> PROCESSING
    UNKNOWN --> SUCCEEDED
    UNKNOWN --> FAILED
```

## 2. `AUTHORIZED` State Semantics (Requirement #4)

- **What `AUTHORIZED` means**: The payment provider has verified and placed a temporary **hold/reservation** on funds on the customer's payment instrument (e.g., card pre-authorization), **not** a completed settlement/capture.
- **Difference between `AUTHORIZED` and `SUCCEEDED`**:
  - `AUTHORIZED` = funds are held/reserved only; the hold can still be voided (`CANCELLED`), expire, or fail during capture.
  - `SUCCEEDED` = funds have been authoritatively **captured** by the provider (confirmed via provider API or verified webhook).
- **Is capture supported in Phase 5?**: **No.** Two-step authorize-then-capture is not implemented in Phase 5; `MockPaymentProvider` operates in single-step capture mode (`SUCCEEDED`, `FAILED`, `PENDING`, `TIMEOUT`, `PROVIDER_ERROR`, `UNKNOWN`).
- **Why `AUTHORIZED` must NOT trigger ledger posting**:
  - Double-entry ledger posting (`DEBIT Payment Clearing / CREDIT Merchant Payable`) represents an actual payable obligation to the merchant backed by captured funds.
  - Posting ledger entries on `AUTHORIZED` would create false merchant payable balances if the authorization is later voided, expires, or fails capture. Ledger posting occurs **only** when a payment transitions to `SUCCEEDED` (Phase 6+).
