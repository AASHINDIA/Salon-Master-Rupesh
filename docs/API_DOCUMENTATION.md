# Salon Master Wallet API Documentation

## Overview

Production-grade wallet system with **double-entry ledger**, **Razorpay integration**, **idempotency guarantees**, and **background job processing** — all without Redis.

- **Base URL**: `http://localhost:3000/api/v1`
- **Authentication**: JWT Bearer Token
- **Currency**: INR (stored as integer paise)
- **Content-Type**: `application/json`

---

## Authentication

All endpoints (except `/healthz`, `/api/docs`, `/api/monitoring`) require a valid JWT token.

```http
Authorization: Bearer <jwt_token>
```

**Token Payload:**
```json
{
  "id": "user_object_id",
  "role": "USER" | "ADMIN",
  "iat": 1234567890,
  "exp": 1234567890
}
```

**Public Paths (no auth):**
- `GET /healthz`
- `GET /api/docs`
- `GET /api/docs/*`
- `GET /api/monitoring/health`
- `GET /api/monitoring/ready`
- `GET /api/monitoring/metrics`

---

## Common Response Format

### Success Response
```json
{
  "success": true,
  "data": { ... }
}
```

### Error Response
```json
{
  "success": false,
  "error": {
    "code": 400,
    "message": "Validation failed: amount is required"
  }
}
```

### Paginated Response
```json
{
  "success": true,
  "data": [...],
  "hasMore": true,
  "nextCursor": "transaction_object_id"
}
```

---

## Wallet Endpoints

### GET `/wallet`
Get current user's wallet balance.

**Response:**
```json
{
  "success": true,
  "data": {
    "_id": "wallet_id",
    "userId": "user_id",
    "balance": 100000,
    "heldBalance": 20000,
    "currency": "INR",
    "status": "ACTIVE",
    "limits": {
      "dailyMax": 10000000,
      "perTxnMax": 1000000,
      "maxBalance": 100000000
    }
  }
}
```

### POST `/wallet/debit`
Debit amount from wallet.

**Request:**
```json
{
  "amount": 50000,
  "idempotencyKey": "unique_key_per_request"
}
```

**Response:**
```json
{
  "success": true,
  "data": {
    "wallet": { ... },
    "txn": {
      "_id": "txn_id",
      "txnId": "uuid",
      "type": "DEBIT",
      "amount": 50000,
      "status": "SUCCESS",
      "idempotencyKey": "unique_key_per_request"
    },
    "ledgerEntry": { ... }
  }
}
```

### POST `/wallet/credit`
Credit amount to wallet.

**Request:**
```json
{
  "amount": 50000,
  "idempotencyKey": "unique_key_per_request"
}
```

### POST `/wallet/transfer`
Transfer between wallets.

**Request:**
```json
{
  "amount": 50000,
  "toWalletId": "target_wallet_id",
  "idempotencyKey": "unique_key_per_request"
}
```

### POST `/wallet/hold`
Hold amount (moves balance to heldBalance).

**Request:**
```json
{
  "amount": 50000,
  "idempotencyKey": "unique_key_per_request"
}
```

### POST `/wallet/hold/:id/release`
Release a hold.

**Request:**
```json
{
  "amount": 50000,
  "idempotencyKey": "unique_key_per_request"
}
```

### POST `/wallet/hold/:id/capture`
Capture a hold (finalizes as debit).

**Request:**
```json
{
  "amount": 50000,
  "idempotencyKey": "unique_key_per_request"
}
```

### GET `/wallet/transactions`
Get transaction history (cursor-based pagination).

**Query Parameters:**
- `cursor` (optional): ObjectId for pagination
- `limit` (optional, default 20, max 100)

**Response:**
```json
{
  "success": true,
  "data": [
    {
      "_id": "txn_id",
      "txnId": "uuid",
      "type": "CREDIT",
      "amount": 50000,
      "status": "SUCCESS",
      "referenceType": "PAYMENT_ORDER",
      "referenceId": "order_id",
      "createdAt": "2024-01-15T10:30:00Z"
    }
  ],
  "hasMore": true,
  "nextCursor": "next_txn_id"
}
```

### GET `/wallet/transactions/:id`
Get single transaction by ID.

---

## Payment Endpoints (Razorpay Integration)

