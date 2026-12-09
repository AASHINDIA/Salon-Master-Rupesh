# Wallet Module — API & Integration Guide

> Audience: frontend developers + management.
> Status: reflects the current implementation in `src/modules/wallet`, `src/modules/payment`, `src/modules/admin`, `src/services/walletDebit.js`, `src/services/paywallService.js`, and the registration hook in `src/Controller/AuthController/authController.js`.

---

## 1. Executive Summary (for management)

- A wallet is created **automatically when a user registers** (phone/OTP registration, Google signup, admin-created user, or a salon claim that activates a new account).
- New wallets start with a **configurable signup bonus**. Default is **₹50 (5,000 paise)**. The allowed range is **₹0–₹500** per signup.
- The bonus is **not hard-coded**: set `SIGNUP_WALLET_BONUS_RUPEES` (default `50`). Values are clamped to `0–500`, so a bad config cannot create an uncontrolled payout.
- Wallet creation and the bonus credit happen in **one multi-document ACID transaction** (on a replica-set deployment; see §5). Either both succeed or neither happens — there is no “wallet created but bonus missing” state.
- Every money movement is **idempotent** and written to an **immutable ledger** (`LedgerEntry`), so retries, duplicate clicks, and webhook redeliveries cannot debit/credit twice and every balance change is auditable.
- All financial writes use MongoDB’s **callback transaction API (`session.withTransaction`)**, which automatically retries transient transaction failures and unknown commit results.
- Currency is always **INR**, amounts are always **integers in paise** (₹1 = 100 paise).
- **NEW: Paywall / paid-unlock layer** — a generic `unlock()` service debits a wallet and creates an `Entitlement` record atomically. Used by job-application contacts, training videos, salon leads, and future paid features.

---

## 2. Money, Enums & Core Rules

| Item | Value |
|------|-------|
| Currency | `INR` |
| Unit | **paise** (integer). ₹50 = `5000` |
| Wallet status | `ACTIVE`, `FROZEN`, `CLOSED` |
| Transaction type | `TOPUP`, `DEBIT`, `CREDIT`, `TRANSFER`, `REFUND`, `REVERSAL`, `HOLD`, `RELEASE`, `CAPTURE` |
| Transaction status | `INITIATED`, `PENDING`, `SUCCESS`, `FAILED`, `REVERSED`, `PARTIALLY_REFUNDED`, `REFUNDED` |
| Reference type | `PAYMENT_ORDER`, `TRANSFER`, `REFUND`, `HOLD`, `MANUAL` |
| Entitlement status | `ACTIVE`, `REFUNDED`, `REVOKED`, `EXPIRED` |
| Entitlement granted_via | `WALLET`, `HIRED`, `FREE`, `ADMIN`, `PREMIUM` |

**Rules**
- Only `ACTIVE` wallets can be debited/credited/held.
- Debit/hold/capture/transfer require sufficient available balance (`balance` for debit/hold, `heldBalance` for release/capture).
- `balance` = spendable money. `heldBalance` = reserved money. Total customer funds = `balance + heldBalance`.
- A hold can be released or captured only up to its **remaining** amount; already released/captured portions are excluded.
- Self-transfers are rejected.
- Entitlement unique index `(owner_id, resource_type, resource_id)` prevents double charging for the same resource.

---

## 3. Authentication & Roles

- **Header**: `Authorization: Bearer <JWT>`
- JWT payload: `{ id, email, role }` where `role` is the user’s `domain_type` (e.g. `salon`, `admin`, `superadmin`).
- Wallet admin endpoints require `ADMIN`. `superadmin` is treated as `admin`.
- Wallet endpoints are rate-limited to **100 requests/minute per bearer token** (falls back to IP when unauthenticated).
- Paywall endpoints are rate-limited to **50 requests/minute per bearer token**.

> The user id used by the wallet is the **main application user `_id`** (the JWT `id`), not a separate wallet-user record.

---

## 4. Registration & Signup Bonus

