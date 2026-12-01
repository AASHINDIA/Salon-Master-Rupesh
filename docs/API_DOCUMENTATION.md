# Salon Master — Wallet API Documentation

**Version:** 1.0.0
**Last updated:** 2026-12-01
**Source of truth:** this document is generated from the code in `src/modules/*`, `src/models/*`, `src/core/*` and `src/Config/*`. If a response shape differs from this file, the code wins — please open an issue.

---

## Table of contents

1. [Overview](#1-overview)
2. [Authentication & authorization](#2-authentication--authorization)
3. [Conventions](#3-conventions)
4. [Endpoint index](#4-endpoint-index)
5. [Wallet endpoints](#5-wallet-endpoints)
6. [Payment endpoints (Razorpay)](#6-payment-endpoints-razorpay)
7. [Transaction endpoints](#7-transaction-endpoints)
8. [Notification endpoint](#8-notification-endpoint)
9. [Admin endpoints](#9-admin-endpoints)
10. [System endpoints](#10-system-endpoints)
11. [Data models](#11-data-models)
12. [Wallet invariants & transaction lifecycle](#12-wallet-invariants--transaction-lifecycle)
13. [Error reference](#13-error-reference)
14. [Rate limits](#14-rate-limits)
15. [Background jobs](#15-background-jobs)
16. [Notifications & outbox](#16-notifications--outbox)
17. [End-to-end flows](#17-end-to-end-flows)
18. [Configuration](#18-configuration)
19. [Running & testing](#19-running--testing)
20. [Known limitations](#20-known-limitations)

---

## 1. Overview

The wallet service is a production-oriented, prepaid balance system for Salon Master. It provides:

| Capability | Implementation |
|---|---|
| Double-entry ledger | `LedgerEntry` — every balance change writes one entry |
| Atomic money movement | MongoDB multi-document transactions (`session`) |
| Optimistic concurrency | `Wallet.version` incremented on every mutation |
| Payment collection | Razorpay orders + signature verification + refunds |
| Reliable notifications | Transactional outbox → email / WhatsApp |
| Idempotency | Unique `(walletId, idempotencyKey)` index on `Transaction` |
| Audit trail | `WalletAuditLog`, `WebhookEvent`, `NotificationLog` |

### Base URL

```
http://<host>:<PORT>/api/v1
```

`PORT` comes from the environment (default `3000`). Local example:

```
http://localhost:3000/api/v1
```

### Service map

| Prefix | Module | Purpose |
|---|---|---|
| `/api/v1/wallet` | `src/modules/wallet` | Balance, credit/debit, transfers, holds |
| `/api/v1/payment` | `src/modules/payment` | Razorpay orders, verification, refunds, webhooks |
| `/api/v1/transactions` | `src/modules/transaction` | Unified transaction API + admin reversal |
| `/api/v1/notifications` | `src/modules/notification` | On-demand email / WhatsApp |
| `/api/v1/admin` | `src/modules/admin` | Cross-wallet listing, freeze, reconciliation |
| `/healthz`, `/api/monitoring`, `/api/docs` | `src/monitoring`, `src/docs` | Ops endpoints |

> **MongoDB requirement:** all money-moving endpoints open a transaction session. MongoDB must run as a **replica set** (a single-node replica set is enough). A standalone `mongod` will fail with `Transaction numbers are only allowed on a replica set member or mongos`.

---

## 2. Authentication & authorization

All wallet, payment, transaction, notification and admin endpoints require a JWT:

```http
Authorization: Bearer <jwt_token>
Content-Type: application/json
```

The token is verified with `JWT_SECRET` by `src/core/auth.js`. The decoded payload is attached to `req.user`.

### Token payload

```json
{
  "id": "665f1c2ab7e4a12f9c8d7e01",
  "role": "USER",
  "iat": 1796122059,
  "exp": 1796726859
}
```

| Claim | Required | Description |
|---|---|---|
| `id` | yes | Mongo `_id` of the wallet owner. Used to resolve the caller's wallet. |
| `role` | yes | `USER` or `ADMIN`. Case-sensitive. |
| `iat`, `exp` | yes | Standard JWT timestamps (`JWT_EXPIRES_IN`, default `7d`). |

Tokens are issued by the main application (`POST /api/v1/auth/...`). The wallet service does not issue tokens.

### Authorization rules

| Rule | Applies to |
|---|---|
| Valid JWT | every endpoint below except system endpoints |
| `role === "ADMIN"` | `GET /admin/transactions`, `POST /admin/wallets/:walletId/*`, `POST /transactions/:id/reverse` |

### Auth failures

| Situation | Status | Body |
|---|---|---|
| Missing / malformed `Authorization` header | `401` | `{"success":false,"error":{"code":401,"message":"Unauthorized"}}` |
| Invalid or expired token | `401` | same as above |
| Valid token, insufficient role | `403` | `{"success":false,"error":{"code":403,"message":"Forbidden"}}` |

### Public endpoints (no JWT)

- `GET /healthz`
- `GET /api/monitoring/health`
- `GET /api/monitoring/ready`
- `GET /api/monitoring/metrics`
- `GET /api/docs` (Swagger UI)

---

## 3. Conventions

### 3.1 Money

All amounts are **integers in paise** (1 INR = 100 paise). No floats, no decimals.

| INR | Paise (`amount`) |
|---|---|
| ₹1 | `100` |
| ₹100 | `10000` |
| ₹1,000 | `100000` |
| ₹20,000 | `2000000` |
| ₹10,00,000 | `100000000` |

Validation caps `amount` at `100000000` paise (₹10,00,000) on wallet and payment endpoints.

### 3.2 Response envelopes

Success:

```json
{ "success": true, "data": { } }
```

Paginated list:

```json
{
  "success": true,
  "data": [ ],
  "hasMore": true,
  "nextCursor": "665f1c2ab7e4a12f9c8d7e01"
}
```

Error:

```json
{
  "success": false,
  "error": { "code": 400, "message": "Validation failed: \"amount\" is required" }
}
```

### 3.3 Timestamps

All timestamps are ISO-8601 UTC strings, e.g. `2026-12-01T10:30:00.000Z`.

### 3.4 Pagination

List endpoints use **cursor pagination on Mongo `_id`** (descending):

| Query param | Type | Default | Notes |
|---|---|---|---|
| `cursor` | string (ObjectId) | — | `_id` of the last item from the previous page |
| `limit` | integer | `20` (wallet/transactions), `50` (admin) | Wallet/transaction endpoints validate `1..100`; the admin endpoint does not validate |

`hasMore` indicates another page exists. Pass `nextCursor` back as `cursor`. When `hasMore` is `false`, `nextCursor` is `null`.

### 3.5 Idempotency

Every mutating wallet/transaction request requires a client-generated `idempotencyKey`.

- Format: any non-empty string. UUID v4 recommended.
- Uniqueness scope: **per wallet** — unique compound index `(walletId, idempotencyKey)`.
- Behaviour: a **retry with the same key is rejected** by MongoDB with a duplicate-key error. The API surfaces this as HTTP `500` with a message containing `E11000 duplicate key error`. The original transaction is **not** duplicated and **no stored response is replayed**.
- Reusing one key across different operation types on the same wallet also collides.

> Generate a fresh key per logical operation. Do not reuse a key to "check the result" — read the transaction list instead.

### 3.6 Validation behaviour

- Wallet and payment bodies are validated with Joi using `stripUnknown: true` — unknown fields are silently removed.
- `POST /transactions` validates in the controller without `stripUnknown` — unknown fields are ignored.
- Validation failures return `400` with all messages joined, e.g.
  `Validation failed: "amount" must be a positive number, "idempotencyKey" is required`.

---

## 4. Endpoint index

Paths are relative to `/api/v1` unless noted.

| Method | Path | Auth | Description |
|---|---|---|---|
| GET | `/wallet` | JWT | Get caller's wallet |
| GET | `/wallet/transactions` | JWT | Caller's transaction history |
| GET | `/wallet/transactions/:id` | JWT | Single transaction by Mongo `_id` |
| POST | `/wallet/credit` | JWT | Credit the caller's wallet |
| POST | `/wallet/debit` | JWT | Debit the caller's wallet |
| POST | `/wallet/transfer` | JWT | Move funds between two wallets |
| POST | `/wallet/hold` | JWT | Reserve funds (balance → heldBalance) |
| POST | `/wallet/hold/:id/release` | JWT | Release a reservation |
| POST | `/wallet/hold/:id/capture` | JWT | Consume a reservation (final debit) |
| POST | `/payment/orders` | JWT | Create a Razorpay order |
| POST | `/payment/verify` | JWT | Verify signature and settle |
| POST | `/payment/refund` | JWT | Initiate a Razorpay refund |
| POST | `/payment/webhooks/razorpay` | JWT* | Ingest a Razorpay event |
| POST | `/transactions` | JWT | Unified transaction endpoint |
| GET | `/transactions` | JWT | Caller's transaction history |
| GET | `/transactions/:id` | JWT | Single transaction by `txnId` (UUID) |
| POST | `/transactions/:id/reverse` | JWT + ADMIN | Reverse a transaction |
| POST | `/notifications` | JWT | Send an email / WhatsApp message |
| GET | `/admin/transactions` | JWT + ADMIN | All transactions, all wallets |
| POST | `/admin/wallets/:walletId/freeze-unfreeze` | JWT + ADMIN | Change wallet status |
| POST | `/admin/wallets/:walletId/reconcile` | JWT + ADMIN | Compare balance vs ledger |
| GET | `/healthz` | — | Liveness (root-level) |
| GET | `/api/monitoring/health` | — | Detailed health |
| GET | `/api/monitoring/ready` | — | Readiness (DB state) |
| GET | `/api/monitoring/metrics` | — | Prometheus metrics |
| GET | `/api/docs` | — | Swagger UI |

\* See [6.4](#64-post-paymentwebhooksrazorpay) — the route is currently behind JWT middleware.

---

## 5. Wallet endpoints

Every wallet endpoint resolves the caller's wallet from `req.user.id`. **If the user has no wallet document, mutating endpoints fail with HTTP 500** (they dereference a missing wallet). Provision the wallet before calling them. `GET /wallet` is the only endpoint that returns a clean `404`.

### 5.1 GET `/wallet`

Returns the caller's wallet.

**Response `200`**

```json
{
  "success": true,
  "data": {
    "_id": "665f1c2ab7e4a12f9c8d7eaa",
    "userId": "665f1c2ab7e4a12f9c8d7e01",
    "balance": 100000,
    "heldBalance": 20000,
    "currency": "INR",
    "status": "ACTIVE",
    "version": 12,
    "limits": {
      "dailyMax": 10000000,
      "perTxnMax": 2000000,
      "maxBalance": 100000000
    },
    "createdAt": "2026-11-01T09:00:00.000Z",
    "updatedAt": "2026-12-01T10:30:00.000Z",
    "__v": 0
  }
}
```

| Error | Status | Message |
|---|---|---|
| No token / bad token | 401 | `Unauthorized` |
| No wallet for user | 404 | `Wallet not found` |

```bash
curl -s http://localhost:3000/api/v1/wallet \
  -H "Authorization: Bearer $TOKEN"
```

---

### 5.2 GET `/wallet/transactions`

Cursor-paginated transaction history for the caller's wallet.

**Query**

| Param | Type | Default | Constraints |
|---|---|---|---|
| `cursor` | string | — | Mongo `_id` of the last item |
| `limit` | integer | 20 | 1–100 |

**Response `200`**

```json
{
  "success": true,
  "data": [
    {
      "_id": "665f1d11b7e4a12f9c8d8001",
      "txnId": "3f2b8c1e-9d4a-4b2f-8e11-2c7f9a6d5b10",
      "walletId": "665f1c2ab7e4a12f9c8d7eaa",
      "type": "CREDIT",
      "amount": 50000,
      "status": "SUCCESS",
      "idempotencyKey": "client-key-001",
      "referenceType": "MANUAL",
      "referenceId": "topup-note-1",
      "createdAt": "2026-12-01T10:30:00.000Z",
      "updatedAt": "2026-12-01T10:30:00.000Z"
    }
  ],
  "hasMore": false,
  "nextCursor": null
}
```

**Errors:** `400` invalid `limit`; `401`; `500` on unexpected failure.

---

### 5.3 GET `/wallet/transactions/:id`

Fetch one transaction **by Mongo `_id`**, scoped to the caller's wallet.

| Path param | Type | Description |
|---|---|---|
| `id` | string | Mongo `_id` (`_id` field), **not** `txnId` |

**Response `200`:** `{ "success": true, "data": { …transaction… } }`

| Error | Status | Message |
|---|---|---|
| Not found / other wallet | 404 | `Transaction not found` |
| Malformed ObjectId | 500 | Mongoose `CastError` message |

---

### 5.4 POST `/wallet/credit`

Credits the caller's wallet. No upper balance check is applied.

**Body**

| Field | Type | Required | Constraints |
|---|---|---|---|
| `amount` | integer | yes | > 0, ≤ 100000000 |
| `idempotencyKey` | string | yes | unique per wallet |

```json
{
  "amount": 50000,
  "idempotencyKey": "credit-2026-12-01-001"
}
```

**Response `200`**

```json
{
  "success": true,
  "data": {
    "wallet": { "_id": "…", "balance": 150000, "heldBalance": 20000, "version": 13 },
    "txn": {
      "_id": "665f1d11b7e4a12f9c8d8001",
      "txnId": "3f2b8c1e-9d4a-4b2f-8e11-2c7f9a6d5b10",
      "walletId": "…",
      "type": "CREDIT",
      "amount": 50000,
      "status": "SUCCESS",
      "idempotencyKey": "credit-2026-12-01-001",
      "referenceType": "MANUAL"
    },
    "ledgerEntry": {
      "txnId": "3f2b8c1e-9d4a-4b2f-8e11-2c7f9a6d5b10",
      "direction": "CREDIT",
      "amount": 50000,
      "balanceAfter": 150000
    }
  }
}
```

| Error | Status | Message |
|---|---|---|
| Validation | 400 | `Validation failed: …` |
| No wallet / wallet not ACTIVE | 500 | `Wallet not found or not active` |
| Duplicate key | 500 | `E11000 duplicate key error …` |

> In production, credits should originate from payments (`/payment/*`) or admin tooling — not from clients.

---

### 5.5 POST `/wallet/debit`

Debits the caller's wallet. The update is conditional (`balance >= amount` and `status === "ACTIVE"`), so it is safe under concurrency.

**Body**

| Field | Type | Required | Constraints |
|---|---|---|---|
| `amount` | integer | yes | > 0, ≤ 100000000 |
| `idempotencyKey` | string | yes | unique per wallet |

```json
{ "amount": 50000, "idempotencyKey": "debit-2026-12-01-001" }
```

**Response `200`:** same shape as `/wallet/credit` with `type: "DEBIT"` and a `DEBIT` ledger entry.

| Error | Status | Message |
|---|---|---|
| Validation | 400 | `Validation failed: …` |
| Insufficient balance / inactive | 500 | `Insufficient funds or wallet not active` |
| Duplicate key | 500 | `E11000 duplicate key error …` |

---

### 5.6 POST `/wallet/transfer`

Moves funds between two wallets. Both wallets must be `ACTIVE`; self-transfer is rejected. Wallets are locked in sorted `_id` order to avoid deadlocks.

**Body**

| Field | Type | Required | Constraints |
|---|---|---|---|
| `amount` | integer | yes | > 0, ≤ 100000000 |
| `toWalletId` | string | yes | Mongo `_id` of the **target wallet** (not a user id) |
| `idempotencyKey` | string | yes | unique per wallet |

```json
{
  "amount": 25000,
  "toWalletId": "665f1c2ab7e4a12f9c8d7ebb",
  "idempotencyKey": "transfer-2026-12-01-001"
}
```

**Response `200`**

```json
{
  "success": true,
  "data": {
    "fromWallet": { "_id": "…", "balance": 75000, "version": 14 },
    "toWallet":   { "_id": "…", "balance": 125000, "version": 9 },
    "debitTxn": {
      "txnId": "…", "type": "DEBIT", "amount": 25000, "status": "SUCCESS",
      "referenceType": "TRANSFER", "referenceId": "665f1c2ab7e4a12f9c8d7ebb"
    },
    "creditTxn": {
      "txnId": "…", "type": "CREDIT", "amount": 25000, "status": "SUCCESS",
      "referenceType": "TRANSFER", "referenceId": "665f1c2ab7e4a12f9c8d7eaa"
    }
  }
}
```

| Error | Status | Message |
|---|---|---|
| Validation | 400 | `Validation failed: …` |
| Target wallet missing | 404 | `Target wallet not found` |
| Self-transfer | 500 | `Self-transfer not allowed` |
| Insufficient funds | 500 | `Insufficient funds` |
| Either wallet not ACTIVE | 500 | `One or both wallets not found or not active` |

---

### 5.7 POST `/wallet/hold`

Reserves funds: `balance -= amount`, `heldBalance += amount`. The reservation is a `HOLD` transaction with a `DEBIT` ledger entry.

**Body**

| Field | Type | Required |
|---|---|---|
| `amount` | integer | yes (> 0, ≤ 100000000) |
| `idempotencyKey` | string | yes |

**Response `200`:** `{ wallet, txn (type HOLD), ledgerEntry }`

| Error | Status | Message |
|---|---|---|
| Validation | 400 | `Validation failed: …` |
| Insufficient balance / inactive | 500 | `Insufficient funds or wallet not active` |

---

### 5.8 POST `/wallet/hold/:id/release`

Returns reserved funds: `heldBalance -= amount`, `balance += amount`. Writes a `RELEASE` transaction with a `CREDIT` ledger entry.

> The `:id` path segment is **accepted but ignored**. The reservation to release is taken from `holdTxnId` in the body.

**Path**

| Param | Type | Description |
|---|---|---|
| `id` | string | Ignored placeholder |

**Body**

| Field | Type | Required | Description |
|---|---|---|---|
| `holdTxnId` | string | yes | Recorded as `referenceId` on the RELEASE transaction |
| `amount` | integer | yes | Must be ≤ current `heldBalance` |
| `idempotencyKey` | string | yes | |

```json
{
  "holdTxnId": "665f1d11b7e4a12f9c8d8002",
  "amount": 20000,
  "idempotencyKey": "release-2026-12-01-001"
}
```

**Response `200`:** `{ wallet, txn (type RELEASE), ledgerEntry }`

| Error | Status | Message |
|---|---|---|
| Validation | 400 | `Validation failed: …` |
| Held balance too low / inactive | 500 | `Insufficient held balance or wallet not active` |

---

### 5.9 POST `/wallet/hold/:id/capture`

Consumes a reservation (final debit): `heldBalance -= amount`. Writes a `CAPTURE` transaction with a `DEBIT` ledger entry.

> The `:id` path segment is ignored. The HOLD transaction is looked up by `holdTxnId`, which **must be the Mongo `_id` of a `HOLD` transaction** in `SUCCESS` state.

**Body**

| Field | Type | Required | Description |
|---|---|---|---|
| `holdTxnId` | string | yes | Mongo `_id` of the HOLD transaction |
| `amount` | integer | yes | Amount to capture (≤ held balance) |
| `idempotencyKey` | string | yes | |

```json
{
  "holdTxnId": "665f1d11b7e4a12f9c8d8002",
  "amount": 20000,
  "idempotencyKey": "capture-2026-12-01-001"
}
```

**Response `200`**

```json
{
  "success": true,
  "data": {
    "wallet": { "_id": "…", "balance": 50000, "heldBalance": 0, "version": 16 },
    "captureTxn": { "txnId": "…", "type": "CAPTURE", "amount": 20000, "status": "SUCCESS" },
    "ledgerEntry": { "direction": "DEBIT", "amount": 20000, "balanceAfter": 50000 }
  }
}
```

| Error | Status | Message |
|---|---|---|
| Validation | 400 | `Validation failed: …` |
| Hold not found / not SUCCESS | 500 | `Hold transaction not found` |
| Held balance too low | 500 | `Insufficient held balance or wallet not active` |

---

## 6. Payment endpoints (Razorpay)

### 6.1 POST `/payment/orders`

Creates a Razorpay order and a local `PaymentOrder` + `PENDING` `TOPUP` transaction.

**Body**

| Field | Type | Required | Constraints |
|---|---|---|---|
| `amount` | integer | yes | > 0, ≤ 100000000 (paise) |
| `referenceType` | string | yes | `PAYMENT_ORDER` \| `TRANSFER` |
| `referenceId` | string | yes | Your own reference (order id, invoice, etc.) |

```json
{
  "amount": 100000,
  "referenceType": "PAYMENT_ORDER",
  "referenceId": "ORDER-2026-12-01-001"
}
```

**Response `200`**

```json
{
  "success": true,
  "data": {
    "order": {
      "id": "order_O9xY2abcDEF123",
      "entity": "order",
      "amount": 100000,
      "amount_paid": 0,
      "amount_due": 100000,
      "currency": "INR",
      "receipt": "ORDER_9b2f0d1e-4c3a-4e5f-9a1b-2c3d4e5f6a7b",
      "status": "created",
      "notes": { "userId": "…", "walletId": "…", "referenceType": "PAYMENT_ORDER", "referenceId": "ORDER-2026-12-01-001" },
      "created_at": 1796122200
    },
    "paymentOrder": {
      "_id": "665f1e00b7e4a12f9c8d8100",
      "userId": "665f1c2ab7e4a12f9c8d7e01",
      "walletId": "665f1c2ab7e4a12f9c8d7eaa",
      "razorpayOrderId": "order_O9xY2abcDEF123",
      "razorpayPaymentId": "",
      "amount": 100000,
      "status": "CREATED",
      "referenceType": "PAYMENT_ORDER",
      "referenceId": "ORDER-2026-12-01-001",
      "refunds": []
    },
    "txn": {
      "_id": "665f1e00b7e4a12f9c8d8101",
      "txnId": "…",
      "walletId": "…",
      "type": "TOPUP",
      "amount": 100000,
      "status": "PENDING",
      "idempotencyKey": "topup:order_O9xY2abcDEF123:<uuid>",
      "referenceType": "PAYMENT_ORDER",
      "referenceId": "ORDER-2026-12-01-001"
    }
  }
}
```

**Errors**

| Status | Message |
|---|---|
| 400 | `Validation failed: …` / Joi message |
| 404 | `Wallet not found` |
| 500 | Razorpay API error message |

**Client flow:** hand `data.order.id` and `data.order.amount` to Razorpay Checkout.

---

### 6.2 POST `/payment/verify`

Verifies the Razorpay checkout signature and, on success, settles the payment (marks the order `PAID` and credits the wallet).

**Body**

| Field | Type | Required | Description |
|---|---|---|---|
| `order_id` | string | yes | Razorpay order id (`order_…`) |
| `payment_id` | string | yes | Razorpay payment id (`pay_…`) |
| `signature` | string | yes | `razorpay_signature` from Checkout |

```json
{
  "order_id": "order_O9xY2abcDEF123",
  "payment_id": "pay_O9xY2xyzABC456",
  "signature": "9ef4dffbfd84f1318f6739a3ce9dcf6a5002189d64b117fd6501e4e4f1b4a1d5"
}
```

Signature is HMAC-SHA256 of `order_id + "|" + payment_id` keyed with `RAZORPAY_KEY_SECRET`.

**Response `200` (first call)**

```json
{
  "success": true,
  "data": {
    "wallet": { "_id": "…", "balance": 200000, "heldBalance": 0, "version": 17 },
    "txn": { "txnId": "…", "type": "CREDIT", "amount": 100000, "status": "SUCCESS" }
  }
}
```

**Response `200` (already settled)**

```json
{ "success": true, "data": { "alreadySettled": true } }
```

**Errors**

| Status | Message |
|---|---|
| 400 | `Invalid signature` |
| 400 | `Validation failed: …` |
| 404 | `Payment order not found` |
| 500 | `Payment amount mismatch` / `Internal Server Error` |

Settlement also cross-checks the amount with `razorpay.payments.fetch(payment_id)`; a mismatch aborts the transaction.

---

### 6.3 POST `/payment/refund`

Initiates a Razorpay refund for a **PAID** payment order and records it as `PROCESSING`. The wallet is credited only when Razorpay confirms via the `refund.processed` webhook.

**Body**

| Field | Type | Required | Constraints |
|---|---|---|---|
| `paymentOrderId` | string | yes | Mongo `_id` of the `PaymentOrder` |
| `amount` | integer | yes | > 0; cumulative refunds must not exceed the payment amount |
| `reason` | string | no | Sent to Razorpay as a note (default `requested_by_customer`) |

```json
{
  "paymentOrderId": "665f1e00b7e4a12f9c8d8100",
  "amount": 50000,
  "reason": "Customer request"
}
```

**Response `200`**

```json
{
  "success": true,
  "data": {
    "refundId": "refund_9d1c2b3a-4e5f-4a6b-8c7d-1e2f3a4b5c6d",
    "razorpayRefundId": "rfnd_O9xY2refund789",
    "status": "PROCESSING"
  }
}
```

**Errors**

| Status | Message |
|---|---|
| 400 | `Payment not completed, cannot refund` |
| 400 | `Payment ID not found` |
| 400 | `Refund amount exceeds payment amount` |
| 404 | `Payment order not found` |
| 500 | Razorpay error message |

---

### 6.4 POST `/payment/webhooks/razorpay`

Ingests a Razorpay event. Events are deduplicated by `event_id` (in-memory map + `WebhookEvent` collection).

> **Important:** this route is currently registered behind `authenticate`, and the body is parsed by `express.json()`. It therefore accepts an **internal relay format**, not a direct Razorpay webhook. See [Known limitations](#20-known-limitations).

**Body**

| Field | Type | Required | Description |
|---|---|---|---|
| `event_id` | string | yes | Razorpay event id (`evt_…`) — used for dedupe |
| `type` | string | yes | `payment.captured`, `payment.failed`, `refund.processed`, `refund.failed` |
| `payload` | string | yes | **JSON-encoded string** of the event payload |

```json
{
  "event_id": "evt_O9xY2abcDEF999",
  "type": "payment.captured",
  "payload": "{\"payment_id\":\"pay_O9xY2xyzABC456\"}"
}
```

Payload fields read per event:

| `type` | Fields used |
|---|---|
| `payment.captured` | `payment_id` |
| `payment.failed` | `payment_id`, `error_description` |
| `refund.processed` | `payment_id`, `refund_id` |
| `refund.failed` | `payment_id`, `refund_id` |

**Response `200`**

```json
{ "success": true }
```

Duplicate events return `200` without reprocessing. Unknown event types are acknowledged and recorded.

**Errors:** `400` validation; `500` on processing failure.

---

## 7. Transaction endpoints

### 7.1 POST `/transactions`

Unified entry point for all money movements. Prefer the specific `/wallet/*` endpoints unless you need the generic form.

**Body**

| Field | Type | Required | Notes |
|---|---|---|---|
| `type` | string | yes | `DEBIT` \| `CREDIT` \| `TRANSFER` \| `HOLD` \| `RELEASE` \| `CAPTURE` |
| `amount` | integer | yes | > 0 |
| `idempotencyKey` | string | yes | |
| `referenceType` | string | no | `PAYMENT_ORDER` \| `TRANSFER` \| `REFUND` \| `HOLD` \| `MANUAL` |
| `referenceId` | string | conditional | Required for `RELEASE` and `CAPTURE`; for `CAPTURE` it must be the HOLD transaction's Mongo `_id` |
| `reversalOf` | string | no | Marks this entry as a reversal of another `txnId` |
| `toWalletId` | string | conditional | Required for `TRANSFER`; Mongo `_id` of the target wallet |

**Examples**

```json
{ "type": "DEBIT", "amount": 50000, "idempotencyKey": "k-1" }
```

```json
{ "type": "TRANSFER", "amount": 50000, "idempotencyKey": "k-2", "toWalletId": "665f1c2ab7e4a12f9c8d7ebb" }
```

```json
{ "type": "RELEASE", "amount": 20000, "idempotencyKey": "k-3", "referenceId": "665f1d11b7e4a12f9c8d8002" }
```

```json
{ "type": "CAPTURE", "amount": 20000, "idempotencyKey": "k-4", "referenceId": "665f1d11b7e4a12f9c8d8002" }
```

**Response `200`** — `data` depends on `type`:

| `type` | `data` shape |
|---|---|
| `DEBIT`, `CREDIT`, `HOLD` | `{ wallet, txn, ledgerEntry }` |
| `TRANSFER` | `{ fromWallet, toWallet, debitTxn, creditTxn }` |
| `RELEASE` | `{ wallet, txn, ledgerEntry }` |
| `CAPTURE` | `{ wallet, captureTxn, ledgerEntry }` |

**Errors**

| Status | Message |
|---|---|
| 400 | `Validation failed: …` / Joi message |
| 400 | `toWalletId required for transfer` |
| 400 | `holdTxnId required for release` / `… for capture` |
| 404 | `Wallet not found` / `Target wallet not found` |
| 500 | `Insufficient funds or wallet not active`, `Insufficient held balance or wallet not active`, `Hold transaction not found`, `Self-transfer not allowed` |

---

### 7.2 GET `/transactions`

Identical behaviour to `GET /wallet/transactions` (same query params and response envelope).

---

### 7.3 GET `/transactions/:id`

Fetch a transaction **by `txnId` (UUID)**, scoped to the caller's wallet.

| Path param | Type | Description |
|---|---|---|
| `id` | string | `txnId` UUID (not the Mongo `_id`) |

**Response `200`:** `{ "success": true, "data": { …transaction… } }`

| Error | Status | Message |
|---|---|---|
| Not found | 404 | `Transaction not found` |
| No wallet | 404 | `Wallet not found` |

> Note the inconsistency: `/wallet/transactions/:id` takes the Mongo `_id`, while `/transactions/:id` takes `txnId`.

---

### 7.4 POST `/transactions/:id/reverse` — ADMIN

Creates a compensating transaction and marks the original `REVERSED`. The wallet balance is adjusted by the opposite amount.

| Path param | Type | Description |
|---|---|---|
| `id` | string | `txnId` UUID of the original transaction |

**Allowed source states:** `SUCCESS`, `PARTIALLY_REFUNDED`.

**Type mapping (reversal creates the opposite type)**

| Original | Reversal type |
|---|---|
| `DEBIT` | `CREDIT` |
| `CREDIT` | `DEBIT` |
| `HOLD` | `RELEASE` |
| `RELEASE` | `HOLD` |
| `CAPTURE` | `RELEASE` |
| `TOPUP` | `DEBIT` |
| `REFUND` | `DEBIT` |
| `TRANSFER` | **not supported** (`Transfer reversal requires special handling`) |

**Response `200`**

```json
{
  "success": true,
  "data": {
    "original": { "txnId": "…", "type": "DEBIT", "amount": 50000, "status": "REVERSED" },
    "reversal": { "txnId": "…", "type": "CREDIT", "amount": 50000, "status": "SUCCESS", "reversalOf": "…" },
    "wallet": { "_id": "…", "balance": 100000, "version": 18 }
  }
}
```

**Errors:** `403` non-admin; `404`/`500` `Transaction not found`; `500` `Cannot reverse in current state`; `500` `Transfer reversal requires special handling`.

```bash
curl -s -X POST http://localhost:3000/api/v1/transactions/$TXN_ID/reverse \
  -H "Authorization: Bearer $ADMIN_TOKEN"
```

---

## 8. Notification endpoint

### POST `/notifications`

Sends an on-demand notification to the **caller** (resolved from `req.user.id`).

**Body**

| Field | Type | Required | Values |
|---|---|---|---|
| `channel` | string | yes | `EMAIL` \| `WHATSAPP` |
| `template` | string | yes | see list below |
| `data` | object | no | Variables passed to the template |

Allowed templates:

```
TOPUP_SUCCESS, TOPUP_FAILED, DEBIT, CREDIT, TRANSFER_SENT, TRANSFER_RECEIVED,
REFUND, REVERSAL, LOW_BALANCE, SECURITY_ALERT,
TOPUP_SUCCESS_WHATSAPP, TRANSFER_RECEIVED_WHATSAPP
```

```json
{
  "channel": "EMAIL",
  "template": "LOW_BALANCE",
  "data": { "balance": 1500, "threshold": 5000 }
}
```

**Response `200`**

```json
{ "success": true, "data": { "success": true } }
```

**Errors**

| Status | Message |
|---|---|
| 400 | `Validation failed: …` |
| 500 | `User not found` |
| 500 | `User not opted in for WhatsApp` |
| 500 | Provider error message (e.g. SMTP failure) |

> `WHATSAPP` requires `whatsappOptIn: true` on the user. Every attempt is written to `NotificationLog`.

> This module exposes **only** `POST /notifications`. There are no GET/read endpoints in the current implementation.

---

## 9. Admin endpoints

All require a JWT with `role: "ADMIN"`.

> `/api/v1/admin` is shared with the main application (claim review, listing creation, bulk import). The wallet admin router is mounted first, so `/api/v1/admin/transactions` and `/api/v1/admin/wallets/...` are handled here.

### 9.1 GET `/admin/transactions`

All transactions across all wallets, newest first.

| Param | Type | Default | Notes |
|---|---|---|---|
| `cursor` | string | — | Mongo `_id` |
| `limit` | integer | 50 | Not validated |

**Response `200`:** paginated envelope with `data`, `hasMore`, `nextCursor`.

---

### 9.2 POST `/admin/wallets/:walletId/freeze-unfreeze`

Changes a wallet's status. A `CLOSED` wallet cannot be modified further.

| Path param | Description |
|---|---|
| `walletId` | Mongo `_id` of the wallet |

**Body**

| Field | Type | Required | Values |
|---|---|---|---|
| `status` | string | yes | `ACTIVE` \| `FROZEN` \| `CLOSED` |

```json
{ "status": "FROZEN" }
```

**Response `200`:** `{ "success": true, "data": { …wallet… } }`

**Errors:** `400` invalid status; `400` `Cannot operate on closed wallet`; `404` `Wallet not found`.

> `FROZEN`/`CLOSED` wallets reject all money movements (`status: "ACTIVE"` is part of every conditional update).

---

### 9.3 POST `/admin/wallets/:walletId/reconcile`

Compares the wallet's stored balance with the sum of its ledger entries.

| Path param | Description |
|---|---|
| `walletId` | Mongo `_id` of the wallet |

**Response `200`**

```json
{
  "success": true,
  "data": {
    "calculatedBalance": 100000,
    "walletBalance": 100000,
    "difference": 0,
    "totalDebits": 500000,
    "totalCredits": 600000,
    "entryCount": 45
  }
}
```

`calculatedBalance = totalCredits − totalDebits`. `heldBalance` is **not** included in this calculation. A mismatch larger than 1 paise is logged as a warning. This endpoint is read-only — it reports, it does not repair.

---

## 10. System endpoints

| Method | Path | Description |
|---|---|---|
| GET | `/healthz` | Liveness — `{"success":true,"status":"ok"}` |
| GET | `/api/monitoring/health` | Detailed health: status, timestamp, uptime, memory |
| GET | `/api/monitoring/ready` | `200` when MongoDB is connected, otherwise `503` |
| GET | `/api/monitoring/metrics` | Prometheus exposition format |
| GET | `/api/docs` | Swagger UI |

### Metrics exposed

| Metric | Type | Labels |
|---|---|---|
| `http_request_duration_seconds` | histogram | `method`, `route`, `status_code` |
| `http_requests_total` | counter | `method`, `route`, `status_code` |
| `wallet_balance_paise` | gauge | `user_id`, `wallet_id` |
| `wallet_operations_total` | counter | `operation`, `status` |
| `payment_orders_total` | counter | `status` |
| `transaction_duration_seconds` | histogram | `type`, `status` |
| `outbox_queue_size` | gauge | — |
| `active_holds_count` | gauge | — |
| `reconciliation_errors_total` | counter | — |
| `process_*`, `nodejs_*` | default | prom-client defaults |

> Swagger UI is mounted at `/api/docs`, but the spec is built from `@openapi` JSDoc comments and **no route file currently contains any**, so the UI shows no paths. This Markdown file is the authoritative reference.

---

## 11. Data models

Mongo collections: `wallets`, `transactions`, `ledgerentries`, `paymentorders`, `webhookevents`, `outboxes`, `notificationlogs`, `wallet_users`, `wallet_audit_logs`.

### 11.1 Wallet

```javascript
{
  _id: ObjectId,
  userId: ObjectId,            // ref: WalletUser
  balance: Number,             // paise, >= 0 in normal operation
  heldBalance: Number,         // paise reserved by holds
  currency: "INR",
  status: "ACTIVE" | "FROZEN" | "CLOSED",
  version: Number,             // optimistic-lock counter, +1 per mutation
  limits: {
    dailyMax: 10000000,        // ₹1,00,000 — stored, not enforced
    perTxnMax: 2000000,        // ₹20,000   — stored, not enforced
    maxBalance: 100000000      // ₹10,00,000 — stored, not enforced
  },
  createdAt: Date,
  updatedAt: Date
}
```

### 11.2 Transaction

```javascript
{
  _id: ObjectId,
  txnId: "uuid",               // public identifier used by /transactions/:id
  walletId: ObjectId,          // ref: WalletAccount
  type: "TOPUP" | "DEBIT" | "CREDIT" | "TRANSFER" | "REFUND"
      | "REVERSAL" | "HOLD" | "RELEASE" | "CAPTURE",
  amount: Number,              // paise
  status: "INITIATED" | "PENDING" | "SUCCESS" | "FAILED"
        | "REVERSED" | "PARTIALLY_REFUNDED" | "REFUNDED",
  idempotencyKey: String,      // unique per wallet
  referenceType: "PAYMENT_ORDER" | "TRANSFER" | "REFUND" | "HOLD" | "MANUAL",
  referenceId: String,
  reversalOf: ObjectId,        // txnId of the reversed transaction
  meta: Object,
  failureReason: String,
  razorpayPaymentId: String,   // set when a TOPUP settles
  createdAt: Date,
  updatedAt: Date
}
```

Indexes: `(walletId, idempotencyKey)` unique, `(walletId, createdAt)`, `(referenceType, referenceId)`, `reversalOf`, `status`, `txnId` unique.

### 11.3 LedgerEntry (double-entry)

```javascript
{
  _id: ObjectId,
  txnId: "uuid",
  walletId: ObjectId,
  direction: "DEBIT" | "CREDIT",
  amount: Number,              // paise
  balanceAfter: Number,        // wallet.balance after this entry
  createdAt: Date
}
```

One entry is written per wallet mutation. For transfers, each side writes its own entry.

### 11.4 PaymentOrder

```javascript
{
  _id: ObjectId,
  userId: ObjectId,
  walletId: ObjectId,
  razorpayOrderId: "order_…",  // unique
  razorpayPaymentId: "pay_…",  // unique, "" until paid
  amount: Number,              // paise
  status: "CREATED" | "PAID" | "FAILED" | "EXPIRED",
  referenceType: String,
  referenceId: String,
  refunds: [{
    refundId: "refund_<uuid>",
    amount: Number,
    status: "PENDING" | "PROCESSING" | "SUCCESS" | "FAILED",
    razorpayRefundId: String
  }],
  rawWebhook: Object,
  createdAt: Date,
  updatedAt: Date
}
```

### 11.5 WebhookEvent

```javascript
{
  eventId: String,             // unique — dedupe key
  type: String,
  payload: Mixed,
  processedAt: Date,
  status: "PENDING" | "PROCESSED" | "FAILED",
  createdAt: Date,
  updatedAt: Date
}
```

### 11.6 Outbox

```javascript
{
  eventType: "TOPUP_SUCCESS" | "DEBIT" | "CREDIT" | "TRANSFER_SENT"
           | "TRANSFER_RECEIVED" | "REFUND" | "REVERSAL"
           | "HOLD" | "RELEASE" | "CAPTURE" | "UNKNOWN",
  payload: {
    email: String, phone: String, subject: String, template: String,
    data: { name, amount, balance, txnId, referenceType, referenceId, … }
  },
  channels: ["EMAIL"] | ["EMAIL","WHATSAPP"],
  status: "PENDING" | "SENT" | "FAILED",
  attempts: Number,
  nextRetryAt: Date,
  createdAt: Date,
  updatedAt: Date
}
```

### 11.7 NotificationLog

```javascript
{
  userId: ObjectId,
  channel: "EMAIL" | "WHATSAPP",
  template: String,
  status: "SUCCESS" | "FAILED",
  providerId: String,
  error: String,
  createdAt: Date
}
```

### 11.8 WalletUser

The wallet module's user projection (collection `wallet_users`). In the merged application, application users live in `users`; this collection is only used by wallet services for notification data.

```javascript
{
  name: String,
  email: String,              // unique
  phone: String,
  whatsappOptIn: Boolean,
  status: "ACTIVE" | "SUSPENDED" | "CLOSED",
  createdAt: Date,
  updatedAt: Date
}
```

### 11.9 WalletAuditLog

```javascript
{
  actor: ObjectId,
  action: String,
  entity: String,
  before: Mixed,
  after: Mixed,
  ip: String,
  createdAt: Date,
  updatedAt: Date
}
```

---

## 12. Wallet invariants & transaction lifecycle

### Balance equation

```
available = balance
reserved  = heldBalance
total     = balance + heldBalance
```

| Operation | balance | heldBalance |
|---|---|---|
| Credit | `+amount` | — |
| Debit | `−amount` | — |
| Hold | `−amount` | `+amount` |
| Release | `+amount` | `−amount` |
| Capture | — | `−amount` |
| Transfer | `−amount` (from) / `+amount` (to) | — |

### Transaction type → ledger direction

| Type | Ledger direction |
|---|---|
| `CREDIT`, `RELEASE`, `REFUND` | `CREDIT` |
| `DEBIT`, `HOLD`, `CAPTURE`, `TOPUP` | `DEBIT` |
| `TRANSFER` | one `DEBIT` + one `CREDIT` |

### State machine

```
INITIATED ──► PENDING ──► SUCCESS ──► REVERSED
     │           │           │
     └──► FAILED └──► FAILED └──► PARTIALLY_REFUNDED ──► REFUNDED
                                  └──► REFUNDED
```

Allowed transitions (`src/core/state-machine.js`):

| From | To |
|---|---|
| `INITIATED` | `PENDING`, `FAILED` |
| `PENDING` | `SUCCESS`, `FAILED` |
| `SUCCESS` | `REVERSED`, `PARTIALLY_REFUNDED`, `REFUNDED` |
| `PARTIALLY_REFUNDED` | `REFUNDED` |
| `REVERSED`, `FAILED`, `REFUNDED` | — (terminal) |

Wallet-level operations create transactions directly in `SUCCESS`; only `TOPUP` starts in `PENDING`.

---

## 13. Error reference

### HTTP status codes actually returned

| Status | When | Typical message |
|---|---|---|
| 400 | Joi validation failure, invalid signature, bad refund request | `Validation failed: …`, `Invalid signature`, `Refund amount exceeds payment amount` |
| 401 | Missing/invalid/expired JWT | `Unauthorized` |
| 403 | Authenticated but not `ADMIN` | `Forbidden` |
| 404 | Wallet, transaction, payment order or target wallet not found | `Wallet not found`, `Transaction not found`, `Payment order not found`, `Target wallet not found` |
| 429 | Rate limit exceeded | `Too many requests from this IP, please try again later` |
| 500 | Domain errors (insufficient funds, inactive wallet, duplicate idempotency key, DB errors) | Original error message, or `Internal Server Error` for unexpected errors |

> **Domain errors are not mapped to 4xx yet.** For example, insufficient funds returns HTTP `500` with `"Insufficient funds or wallet not active"`. Clients should inspect `error.message`, not just the status. See [Known limitations](#20-known-limitations).

### Common messages

| Message | Cause |
|---|---|
| `Insufficient funds or wallet not active` | Debit/hold with `balance < amount`, or wallet not `ACTIVE` |
| `Insufficient held balance or wallet not active` | Release/capture larger than `heldBalance`, or wallet not `ACTIVE` |
| `Hold transaction not found` | Capture with unknown/non-SUCCESS HOLD id |
| `Self-transfer not allowed` | `fromWalletId === toWalletId` |
| `One or both wallets not found or not active` | Transfer with a missing/inactive wallet |
| `Cannot operate on closed wallet` | Admin status change on a `CLOSED` wallet |
| `Cannot reverse in current state` | Reversal of a non-`SUCCESS` transaction |
| `Transfer reversal requires special handling` | Reversal of a `TRANSFER` |
| `Payment amount mismatch` | Razorpay payment amount ≠ order amount |
| `E11000 duplicate key error …` | Reused `idempotencyKey` |
| `Transaction numbers are only allowed on a replica set member or mongos` | MongoDB not running as a replica set |

---

## 14. Rate limits

Applied in order (both count against the same request):

| Scope | Limit | Window | Key |
|---|---|---|---|
| `/api/*` (global) | 1000 requests | 15 minutes | client IP (IPv6 grouped by `/64`) |
| `/api/v1/wallet/*` | 100 requests | 1 minute | `req.user.id` if present, otherwise IP |

Because the wallet limiter runs before authentication, the key is effectively the client IP. Responses include `RateLimit-*` headers and return:

```json
{ "success": false, "error": { "code": 429, "message": "Too many requests from this IP, please try again later" } }
```

`app.set('trust proxy', 1)` is enabled, so behind nginx/PM2 `req.ip` is the client IP from `X-Forwarded-For`.

---

## 15. Background jobs

Started by `startAllJobs()` in `src/server.js` (and cron jobs from `src/Controller/Cronjob/cronJobs.js` in the main app).

| Job | Schedule | Purpose |
|---|---|---|
| Outbox processor | every 30 s (+ 1 s after boot) | Deliver pending email/WhatsApp notifications |
| Hold expiry | every 5 min | Release `HOLD` transactions older than 48 h |
| Compensation | every 10 min | Retry failed refunds / stuck transactions |
| Reconciliation | daily 02:00 | Compare every active wallet against its ledger |

Outbox retry delays: 1 s → 5 s → 30 s → 1 min → 5 min, then `FAILED` after 5 attempts.

> In `NODE_ENV=test`, cron registration is skipped so Jest exits cleanly.

---

## 16. Notifications & outbox

Every wallet mutation writes an outbox entry **inside the same DB transaction**, so notifications are never lost when the money movement succeeds.

| Transaction type | Event |
|---|---|
| `TOPUP` | `TOPUP_SUCCESS` |
| `DEBIT` | `DEBIT` |
| `CREDIT` | `CREDIT` |
| `TRANSFER` | `TRANSFER_SENT` / `TRANSFER_RECEIVED` |
| `REFUND` | `REFUND` |
| `REVERSAL` | `REVERSAL` |
| `HOLD` / `RELEASE` / `CAPTURE` | `HOLD` / `RELEASE` / `CAPTURE` |

Channels: `EMAIL` always; `WHATSAPP` when the user has `whatsappOptIn: true`.

Email uses SMTP (`EMAIL_*` env). WhatsApp uses the WhatsApp Cloud API (`WHATSAPP_*` env, Graph API v18.0, template messages in `en`).

---

## 17. End-to-end flows

### 17.1 Wallet top-up

```mermaid
sequenceDiagram
    participant C as Client
    participant A as API
    participant R as Razorpay
    participant DB as MongoDB

    C->>A: POST /payment/orders {amount}
    A->>R: orders.create
    R-->>A: order_id
    A->>DB: PaymentOrder(CREATED) + Transaction(TOPUP, PENDING)
    A-->>C: {order, paymentOrder, txn}

    C->>R: Checkout (client-side)
    R-->>C: payment_id + signature

    C->>A: POST /payment/verify {order_id, payment_id, signature}
    A->>R: payments.fetch(payment_id)
    R-->>A: payment
    A->>DB: PaymentOrder(PAID) + credit wallet + ledger + outbox
    A-->>C: {wallet, txn}

    R->>A: POST /payment/webhooks/razorpay (payment.captured)
    A->>DB: dedupe by event_id, idempotent settle
```

### 17.2 Hold → capture (booking-style)

```mermaid
sequenceDiagram
    participant C as Client
    participant A as API
    C->>A: POST /wallet/hold {amount, idempotencyKey}
    A-->>C: {wallet, txn: HOLD, ledgerEntry}
    Note over C: service delivered
    C->>A: POST /wallet/hold/:id/capture {holdTxnId, amount, idempotencyKey}
    A-->>C: {wallet, captureTxn, ledgerEntry}
```

If the service is not delivered, call `/wallet/hold/:id/release` instead, or let the hold-expiry job release it after 48 h.

### 17.3 Refund

```mermaid
sequenceDiagram
    participant C as Client
    participant A as API
    participant R as Razorpay
    C->>A: POST /payment/refund {paymentOrderId, amount}
    A->>R: payments.refund
    R-->>A: refund_id
    A-->>C: {refundId, razorpayRefundId, status: PROCESSING}
    R->>A: webhook refund.processed
    A->>A: credit wallet (idempotencyKey = refund:<refund_id>)
```

### 17.4 Quick start (curl)

```bash
BASE=http://localhost:3000/api/v1
TOKEN=<jwt>

# 1. Inspect the wallet
curl -s $BASE/wallet -H "Authorization: Bearer $TOKEN"

# 2. Credit ₹500
curl -s -X POST $BASE/wallet/credit \
  -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
  -d '{"amount":50000,"idempotencyKey":"demo-credit-1"}'

# 3. Debit ₹100
curl -s -X POST $BASE/wallet/debit \
  -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
  -d '{"amount":10000,"idempotencyKey":"demo-debit-1"}'

# 4. History
curl -s "$BASE/wallet/transactions?limit=20" -H "Authorization: Bearer $TOKEN"
```

---

## 18. Configuration

Read by `src/Config/index.js` (`.env` in the process working directory).

| Variable | Default | Purpose |
|---|---|---|
| `PORT` | `3000` | HTTP port |
| `NODE_ENV` | `development` | `production` enables JSON logs and `combined` access logs |
| `MONGO_URI` | `mongodb://localhost:27017/salon_master` | MongoDB connection (must be a replica set) |
| `MONGODB_URI_TEST` | — | Fallback Mongo URI |
| `JWT_SECRET` | `fallback_secret` | Token verification key — **set this in production** |
| `JWT_EXPIRES_IN` | `7d` | Issued-token lifetime (main app) |
| `RAZORPAY_KEY_ID` | — | Razorpay key id. If unset, a mock client is used |
| `RAZORPAY_KEY_SECRET` | — | Razorpay key secret (signature HMAC) |
| `RAZORPAY_WEBHOOK_SECRET` | — | Reserved; webhook signatures are not verified yet |
| `EMAIL_HOST` | — | SMTP host |
| `EMAIL_PORT` | `587` | SMTP port (465 → TLS) |
| `EMAIL_USER` | — | SMTP user |
| `EMAIL_PASS` | — | SMTP password |
| `WHATSAPP_TOKEN` | — | WhatsApp Cloud API token |
| `WHATSAPP_PHONE_ID` | — | WhatsApp phone number id |
| `WHATSAPP_GROUP_ID` | — | WhatsApp group id |
| `LOG_LEVEL` | `info` | Pino level (`debug`, `info`, `warn`, `error`, `fatal`) |

Notes:

- `EMAIL_FROM` is **not** read; the sender is hard-coded to `no-reply@salonmaster.com`.
- Without Razorpay keys the app runs against a mock client: orders are fake, `verify` accepts any signature except `invalid_signature`, and `payments.fetch` returns a fixed amount. Useful for local development only.
- `JWT_SECRET` must match the value used by the main application that issues tokens.

Example `.env`:

```env
NODE_ENV=development
PORT=3000
MONGO_URI=mongodb://127.0.0.1:27017/salon_master?replicaSet=rs0
JWT_SECRET=change-me
JWT_EXPIRES_IN=7d

RAZORPAY_KEY_ID=rzp_test_xxxxxxxx
RAZORPAY_KEY_SECRET=xxxxxxxx
RAZORPAY_WEBHOOK_SECRET=xxxxxxxx

EMAIL_HOST=smtp.gmail.com
EMAIL_PORT=587
EMAIL_USER=you@example.com
EMAIL_PASS=app-password

WHATSAPP_TOKEN=EAAG...
WHATSAPP_PHONE_ID=1234567890
WHATSAPP_GROUP_ID=1203630...

LOG_LEVEL=info
```

---

## 19. Running & testing

```bash
# Install
npm install

# Development (nodemon)
npm run dev

# Production
npm start

# Tests (Jest + mongodb-memory-server replica set)
npm test

# Lint
npm run lint

# Docker
docker compose up -d
```

### Local URLs

| URL | Description |
|---|---|
| `http://localhost:3000/` | Root banner |
| `http://localhost:3000/healthz` | Liveness |
| `http://localhost:3000/api/monitoring/ready` | Readiness |
| `http://localhost:3000/api/monitoring/metrics` | Prometheus |
| `http://localhost:3000/api/docs` | Swagger UI (empty until `@openapi` annotations are added) |

### Verifying the replica set

```bash
mongosh --eval 'rs.status().ok'
```

`1` means transactions are available.

---

## 20. Known limitations

These are current behaviours to be aware of when integrating. They are listed so the documentation matches the code exactly.

1. **Domain errors return HTTP 500.** Insufficient funds, inactive wallets, duplicate idempotency keys and missing HOLD transactions all surface as `500` with the original message. Recommended mapping: `400`/`409` for business rule violations.
2. **Idempotency does not replay responses.** A repeated `idempotencyKey` raises a duplicate-key error (`500`); the stored response is not returned.
3. **Razorpay webhook requires JWT.** `POST /payment/webhooks/razorpay` is registered with `authenticate`, so a direct Razorpay call is rejected with `401`. It expects an internal relay payload (`payload` as a JSON string). Webhook signature (`X-Razorpay-Signature`) is not verified; `RAZORPAY_WEBHOOK_SECRET` is unused.
4. **Wallet limits are informational.** `limits.dailyMax`, `limits.perTxnMax` and `limits.maxBalance` are stored but not enforced; only the Joi `max(100000000)` cap applies.
5. **Transfers cannot be reversed** through `/transactions/:id/reverse`.
6. **Reversal has no balance guard.** Reversing a `TOPUP`/`CREDIT` debits the wallet without checking that the funds are still available, which can produce a negative balance.
7. **Identifier inconsistency.** `/wallet/transactions/:id` uses the Mongo `_id`; `/transactions/:id` uses `txnId`. HOLD release/capture body ids are Mongo `_id`s.
8. **`:id` path segments on hold actions are ignored.** The body's `holdTxnId` is authoritative.
9. **Mutating endpoints require an existing wallet.** They fail with `500` if the user has no wallet; `GET /wallet` returns `404` instead.
10. **Swagger UI is empty.** No `@openapi` annotations exist in `src/modules/**`; this Markdown file is the reference.
11. **In-memory webhook dedupe.** A `Map` is used in addition to `WebhookEvent`; it is per-process, so multiple instances rely on the database check only.
12. **Wallet users are a separate collection** (`wallet_users`) from application users (`users`). Ensure wallet `userId` values correspond to users that exist in `wallet_users` for notifications to be delivered.
13. **Admin transaction listing does not validate `limit`.** A non-numeric `limit` is passed straight to Mongoose.
14. **`GET /wallet/transactions/:id` with a malformed ObjectId** returns `500` (Mongoose `CastError`) rather than `400`.
