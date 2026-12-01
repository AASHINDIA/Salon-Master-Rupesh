# LLD.md
## Class Diagram (Mermaid)

```mermaid
classDiagram
    class User {
        +String userId
        +String email
        +String phone
        +Boolean whatsappOptIn
        +String status
    }
    class Wallet {
        +String userId
        +Long balance
        +Long heldBalance
        +String currency
        +String status
        +Long version
        +Limits limits
    }
    class Transaction {
        +String txnId
        +String walletId
        +String type
        +Long amount
        +String status
        +String idempotencyKey
        +String referenceType
        +String referenceId
        +String reversalOf
        +Map<String,Object> meta
        +DateTime timestamps
    }
    class LedgerEntry {
        +String txnId
        +String walletId
        +String direction
        +Long amount
        +Long balanceAfter
        +DateTime createdAt
    }
    class PaymentOrder {
        +String userId
        +String walletId
        +String razorpayOrderId
        +String razorpayPaymentId
        +Long amount
        +String status
        +List<Refund> refunds
        +String rawWebhook
    }
    class Refund {
        +String refundId
        +Long amount
        +String status
    }
    class WebhookEvent {
        +String eventId
        +String type
        +String payload
        +DateTime processedAt
        +String status
    }
    class Outbox {
        +String eventType
        +String payload
        +List<String> channels
        +String status
        +Int attempts
        +DateTime nextRetryAt
    }
    class NotificationLog {
        +String userId
        +String channel
        +String template
        +String status
        +String providerId
        +String error
    }
    class AuditLog {
        +String actor
        +String action
        +String entity
        +String before
        +String after
        +String ip
        +DateTime timestamp
    }

    User "1" --> "1" Wallet : owns
    Wallet "1" --> "0..*" Transaction : has
    Transaction "1" --> "1" LedgerEntry : generates
    Transaction "1" --> "0..1" Transaction : reversalOf
    PaymentOrder "1" --> "1" Wallet : references
    PaymentOrder "1" --> "0..*" Refund : contains
    WebhookEvent "1" --> "0..*" Outbox : triggers
    Outbox "1" --> "1" NotificationLog : logs attempts
    AuditLog "1" --> "0..*" Transaction : records
```

## Sequence Diagrams (Mermaid)

### Top‑up (Razorpay)
```mermaid
sequenceDiagram
    participant Client
    participant API
    participant WalletSrv
    participant DB
    participant Razorpay
    participant Outbox

    Client->>API: POST /wallet/topup {amount, idempotencyKey}
    API->>WalletSrv: validate limits, create Txn(PENDING)
    WalletSrv->>DB: insert Transaction (PENDING)
    WalletSrv->>Razorpay: create order
    Razorpay-->>WalletSrv: orderId
    WalletSrv->>Outbox: write TOPUP_CREATED event
    WalletSrv->>DB: update Transaction status to PENDING (await webhook)
    Outbox-->>Worker: enqueue email/whatsapp notification
    Worker-->>Outbox: mark SENT after delivery
```

### Debit
```mermaid
sequenceDiagram
    participant Client
    participant API
    participant WalletSrv
    participant DB
    participant Ledger

    Client->>API: POST /wallet/debit {amount, idempotencyKey}
    API->>WalletSrv: lock wallet (sorted id order)
    WalletSrv->>DB: findOneAndUpdate balance (conditional decrement)
    DB-->>WalletSrv: balance updated
    WalletSrv->>Ledger: insert DEBIT entry (balanceAfter)
    WalletSrv->>Outbox: write DEBIT event
    WalletSrv->>DB: update Transaction status to SUCCESS
    Outbox-->>Worker: enqueue DEBIT notification
```

### Refund
```mermaid
sequenceDiagram
    participant Client
    participant API
    participant WalletSrv
    participant DB
    participant Razorpay
    participant Outbox

    Client->>API: POST /wallet/transactions/{id}/refund {amount}
    API->>WalletSrv: lock wallet, check balance
    alt Sufficient funds
        WalletSrv->>Razorpay: initiate refund (if external)
        Razorpay-->>WalletSrv: refund processed
        WalletSrv->>DB: insert CREDIT ledger entry
        WalletSrv->>Outbox: write REFUND event
        WalletSrv->>Txn: set status to REFUNDED
        WalletSrv-->>API: 200 {txnId}
    else Insufficient funds
        WalletSrv-->>API: 403 InsufficientFunds
    end
```

### Reversal (Admin)
```mermaid
sequenceDiagram
    participant Admin
    participant API
    participant WalletSrv
    participant DB
    participant Ledger
    participant Outbox

    Admin->>API: POST /wallet/transactions/{id}/reverse
    API->>WalletSrv: validate reversal eligibility
    WalletSrv->>DB: create REVERSAL Transaction (opposite direction)
    DB-->>WalletSrv: new txnId
    WalletSrv->>Ledger: insert DEBIT/CREDIT entries (reverse)
    WalletSrv->>Outbox: write REVERSAL event
    WalletSrv->>Txn: mark original SUCCESS -> REVERSED
    WalletSrv-->>API: 200 {txnId}
```

## Transaction State Machine
- **INITIATED** → **PENDING** → **SUCCESS** / **FAILED**
- **SUCCESS** → **REVERSED** / **PARTIALLY_REFUNDED** / **REFUNDED**
- **REVERSED** → **REVERSAL** (blocked)
- **PARTIALLY_REFUNDED** → **REFUNDED** (final)
- Illegal transitions → throw `IllegalStateException`

## Constraints & Edge Cases
- **Integer paise**: all amounts stored as `Long` (paise). No float.
- **Atomic balance update**: `findOneAndUpdate({_id, balance:{$gte:amt}}, {$inc:{balance:-amt, version:1}})`
- **Idempotency**: unique index `userId+idempotencyKey`; duplicate key returns existing result.
- **Deadlock avoidance**: lock wallets in ascending `_id` order for transfers; block self‑transfer.
- **Frozen/Closed wallets**: block debit; allow admin credit/reverse; reject all operations on closed.
- **Webhook replay**: dedup via unique `eventId`; ignore duplicates.
- **Outbox failure**: retry with exponential backoff up to 5 attempts; after DLQ, log and continue money flow.
- **Reconciliation**: periodic job sums ledger per wallet, compares to `wallet.balance`; repairs mismatches via compensated entries.

## Implementation Notes
- Use Mongoose sessions for every money mutation.
- Retry logic on `TransientTransactionError` with jitter.
- Structured logging (pino) includes `txnId` correlation.
- JWT auth, role‑based access control on admin endpoints.
- Health check `/healthz` returns 200 if DB and Redis reachable.

PHASE 0 DONE