### What happens on registration

1. The user account is created (`User`).
2. `provisionUserWallet()` runs:
   - Creates `wallet_accounts` row with `{ userId, balance: 0, heldBalance: 0, status: 'ACTIVE' }`.
   - Credits the signup bonus (if > 0) through the normal credit service, which also writes a `Transaction` and a `LedgerEntry`.
3. Both writes are committed in the same transaction.
4. The registration response includes a `wallet` summary.

### Bonus configuration

| Setting | Default | Allowed | Notes |
|---------|---------|---------|-------|
| `SIGNUP_WALLET_BONUS_RUPEES` | `50` | `0`–`500` | Read at runtime; clamped. |
| Per-call override | — | `0`–`500` | `provisionUserWallet({ bonusRupees })` for campaigns/referrals. |

Ledger idempotency key: `signup-bonus:<userId>` — a user can never receive the bonus twice, even under concurrent requests.

### Registration response (excerpt)

```json
{
  "success": true,
  "message": "User registered successfully. OTP sent via WhatsApp.",
  "data": {
    "userId": "665f...",
    "whatsapp_number": "+919876543210",
    "otpSent": true,
    "requiresClaim": false,
    "wallet": {
      "walletId": "6660...",
      "balance": 5000,
      "heldBalance": 0,
      "currency": "INR",
      "signupBonusPaise": 5000
    }
  }
}
```

`wallet` is `null` only if provisioning failed; registration still succeeds and the wallet is lazily created with a zero balance on the first wallet read. Failures are logged for ops follow-up.

Google signup (`POST /api/v1/auth/google-auth`) and admin user creation (`POST /api/v1/auth/addUser`) return the same `wallet` summary. Salon-claim activation (`claimService`) also provisions a wallet in the same non-blocking way.

---

## 5. Transaction Strategy (ACID)

All wallet/payment writes use the **callback API** via the shared helper in `src/core/transaction.js`:

```js
import { withTransaction } from '../../core/transaction.js';

const result = await withTransaction(async (session) => {
  // debit wallet, insert transaction, insert ledger entry, insert outbox row
  return { wallet, txn };
});
// respond AFTER the transaction commits, using `result`
```

The helper wraps `session.withTransaction(callback, options)` and always calls `session.endSession()` in a `finally` block.

| Aspect | Callback API — `session.withTransaction()` ✅ used | Core API — `startTransaction()` / `commitTransaction()` |
|--------|--------------------------------------------------|----------------------------------------------------------|
| Control | Automated wrapper around a callback | Manual lifecycle |
| Retry | Automatically retries `TransientTransactionError` and `UnknownTransactionCommitResult` | You must write try/catch + retry loops |
| Cleanup | `endSession()` guaranteed | Easy to leak sessions on error paths |
| Recommendation | **Used for every wallet/payment write** | Not used for wallet flows |

Defaults applied by `src/core/transaction.js`:

- `readConcern: snapshot` — consistent view across all documents.
- `writeConcern: majority` — durable committed writes.
- `readPreference: primary` — required for transactions.
- `maxCommitTimeMS: 10000` — no hung commits.

**Important:** callbacks never write to the HTTP response. The result is returned, then the response is sent. External Razorpay calls (create order, refund) happen **outside** the transaction so a retry cannot create duplicate external records.

> **Deployment requirement:** transactions require MongoDB to run as a **replica set** (MongoDB Atlas, or `mongod --replSet`). The bundled `docker-compose.yml` Mongo is standalone; the code logs a warning and falls back to best-effort execution there so local development still works, but **production must use a replica set** to keep the ACID guarantees described in this document.

---

## 6. Idempotency & Duplicate Handling

Every mutating wallet endpoint (`debit`, `credit`, `transfer`, `hold`, `release`, `capture`) **requires** `idempotencyKey` (string, client-generated UUID is ideal).

