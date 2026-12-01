# HLD.md
## Overview
Mermaid diagram of system architecture.

```mermaid
flowchart TD
    Client[Client] -->|REST| API[API Layer (Express)]
    API -->|calls| WalletSrv[Wallet Service]
    WalletSrv -->|MongoDB txn| DB[MongoDB (replica set)]
    WalletSrv -->|Outbox write| Outbox[Outbox Collection]
    Outbox -->|BullMQ worker| Worker[Worker (BullMQ)]
    Worker -->|Email| EmailSrv[Email Provider]
    Worker -->|WhatsApp| WhatsAppSrv[WhatsApp Cloud API]
    API -->|Razorpay webhook| Razorpay[Razorpay]
    Razorpay -->|verify| WalletSrv
    WalletSrv -->|PaymentOrder| PaymentSrv[Payment Service]
    PaymentSrv -->|Ledger| Ledger[Ledger Collection]
    Ledger -->|Balance projection| Wallet[Wallet Collection]
    classDef component fill:#f9f,stroke:#333,stroke-width:2px;
    class Client,API,WalletSrv,DB,Outbox,Worker,EmailSrv,WhatsAppSrv,Razorpay,PaymentSrv,Ledger,Wallet component;
```

## Components
- **API Layer**: Express routes, JWT auth, rate limiting, validation.
- **Wallet Service**: Business logic, transaction handling, ledger updates.
- **Payment Service**: Razorpay integration, order management.
- **Ledger**: Append‑only transaction log (immutable).
- **Outbox**: Transactional notification queue (same DB txn).
- **Worker**: BullMQ consumer, retries, DLQ.
- **Notification Providers**: Nodemailer, WhatsApp Cloud API.
- **Reconciliation Cron**: Verifies ledger vs wallet balance.

## Data Model Highlights
| Entity | Key Fields | Notes |
|--------|------------|-------|
| User | `userId`, `email`, `phone`, `whatsappOptIn`, `status` | Unique `userId`. |
| Wallet | `userId` (unique), `balance`, `heldBalance`, `currency=INR`, `status`, `limits` | Cached projection. |
| Transaction | `txnId` (UUID), `walletId`, `type`, `amount`, `status`, `idempotencyKey`, `reversalOf`, `meta` | Immutable record. |
| LedgerEntry | `txnId`, `walletId`, `direction`, `amount`, `balanceAfter`, `createdAt` | Immutable, indexed on `walletId, createdAt`. |
| PaymentOrder | `userId`, `walletId`, `razorpayOrderId`, `razorpayPaymentId`, `amount`, `status`, `refunds[]`, `rawWebhook` | Idempotent via `razorpayOrderId`. |
| Outbox | `eventType`, `payload`, `channels[]`, `status`, `attempts`, `nextRetryAt` | Same txn as money change. |
| NotificationLog | `userId`, `channel`, `template`, `status`, `providerId`, `error` | Audit of delivery attempts. |
| AuditLog | `actor`, `action`, `entity`, `before`, `after`, `ip`, `timestamp` | Audit trail. |

## Sequence Diagrams (Mermaid)

### Top‑up Flow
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

### Debit Flow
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

### Refund Flow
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

### Reversal Flow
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

## Non‑Functional Requirements
- **Idempotency**: unique index `userId+idempotencyKey`; replay returns original result.
- **ACID**: all money changes wrapped in `session.withTransaction()`; retry on transient errors.
- **Auditability**: `AuditLog` captures actor, action, before/after, IP.
- **Scalability**: stateless API, Redis for queues/locks, Mongo replica set.
- **Consistency**: `sum(ledger) == wallet.balance` verified by Reconciliation job.

PHASE 0 DONE