### POST `/payment/orders`
Create Razorpay payment order for wallet top-up.

**Request:**
```json
{
  "amount": 100000,
  "referenceType": "PAYMENT_ORDER",
  "referenceId": "user_reference_id"
}
```

**Response:**
```json
{
  "success": true,
  "data": {
    "order": {
      "id": "order_razorpay_id",
      "amount": 100000,
      "currency": "INR",
      "receipt": "ORDER_uuid"
    },
    "txn": {
      "_id": "txn_id",
      "type": "TOPUP",
      "amount": 100000,
      "status": "INITIATED"
    }
  }
}
```

### POST `/payment/verify`
Verify payment signature and settle payment.

**Request:**
```json
{
  "order_id": "order_razorpay_id",
  "payment_id": "pay_razorpay_id",
  "signature": "razorpay_signature"
}
```

**Response:**
```json
{
  "success": true,
  "data": {
    "wallet": { ... },
    "txn": { ... },
    "paymentOrder": { ... }
  }
}
```

### POST `/payment/webhook`
Razorpay webhook endpoint (no auth required).

**Headers:**
- `X-Razorpay-Signature`: Webhook signature for verification

### POST `/payment/refund`
Initiate refund for a payment.

**Request:**
```json
{
  "paymentOrderId": "payment_order_db_id",
  "amount": 50000,
  "reason": "Customer request"
}
```

---

## Transaction Endpoints

### POST `/transactions`
Create any transaction type (unified endpoint).

**Request:**
```json
{
  "type": "DEBIT",
  "amount": 50000,
  "idempotencyKey": "unique_key",
  "referenceType": "MANUAL",
  "referenceId": "optional_reference"
}
```

**Types:** `DEBIT`, `CREDIT`, `TRANSFER`, `HOLD`, `RELEASE`, `CAPTURE`

**For TRANSFER:**
```json
{
  "type": "TRANSFER",
  "amount": 50000,
  "idempotencyKey": "unique_key",
  "toWalletId": "target_wallet_id"
}
```

### GET `/transactions`
Get transaction history (same as `/wallet/transactions`).

### GET `/transactions/:id`
Get single transaction.

### POST `/transactions/:id/reverse` (Admin only)
Reverse a successful transaction.

---

## Notification Endpoints

### GET `/notifications`
Get user's notifications.

### GET `/notifications/:id`
Get single notification.

### POST `/notifications/:id/read`
Mark notification as read.

---

## Admin Endpoints (Require ADMIN role)

### GET `/admin/transactions`
Get all transactions across all wallets (paginated).

### POST `/admin/wallets/:walletId/freeze-unfreeze`
Freeze, unfreeze, or close a wallet.

**Request:**
```json
{
  "status": "FROZEN"
}
```

**Status values:** `ACTIVE`, `FROZEN`, `CLOSED`

### POST `/admin/wallets/:walletId/reconcile`
Reconcile wallet balance against ledger.

**Response:**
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

---

## Monitoring Endpoints (Public)

### GET `/api/monitoring/health`
Health check.

### GET `/api/monitoring/ready`
Readiness check (DB connection).

### GET `/api/monitoring/metrics`
Prometheus metrics endpoint.

---

## Idempotency

All mutating endpoints require `idempotencyKey` in request body.

- **Key format**: Client-generated UUID v4 (recommended)
- **Uniqueness**: Per-user (unique index on `userId + idempotencyKey`)
- **Behavior**: Duplicate key returns original response
- **TTL**: 24 hours (auto-cleanup)

```json
{
  "idempotencyKey": "550e8400-e29b-41d4-a716-446655440000"
}
```

---

## Transaction State Machine

```
INITIATED → PENDING → SUCCESS
                ↓
              FAILED

SUCCESS → REVERSED (full)
SUCCESS → PARTIALLY_REFUNDED
SUCCESS → REFUNDED (full)
```

---

## Error Codes

| Code | Message | Description |
|------|---------|-------------|
| 400 | Validation failed | Invalid request body |
| 400 | Insufficient funds | Balance < amount |
| 400 | Invalid signature | Razorpay signature mismatch |
| 401 | Unauthorized | Missing/invalid JWT |
| 403 | Forbidden | Insufficient role |
| 404 | Wallet not found | User has no wallet |
| 404 | Transaction not found | ID doesn't exist |
| 409 | Idempotency key exists | Duplicate key |
| 429 | Too many requests | Rate limited |
| 500 | Internal Server Error | Unexpected error |