- Unique DB index: `(walletId, idempotencyKey)`.
- Pre-check: if a `SUCCESS` transaction already exists for the key, the API returns **200** with the original transaction and `idempotentReplay: true`.
- In-flight duplicate: returns **409** (`Transaction is already pending`).
- Concurrent identical requests: the unique index makes one win; the loser catches the duplicate-key error, briefly polls for the winner’s committed transaction, and returns the same replay response.
- Transfer: the key is attached to the debit side; replays return the original debit transaction.

**Frontend rule:** reuse the *same* `idempotencyKey` when retrying a network request. Generate a *new* key only for a genuinely new user action.

---

## 7. Endpoints — Wallet

Base path: `/api/v1/wallet`

| Method | Path | Description | Body / Query |
|--------|------|-------------|--------------|
| GET | `/` | Get wallet balance/status | — |
| POST | `/debit` | Debit available balance | `{ amount, idempotencyKey }` |
| POST | `/credit` | Credit balance | `{ amount, idempotencyKey }` |
| POST | `/transfer` | Transfer to another wallet | `{ amount, toWalletId, idempotencyKey }` |
| POST | `/hold` | Reserve funds (`balance → heldBalance`) | `{ amount, idempotencyKey }` |
| POST | `/hold/:id/release` | Release a hold back to balance | `{ amount, idempotencyKey }` |
| POST | `/hold/:id/capture` | Finalize a hold as a debit | `{ amount, idempotencyKey }` |
| GET | `/transactions` | Paginated history | `?cursor=<txn _id>&limit=1..100` |
| GET | `/transactions/:id` | Single transaction | — |

`amount` is a **positive integer in paise**. `:id` for release/capture accepts the hold transaction `_id` or `txnId`; `holdTxnId` in the body is also accepted for backward compatibility.

> **Frontend guidance:** use `/api/v1/wallet/*` for all customer wallet operations. The separate `/api/v1/transactions` module is a legacy/generic surface and should not be used for new screens.

### Response shapes

**Debit / Credit / Hold / Release**

```json
{
  "success": true,
  "data": {
    "wallet": { "_id": "...", "balance": 45000, "heldBalance": 0, "status": "ACTIVE" },
    "txn": { "txnId": "...", "type": "DEBIT", "amount": 5000, "status": "SUCCESS" },
    "ledgerEntry": { "direction": "DEBIT", "amount": 5000, "balanceAfter": 45000 }
  }
}
```

**Capture** — same shape (`txn` is the capture transaction).

**Transfer**

```json
{
  "success": true,
  "data": {
    "fromWallet": { "balance": 75000 },
    "toWallet": { "balance": 25000 },
    "debitTxn": { "type": "DEBIT", "amount": 25000 },
    "creditTxn": { "type": "CREDIT", "amount": 25000 }
  }
}
```

**Idempotent replay**

```json
{
  "success": true,
  "data": {
    "transaction": { "txnId": "...", "status": "SUCCESS" },
    "idempotentReplay": true
  }
}
```

**Transaction list**

```json
{
  "success": true,
  "data": [ { "txnId": "...", "type": "CREDIT", "amount": 5000, "status": "SUCCESS" } ],
  "hasMore": false,
  "nextCursor": null
}
```

### Server-side helper — `debit(user, amount)`

For internal modules (bookings, orders, refunds, admin actions) there is a one-call debit facade that works with a **person**, not a wallet id:

```js
import { debit } from '../services/walletDebit.js';

// Simplest form — amount is in paise, exactly like the wallet APIs.
await debit('Rupesh', 2500);

// Dynamic type + safe retry key.
await debit('Rupesh', 2500, { type: 'REFUND', idempotencyKey: 'order-42' });

// Debit one person and credit another in the SAME transaction.
// Both the DEBIT and CREDIT transaction + ledger rows are written.
await debit('Rupesh', 2500, { creditTo: 'Amit' });

// Rupee-friendly call.
await debit('Rupesh', undefined, { rupees: 25, creditTo: 'Amit' });

// Object form is also accepted.
await debit({ user: 'Rupesh', amount: 2500, type: 'DEBIT' });

// NEW: Atomic onDebit hook for side effects (e.g., entitlement creation)
await debit('Rupesh', 2500, {
  type: 'DEBIT',
  idempotencyKey: 'paywall:jobcontact:app-123',
  onDebit: async (session, debitResult) => {
    // This runs INSIDE the wallet transaction
    // Create entitlement, update domain state, etc.
  }
});
```

`user` may be an `_id`, email, phone (`whatsapp_number`), or exact name (case-insensitive). If a name matches more than one account the call fails with `409` and asks for the user id, so money cannot hit the wrong person. Legacy phone/email records are mapped to the main app user automatically.

| Option | Default | Meaning |
|--------|---------|---------|
| `amount` | — | Positive integer **paise** |
| `rupees` | — | Alternative to `amount`; converted to paise |
| `type` | `DEBIT` | Stored transaction type (`TOPUP`, `DEBIT`, `CREDIT`, `TRANSFER`, `REFUND`, `REVERSAL`, …) |
| `creditTo` / `to` | none | User to credit in the same transaction |
| `toWalletId` | none | Credit a wallet directly instead of a user |
| `creditType` | `CREDIT` | Transaction type for the credit leg |
| `idempotencyKey` | auto UUID | Stable key; the same key never debits twice |
| `referenceType` | `TRANSFER` when pairing, else `MANUAL` | Audit reference category |
| `referenceId` | target wallet id when pairing | Order/booking/reference id |
| `meta` | none | Free-form audit metadata |
| `onDebit` | none | **NEW** Async hook `(session, debitResult) => void` executed inside the transaction |

Guarantees:

- The source wallet is **lazily created** (zero balance, no signup bonus) if it does not exist yet, so legacy accounts work.
- Everything runs inside `withTransaction`; if the paired credit fails the debit is rolled back too. No orphaned debit, no partial ledger.
- Every movement writes a `Transaction` **and** a `LedgerEntry`, on both legs.
- Reusing an `idempotencyKey` returns `{ idempotentReplay: true }` with the original transaction and the current wallet balance.
- Insufficient funds / frozen wallet → `422`; unknown user → `404`; ambiguous name or duplicate in-flight transaction → `409`; bad input → `400`.

Response (paired credit):

```json
{
  "amount": 2500,
  "type": "DEBIT",
  "idempotencyKey": "debit:...",
  "idempotentReplay": false,
  "user": { "id": "...", "name": "Rupesh", "email": "...", "phone": "..." },
  "wallet": { "walletId": "...", "balance": 7500, "heldBalance": 0, "currency": "INR", "status": "ACTIVE" },
  "transaction": { "txnId": "...", "type": "DEBIT", "amount": 2500, "status": "SUCCESS" },
  "credit": {
    "user": { "id": "...", "name": "Amit" },
    "wallet": { "walletId": "...", "balance": 2500 },
    "transaction": { "txnId": "...", "type": "CREDIT", "amount": 2500, "status": "SUCCESS" }
  }
}
```

When no `creditTo`/`toWalletId` is supplied, `credit` is `null`.

---

## 8. Endpoints — Payments (Razorpay)

Base path: `/api/v1/payment`

| Method | Path | Auth | Description |
|--------|------|------|-------------|
| POST | `/orders` | JWT | Create a Razorpay order + pending TOPUP transaction |
| POST | `/verify` | JWT | Verify checkout signature and credit the wallet |
| POST | `/webhooks/razorpay` | **None** (HMAC signature) | Razorpay server-to-server events |
| POST | `/refund` | JWT | Initiate a refund |

### `POST /orders`

```json
{ "amount": 100000, "referenceType": "PAYMENT_ORDER", "referenceId": "ORDER-123" }
```

`404` if the caller has no wallet. The Razorpay call happens before the DB transaction; the `PaymentOrder` and pending `TOPUP` transaction are persisted atomically.