---

## Rate Limits

| Endpoint | Limit | Window |
|----------|-------|--------|
| General API | 100 req | 15 min |
| Wallet ops | 100 req | 1 min |

---

## Webhook Events

Razorpay webhook events handled:
- `payment.captured` → Settle payment, credit wallet
- `payment.failed` → Mark order failed
- `refund.processed` → Update refund status

---

## Example: Complete Top-up Flow

```mermaid
sequenceDiagram
    participant Client
    participant API
    participant Razorpay
    participant DB

    Client->>API: POST /payment/orders {amount: 100000}
    API->>Razorpay: Create order
    Razorpay-->>API: order_id
    API-->>Client: {order, txn: INITIATED}

    Client->>Razorpay: Checkout (client-side)
    Razorpay-->>Client: payment_id, signature

    Client->>API: POST /payment/verify {order_id, payment_id, signature}
    API->>Razorpay: Verify signature
    Razorpay-->>API: Valid
    API->>DB: Credit wallet + ledger + outbox
    API-->>Client: {wallet, txn: SUCCESS}

    Razorpay->>API: POST /payment/webhook (payment.captured)
    API->>DB: Idempotent update
```

---

## Data Models

### Wallet
```javascript
{
  _id: ObjectId,
  userId: ObjectId,
  balance: Number,      // paise (integer)
  heldBalance: Number,  // paise (integer)
  currency: "INR",
  status: "ACTIVE" | "FROZEN" | "CLOSED",
  limits: {
    dailyMax: 10000000,    // 1L INR
    perTxnMax: 1000000,    // 10K INR
    maxBalance: 100000000  // 10L INR
  },
  version: Number,        // Optimistic locking
  createdAt: Date,
  updatedAt: Date
}
```

### Transaction
```javascript
{
  _id: ObjectId,
  txnId: "uuid",
  walletId: ObjectId,
  type: "TOPUP" | "DEBIT" | "CREDIT" | "TRANSFER" | "REFUND" | "REVERSAL" | "HOLD" | "RELEASE" | "CAPTURE",
  amount: Number,  // paise
  status: "INITIATED" | "PENDING" | "SUCCESS" | "FAILED" | "REVERSED" | "PARTIALLY_REFUNDED" | "REFUNDED",
  idempotencyKey: String,
  referenceType: "PAYMENT_ORDER" | "TRANSFER" | "REFUND" | "HOLD" | "MANUAL",
  referenceId: String,
  reversalOf: ObjectId,
  failureReason: String,
  createdAt: Date,
  updatedAt: Date
}
```

### LedgerEntry (Double-Entry)
```javascript
{
  _id: ObjectId,
  txnId: "uuid",
  walletId: ObjectId,
  direction: "DEBIT" | "CREDIT",
  amount: Number,      // paise
  balanceAfter: Number, // paise
  createdAt: Date
}
```

---

## Environment Variables

```env
# App
NODE_ENV=production
PORT=3000
MONGODB_URI=mongodb://localhost:27017/salon_master
JWT_SECRET=your_jwt_secret
JWT_EXPIRES_IN=1h

# Razorpay
RAZORPAY_KEY_ID=rzp_test_xxx
RAZORPAY_KEY_SECRET=xxx
RAZORPAY_WEBHOOK_SECRET=xxx

# Email (Nodemailer)
EMAIL_HOST=smtp.gmail.com
EMAIL_PORT=587
EMAIL_USER=your_email
EMAIL_PASS=your_app_password
EMAIL_FROM="Salon Master <noreply@salonmaster.com>"

# WhatsApp Cloud API
WHATSAPP_TOKEN=your_token
WHATSAPP_PHONE_ID=your_phone_id
WHATSAPP_GROUP_ID=your_group_id

# Logging
LOG_LEVEL=info
```

---

## Running the Service

```bash
# Development
npm run dev

# Production
npm start

# Tests
npm test

# Docker
docker-compose up -d
```

---

## API Documentation UI

Swagger UI available at: `http://localhost:3000/api/docs`