### `POST /verify`

```json
{ "order_id": "order_xxx", "payment_id": "pay_xxx", "signature": "hmac" }
```

Verifies `HMAC-SHA256(order_id|payment_id, RAZORPAY_KEY_SECRET)`, then confirms with Razorpay that the payment is `captured` and that the amount matches the local order before crediting the wallet inside a transaction. A duplicate verify returns `{ "alreadySettled": true }`.

### `POST /webhooks/razorpay`

- Native Razorpay payloads and the legacy `{ event_id, type, payload }` shape are both accepted.
- If `x-razorpay-signature` is present, the HMAC is verified against `RAZORPAY_WEBHOOK_SECRET` over the raw body.
- Deduplication is atomic: `WebhookEvent.eventId` is unique. Exactly one delivery processes; concurrent duplicates get `200 { duplicate: true }`.
- Handled events: `payment.captured`, `payment.failed`, `refund.processed`, `refund.failed`.
- Wallet credits use idempotency keys (`topup:<orderId>`, `refund:<refundId>`), so even a redelivery that slips past dedupe cannot double-credit.

### `POST /refund`

```json
{ "paymentOrderId": "...", "amount": 5000, "reason": "customer_request" }
```

Validations: order must be `PAID`, has a `razorpayPaymentId`, and the cumulative refund cannot exceed the original payment. Sequence: persist `PENDING` → call Razorpay → mark `PROCESSING`, or `FAILED` on error.

---

## 9. Endpoints — Admin

Base path: `/api/v1/admin` — requires `ADMIN` (or `superadmin`).

| Method | Path | Description | Body |
|--------|------|-------------|------|
| GET | `/transactions` | All transactions, cursor paginated | `?cursor&limit` |
| POST | `/wallets/:walletId/freeze-unfreeze` | Change wallet status | `{ "status": "ACTIVE" \| "FROZEN" \| "CLOSED" }` |
| POST | `/wallets/:walletId/reconcile` | Recompute ledger balance vs wallet balance | — |

Reconciliation treats `LedgerEntry` as the audit trail: it sums `CREDIT` and `DEBIT` entries (excluding `HOLD`/`RELEASE`, which only move money between `balance` and `heldBalance`) and compares the result with `balance + heldBalance`. The response includes `calculatedTotal`, `expectedTotal`, `difference`, and `balanced`.

---

## 10. Endpoints — Paywall (Paid Unlock)

Base path: `/api/v1/paywall`

| Method | Path | Auth | Description |
|--------|------|------|-------------|
| GET | `/price` | JWT | Get price for a resource |
| POST | `/unlock` | JWT | Unlock a resource (wallet debit + entitlement) |
| GET | `/entitlements` | JWT | List current user's unlocks |

### `GET /price`

```
GET /api/v1/paywall/price?resourceType=JOB_APPLICATION_CONTACT&resourceId=<id>
```

Response:

```json
{
  "success": true,
  "data": {
    "resourceType": "JOB_APPLICATION_CONTACT",
    "resourceId": "665f...",
    "price_paise": 2000
  }
}
```

### `POST /unlock`

```json
{
  "resourceType": "JOB_APPLICATION_CONTACT",
  "resourceId": "665f..."
}
```

Response (success):

```json
{
  "success": true,
  "data": {
    "amount": 2000,
    "type": "DEBIT",
    "idempotencyKey": "debit:...",
    "idempotentReplay": false,
    "user": { "id": "...", "name": "Salon Owner", "email": "...", "phone": "..." },
    "wallet": { "walletId": "...", "balance": 48000, "heldBalance": 0, "currency": "INR", "status": "ACTIVE" },
    "transaction": { "txnId": "...", "type": "DEBIT", "amount": 2000, "status": "SUCCESS" }
  }
}
```

Response (already unlocked): `409 { "success": false, "error": { "code": 409, "message": "Resource already unlocked" } }`

Response (insufficient funds): `422 { "success": false, "error": { "code": 422, "message": "Insufficient funds or wallet not active" } }`

### `GET /entitlements`

```
GET /api/v1/paywall/entitlements?resourceType=JOB_APPLICATION_CONTACT&status=ACTIVE&page=1&limit=20
```

Response:

```json
{
  "success": true,
  "data": {
    "items": [
      {
        "_id": "...",
        "owner_id": "...",
        "resource_type": "JOB_APPLICATION_CONTACT",
        "resource_id": "665f...",
        "price_paise": 2000,
        "wallet_txn_id": "...",
        "granted_via": "WALLET",
        "status": "ACTIVE",
        "expires_at": null,
        "meta": { "resourceType": "JOB_APPLICATION_CONTACT", "resourceId": "665f..." }
      }
    ],
    "pagination": { "page": 1, "limit": 20, "total": 1, "pages": 1 }
  }
}
```

---

## 11. Paywall Admin

Base path: `/api/v1/admin/paywall`

| Method | Path | Description |
|--------|------|-------------|
| GET | `/products` | List all paywall products |
| GET | `/products/:code` | Get single product |
| POST | `/products` | Create product |
| PUT | `/products/:code` | Update product |
| DELETE | `/products/:code` | Delete product |
| GET | `/revenue` | Revenue by owner |

### Product schema

```json
{
  "code": "JOB_APPLICATION_CONTACT",
  "name": "Job Application Contact Unlock",
  "description": "Unlock phone, email, and social links for a job applicant",
  "price_paise": 2000,
  "currency": "INR",
  "is_active": true,
  "meta": {}
}
```

---

## 12. Error Codes

| Code | Meaning | Typical cause |
|------|---------|---------------|
| 400 | Bad request | Invalid id/cursor, self-transfer, missing field, invalid refund amount |
| 401 | Unauthorized | Missing/expired/invalid JWT (webhooks use signature instead) |
| 403 | Forbidden | Non-admin calling admin endpoints, not owning the resource |
| 404 | Not found | Wallet, transaction, hold, payment order, or resource missing |
| 409 | Conflict | Duplicate/in-flight idempotency key, wallet frozen/not active, already unlocked |
| 422 | Unprocessable | Insufficient funds, insufficient held balance, hold amount exceeded |
| 429 | Too many requests | Wallet/paywall rate limit |
| 500 | Server error | Unexpected failure (logged with request id; message hidden) |

All errors:

```json
{ "success": false, "error": { "code": 422, "message": "Insufficient funds or wallet not active" } }
```

---

## 13. Edge Cases — Behaviour Guarantee

| Scenario | Behaviour |
|----------|-----------|
| Wallet missing for a legacy user | `GET /wallet` and all mutation endpoints (`/debit`, `/credit`, `/transfer`, `/hold`, etc.) lazily create a zero-balance wallet (no bonus). |
| Registration bonus config invalid | Clamped to 0–500; default 50. |
| Two concurrent registrations | Unique `userId` index; loser returns the winner’s wallet; bonus credited once. |
| Duplicate debit/credit with same key | Pre-check returns original transaction (`idempotentReplay: true`). |
| Two identical requests race | Unique `(walletId, idempotencyKey)` index; loser polls and returns the winner’s transaction. |
| Insufficient funds | `422`; no transaction/ledger rows committed. |
| Frozen/closed wallet | `409`; no money moves. |
| Self-transfer | `400`; rejected before a transaction starts. |
| Invalid `toWalletId` / transaction id | `400`, not a 500 cast error. |
| Transfer to inactive wallet | Whole transaction aborts; source is not debited. |
| Hold released/captured twice | Remaining hold amount is recomputed; over-use returns `422`. |
| Partial capture then release | Only the un-used remainder can be released. |
| Duplicate webhook | Atomic `WebhookEvent` claim + idempotency key; wallet credited once. |
| Concurrent verify + webhook | Unique credit key; one settles, the other returns/records already settled. |
| Refund above original amount | `400`; nothing persisted. |
| Razorpay refund API fails | Local refund record marked `FAILED`. |
| Payment order without payment id | `razorpayPaymentId` is optional and unique-sparse; multiple pending orders are allowed. |
| Webhook without secret configured | Signature check skipped with a warning (development only). |
| **Already unlocked resource** | `409` with clear message; no debit attempted. |
| **Free unlock (Hired/Free/Premium)** | `unlock()` records entitlement with `granted_via` set and `price_paise: 0`. |

---

## 14. Frontend Integration Notes

1. **Amounts**: always send integers in paise. Convert only for display: `₹ = paise / 100`.
2. **Balance UI**: show both `balance` (spendable) and `heldBalance` (reserved), and total = `balance + heldBalance`.
3. **Idempotency**: generate one UUID per user action. On timeout/retry, resend the **same** key.
   ```js
   const idempotencyKey = crypto.randomUUID();
   ```
4. **Replay handling**: if `data.idempotentReplay === true`, treat it as success and refresh the wallet.
5. **Pagination**: pass `nextCursor` as `cursor` until `hasMore === false`.
6. **Error UX**: map `422` to “insufficient balance”, `409` to “operation already in progress / wallet unavailable”, `429` to “please slow down”.
7. **Razorpay checkout**: create order → open checkout with `order.id` → on success call `/payment/verify` with the three Razorpay fields.
8. **Admin screens**: use `/api/v1/admin/transactions` for the global ledger and freeze/reconcile actions.
9. **Paywall UX**: before showing locked content, call `GET /paywall/price` then `POST /paywall/unlock`. On `409` show “already unlocked”, on `422` show “add funds”.

---

## 15. Data Models (reference)

| Model | Collection | Key fields |
|-------|------------|------------|
| Wallet | `wallet_accounts` | `userId` (unique), `balance`, `heldBalance`, `currency`, `status`, `version`, `limits` |
| Transaction | `transactions` | `txnId` (unique), `walletId`, `type`, `amount`, `status`, `idempotencyKey` (unique per wallet), `referenceType`, `referenceId`, `reversalOf` |
| LedgerEntry | `ledger_entries` | `txnId`, `walletId`, `direction`, `amount`, `balanceAfter` |
| PaymentOrder | `paymentorders` | `userId`, `walletId`, `razorpayOrderId` (unique), `razorpayPaymentId` (unique sparse), `amount`, `status`, `refunds[]` |
| WebhookEvent | `webhookevents` | `eventId` (unique), `type`, `payload`, `status`, `processedAt` |
| PaywallProduct | `paywallproducts` | `code` (unique), `name`, `description`, `price_paise`, `currency`, `is_active`, `meta` |
| Entitlement | `entitlements` | `owner_id`, `resource_type`, `resource_id` (unique combo), `price_paise`, `wallet_txn_id`, `granted_via`, `status`, `expires_at`, `meta` |

Indexes that make the guarantees above work:

- `wallet_accounts.userId` — unique (one wallet per user).
- `transactions (walletId, idempotencyKey)` — unique (no double posting).
- `paymentorders.razorpayOrderId` — unique.
- `paymentorders.razorpayPaymentId` — unique, sparse (pending orders have no payment id).
- `webhookevents.eventId` — unique (atomic webhook dedupe).
- `entitlements (owner_id, resource_type, resource_id)` — unique (no double unlock).
- `paywallproducts.code` — unique (one product per resource type).

### Deployment note (existing databases)

`PaymentOrder.razorpayPaymentId` changed from `required + unique` to optional with a **sparse** unique index. Run once after deploying:

```bash
npm run migrate:wallet-indexes
```

This drops the old non-sparse index and lets multiple pending orders coexist.

---

## 16. Quick cURL Examples

```bash
# Wallet balance
curl -X GET "https://api.example.com/api/v1/wallet" \
  -H "Authorization: Bearer <JWT>"

# Debit ₹50 (5000 paise)
curl -X POST "https://api.example.com/api/v1/wallet/debit" \
  -H "Authorization: Bearer <JWT>" \
  -H "Content-Type: application/json" \
  -d '{"amount":5000,"idempotencyKey":"3f1c9a5e-..."}'

# Transfer ₹20
curl -X POST "https://api.example.com/api/v1/wallet/transfer" \
  -H "Authorization: Bearer <JWT>" \
  -H "Content-Type: application/json" \
  -d '{"amount":2000,"toWalletId":"<walletId>","idempotencyKey":"a1b2c3d4-..."}'

# Create Razorpay order for ₹1,000
curl -X POST "https://api.example.com/api/v1/payment/orders" \
  -H "Authorization: Bearer <JWT>" \
  -H "Content-Type: application/json" \
  -d '{"amount":100000,"referenceType":"PAYMENT_ORDER","referenceId":"ORDER-123"}'

# Check unlock price
curl -X GET "https://api.example.com/api/v1/paywall/price?resourceType=JOB_APPLICATION_CONTACT&resourceId=<id>" \
  -H "Authorization: Bearer <JWT>"

# Unlock job application contact
curl -X POST "https://api.example.com/api/v1/paywall/unlock" \
  -H "Authorization: Bearer <JWT>" \
  -H "Content-Type: application/json" \
  -d '{"resourceType":"JOB_APPLICATION_CONTACT","resourceId":"<applicationId>"}'

# Unlock training video via wallet
curl -X POST "https://api.example.com/api/v1/paymentroute/payments/wallet" \
  -H "Authorization: Bearer <JWT>" \
  -H "Content-Type: application/json" \
  -d '{"trainingId":"<videoId>"}'

# Unlock salon lead
curl -X POST "https://api.example.com/api/v1/leadsdata/salon-leads/<leadId>/unlock" \
  -H "Authorization: Bearer <JWT>"
```

---

## 17. Feature Wiring — Quick Reference

| Feature | Resource Type | Unlock Endpoint | Price Source | Free Bypass |
|---------|--------------|-----------------|--------------|-------------|
| Job applicant contact (legacy) | `JOB_APPLICATION_CONTACT` | `POST /jobapp/applications/:id/unlock` | `PAYWALL_JOB_CONTACT_RUPEES` (default ₹20) | None — legacy entitlements are honoured, but hiring never auto-unlocks |
| Employee profile contact | `EMPLOYEE_PROFILE_CONTACT` | `POST /jobpost/candidates/:candidateId/unlock` | `PAYWALL_EMPLOYEE_LEAD_CONTACT_RUPEES` (default ₹20) | None |
| Salon profile contact | `SALON_PROFILE_CONTACT` | `POST /salon/:salonId/unlock-contact` | `PAYWALL_EMPLOYEE_LEAD_CONTACT_RUPEES` (default ₹20) | Salon owner viewing own profile |
| Training video | `TRAINING_VIDEO` | `POST /paymentroute/payments/wallet` | Video-wise `video.price` → discounted `Plan.price` → catalogue/env fallback | Free video, premium plan, admin |
| Salon lead contact | `LEAD_CONTACT` | `POST /leadsdata/salon-leads/:id/unlock` | `PAYWALL_LEAD_CONTACT_RUPEES` (default ₹20) | None |
| Employee lead contact | `EMPLOYEE_LEAD_CONTACT` | `POST /leadsdata/employee-leads/:id/unlock` | `PAYWALL_EMPLOYEE_LEAD_CONTACT_RUPEES` (default ₹20) | None |
| Featured job | `FEATURED_JOB` | `POST /jobpost/:id/feature` | `PAYWALL_FEATURED_JOB_RUPEES` (default ₹199) or `featured_price_paise` | None |

> Seed prices with `npm run seed:paywall` (idempotent upsert of `PaywallProduct`).

---

*End of Wallet Module — API & Integration Guide*