# Training Hybrid Payment Integration Guide

This guide explains how to integrate the training course/lecture purchase flow with
**wallet + Razorpay hybrid payments**.

It covers:

- how the split and settlement work,
- backend `.env` and Razorpay Dashboard setup,
- all API endpoints and exact request/response shapes,
- frontend checkout integration (web `Razorpay Checkout` + notes for mobile),
- error handling, retries, webhook, refunds and expiry,
- test commands.

Related docs:

- Full cart purchase API reference: [`training-cart-purchase-api.md`](./training-cart-purchase-api.md)
- Training system overview: [`training-system.md`](./training-system.md)

---

## 1. What hybrid payment does

When a logged-in user buys courses/lectures:

```text
walletPaise  = min(cartTotalPaise, wallet.balance)   // heldBalance is NOT spendable
gatewayPaise = cartTotalPaise - walletPaise

mode:
  gatewayPaise === 0  -> WALLET    (existing /purchase/wallet flow)
  walletPaise === 0   -> RAZORPAY  (full amount through Razorpay)
  otherwise           -> HYBRID    (wallet part + Razorpay remainder)
```

Important rules:

1. **The server computes the split.** The client cannot choose how much wallet balance to use.
2. The wallet portion is **reserved with a HOLD** while Razorpay Checkout is open
   (`balance` decreases, `heldBalance` increases).
3. Razorpay receives an order for **only `gatewayPaise`** — never the full cart total when
   the wallet pays part.
4. On successful payment verification/webhook, in one Mongo transaction the server:
   - captures the wallet hold (`CAPTURE`),
   - grants every purchase row with the order's locked prices,
   - writes one ledger row per purchase with the exact wallet/gateway split,
   - marks the order `PAID`.
5. If the cart changes before settlement, or the wallet part is unavailable after a late
   payment, the wallet hold is released and the Razorpay payment is refunded instead of
   granting wrong/duplicate access.
6. Prices are snapshotted on the order; later price changes do not change the amount charged
   for that order.

For a single course/lecture hybrid purchase, create a one-item cart and use the same flow.
Existing single-item wallet endpoints remain unchanged.

---

## 2. Backend configuration

### Required environment variables

Add to the server `.env` (values here are placeholders — never commit real keys):

```env
RAZORPAY_API_KEY=rzp_live_xxxxxxxxxxxxxxxx
RAZORPAY_API_SECRET=xxxxxxxxxxxxxxxxxxxxxxxx
RAZORPAY_WEBHOOK_SECRET=xxxxxxxxxxxxxxxxxxxxxxxx
```

`RAZORPAY_KEY_ID` / `RAZORPAY_KEY_SECRET` are also accepted as aliases by
`src/Config/index.js`.

- Checkout/order/payment/refund calls use `RAZORPAY_API_KEY` + `RAZORPAY_API_SECRET`.
- Webhook signature verification uses `RAZORPAY_WEBHOOK_SECRET`.
- If the keys are missing:
  - wallet-only purchases still work;
  - carts needing Razorpay return `503 GATEWAY_NOT_CONFIGURED`;
  - quote returns `split.gatewayConfigured: false` and `canCheckout: false`.

### Server mounting

The routes are already mounted in `src/app.js`:

- Training routes: `/api/v1/training` (from `src/Route/Training/training.routes.js`)
- Raw-body webhook route (registered **before** `express.json()`):

```text
POST /api/v1/training/purchase/webhook/razorpay
```

### Background jobs

`startAllJobs()` in `src/jobs/index.js` starts the training order expiry job
(`src/jobs/training-order-expiry.js`), which runs every minute and:

- fails stale `RESERVED` orders and releases their wallet hold,
- expires `CREATED` orders past `expiresAt` + 5-minute grace and releases their hold,
- retries `PENDING` / `FAILED` / `PROCESSING` Razorpay refunds.

If your process does not call `startAllJobs()`, schedule `processTrainingOrderExpiry()` from
`src/services/trainingPayments.js` once per minute yourself.

---

## 3. Razorpay Dashboard setup

In Razorpay Dashboard -> **Settings -> Webhooks -> Add New Webhook**:

```text
URL:    https://<your-api-domain>/api/v1/training/purchase/webhook/razorpay
Secret: value of RAZORPAY_WEBHOOK_SECRET from the server .env
```

Enable these events:

```text
payment.captured
order.paid
payment.failed
refund.created
refund.processed
refund.failed
```

Notes:

- The webhook URL must be publicly reachable over HTTPS.
- The webhook secret in Razorpay **must match** `RAZORPAY_WEBHOOK_SECRET`; otherwise every
  webhook receives `400 Invalid webhook signature`.
- Webhook handling is idempotent and deduplicated by `x-razorpay-event-id` (stored in the
  `WebhookEvent` collection). Retried deliveries do not double-settle or double-refund.
- `payment.captured` / `order.paid` settle the order using the same service as the verify
  endpoint.
- `payment.failed` records failure metadata but keeps the order and hold open so the user can
  retry Razorpay Checkout on the same order.
- `refund.*` events update embedded refund status.

For local development use a tunnel (ngrok/cloudflared) and register the tunnel URL as the
webhook URL, or test verify directly without webhooks.

---

## 4. API reference

Base URL:

```text
/api/v1/training
```

All endpoints except the webhook require:

```http
Authorization: Bearer <user-jwt-token>
Content-Type: application/json
```

All money values are integer **paise** (`amountPaise`). Display rupees by dividing by 100.

Cart body shapes accepted by quote/order/wallet endpoints:

```json
{ "items": [{ "type": "course", "id": "..." }, { "type": "lesson", "id": "..." }] }
```

or:

```json
{ "courseIds": ["..."], "lessonIds": ["..."] }
```

Both shapes can be mixed. Maximum 20 distinct items. Duplicates are ignored.

---

### 4.1 Quote cart

`POST /api/v1/training/purchase/quote`

Moves no money. Returns the total, which items are payable/skipped/invalid, and the
server-computed split.

**Request**

```json
{
  "items": [
    { "type": "course", "id": "6920f1a2b3c4d5e6f7a8b9c0" },
    { "type": "lesson", "id": "6920f1a2b3c4d5e6f7a8b9c2" }
  ]
}
```

**Response `200` (hybrid example)**

```json
{
  "items": [
    {
      "type": "course",
      "id": "6920f1a2b3c4d5e6f7a8b9c0",
      "title": "Bridal Masterclass",
      "pricePaise": 49900,
      "payable": true,
      "reason": null
    },
    {
      "type": "lesson",
      "id": "6920f1a2b3c4d5e6f7a8b9c2",
      "title": "Lecture 2",
      "pricePaise": 14900,
      "payable": true,
      "reason": null
    }
  ],
  "skipped": [],
  "invalid": [],
  "totalPaise": 64800,
  "currency": "INR",
  "wallet": {
    "balance": 50000,
    "heldBalance": 0
  },
  "split": {
    "mode": "HYBRID",
    "totalPaise": 64800,
    "walletPaise": 50000,
    "gatewayPaise": 14800,
    "walletAfterPaise": 0,
    "gatewayConfigured": true,
    "items": [
      {
        "type": "course",
        "id": "6920f1a2b3c4d5e6f7a8b9c0",
        "title": "Bridal Masterclass",
        "pricePaise": 49900,
        "walletPaise": 38503,
        "gatewayPaise": 11397
      },
      {
        "type": "lesson",
        "id": "6920f1a2b3c4d5e6f7a8b9c2",
        "title": "Lecture 2",
        "pricePaise": 14900,
        "walletPaise": 11497,
        "gatewayPaise": 3403
      }
    ]
  },
  "canPay": false,
  "canCheckout": true,
  "shortfallPaise": 14800
}
```

Key fields:

| Field | Meaning |
| --- | --- |
| `items[]` | One row per cart item in request order. `payable: false` rows explain why (`reason`). |
| `invalid[]` | Items that cannot be sold (`FREE_COURSE`, `FREE_LESSON`, `NOT_SOLD_SEPARATELY`, `COURSE_NOT_FOUND`, `LESSON_NOT_FOUND`, `PRICE_MISSING`). These block checkout. |
| `skipped[]` | Already owned or covered by a course in the cart. Not an error and not charged. |
| `totalPaise` | Amount to send as `expectedAmountPaise`. |
| `wallet.balance` | Spendable balance in paise. **`heldBalance` is not spendable.** |
| `split.mode` | `WALLET`, `HYBRID` or `RAZORPAY`. |
| `split.walletPaise` | Amount that will be taken from wallet. |
| `split.gatewayPaise` | Amount to pay online through Razorpay. |
| `split.items[]` | Per-item split; sums exactly match `walletPaise` / `gatewayPaise`. |
| `canPay` | `true` only when there are no invalid items **and** wallet covers the total. Existing meaning preserved. |
| `canCheckout` | `true` when there are no invalid items and checkout can start (wallet covers total, or gateway configured for remainder). |
| `shortfallPaise` | How much is missing from the wallet (`0` if wallet covers total). |

UI suggestion:

- Show total: `₹648`
- Show split: `₹500 from wallet + ₹148 online`
- Disable checkout if `invalid.length > 0` or `canCheckout === false`
- If `mode === "WALLET"`, call `/purchase/wallet`
- If `mode === "HYBRID"` or `"RAZORPAY"`, call `/purchase/order`

---

### 4.2 Wallet-only purchase (unchanged)

`POST /api/v1/training/purchase/wallet`

Use this when `split.mode === "WALLET"` (wallet covers the full total).

**Request**

```json
{
  "items": [{ "type": "course", "id": "..." }],
  "expectedAmountPaise": 40000,
  "idempotencyKey": "cart-8f3c2a91"
}
```

**Response `200`**

```json
{
  "purchases": [{ "_id": "...", "status": "paid", "amount": 499, "paymentSource": "WALLET", "walletPaise": 49900, "gatewayPaise": 0 }],
  "skipped": [],
  "alreadyPurchased": false,
  "totalPaise": 40000,
  "wallet": { "balance": 60000, "heldBalance": 0, "currency": "INR" },
  "transaction": { "txnId": "...", "amount": 40000, "status": "SUCCESS" },
  "idempotentReplay": false
}
```

This endpoint is atomic and unchanged. It never calls Razorpay.

---

### 4.3 Create order (hybrid / Razorpay)

`POST /api/v1/training/purchase/order`

Request body adds optional guards:

```json
{
  "items": [
    { "type": "course", "id": "6920f1a2b3c4d5e6f7a8b9c0" },
    { "type": "lesson", "id": "6920f1a2b3c4d5e6f7a8b9c2" }
  ],
  "expectedAmountPaise": 64800,
  "expectedGatewayPaise": 14800,
  "idempotencyKey": "order-8f3c2a91"
}
```

- `expectedAmountPaise`: pass `quote.totalPaise`. Mismatch -> `409 PRICE_CHANGED`.
- `expectedGatewayPaise`: pass `quote.split.gatewayPaise`. If wallet balance changed between
  quote and order -> `409 SPLIT_CHANGED` (re-quote and show updated split).
- `idempotencyKey`: optional retry key, 8–128 chars of `A-Z a-z 0-9 : . _ -`. Reuse the **same**
  key when retrying the same checkout attempt after a timeout; generate a new key for a new
  cart/attempt. Reusing it for different cart/prices -> `409 IDEMPOTENCY_CONFLICT`.

**Case A — wallet covers the total:** response `200`, no Razorpay order is created. Call
`/purchase/wallet` to finish.

```json
{
  "mode": "WALLET",
  "requiresGateway": false,
  "nextAction": "PAY_WITH_WALLET",
  "totalPaise": 40000,
  "split": { "mode": "WALLET", "totalPaise": 40000, "walletPaise": 40000, "gatewayPaise": 0, "walletAfterPaise": 0, "gatewayConfigured": true, "items": [...] },
  "wallet": { "balance": 60000, "heldBalance": 0, "currency": "INR" },
  "items": [...],
  "skipped": [],
  "canPay": true
}
```

**Case B — wallet is 0:** response `201`, mode `RAZORPAY`, full total charged online, no hold.

**Case C — hybrid:** response `201` with `mode: "HYBRID"`:

```json
{
  "mode": "HYBRID",
  "order": {
    "id": "6932aa...",
    "status": "CREATED",
    "razorpayOrderId": "order_XXXXXXXXXXXXXX",
    "amount": 14800,
    "currency": "INR",
    "key": "rzp_live_XXXXXXXX",
    "expiresAt": "2026-12-17T12:30:00.000Z"
  },
  "split": {
    "mode": "HYBRID",
    "totalPaise": 64800,
    "walletPaise": 50000,
    "gatewayPaise": 14800,
    "gatewayConfigured": true,
    "items": [...]
  },
  "wallet": {
    "balance": 0,
    "heldBalance": 50000,
    "currency": "INR"
  },
  "skipped": [],
  "items": [...]
}
```

What the server did:

1. In one Mongo transaction: re-read wallet + cart, computed split, placed wallet `HOLD` for
   `walletPaise`, saved order as `RESERVED`.
2. Called Razorpay `orders.create` for **only `gatewayPaise`** and saved `razorpayOrderId`
   with status `CREATED`.
3. If Razorpay order creation fails: hold is released, order marked `FAILED`, returns
   `502 RAZORPAY_ORDER_FAILED`.
4. If an identical request with the same `idempotencyKey` arrives while order is live:
   returns `200` with `reused: true` and the same order. If the Razorpay creation is still in
   progress: `409 ORDER_PENDING`.

Response fields for Razorpay Checkout:

- `order.key` -> Razorpay `key`
- `order.razorpayOrderId` -> Razorpay `order_id`
- `order.amount` -> Razorpay `amount` (paise, **remainder only**)
- `order.currency` -> Razorpay `currency`

---

### 4.4 Verify payment

`POST /api/v1/training/purchase/order/:id/verify`

Call this from the Razorpay Checkout success handler. Never grant access from the client
callback alone — always wait for this response (or `GET` showing `alreadyPaid: true`).

**Request**

```json
{
  "razorpayOrderId": "order_XXXXXXXXXXXXXX",
  "razorpayPaymentId": "pay_XXXXXXXXXXXXXX",
  "razorpaySignature": "hex_signature_from_checkout"
}
```

Snake_case names (`razorpay_order_id`, `razorpay_payment_id`, `razorpay_signature`) are also
accepted.

**Server checks:**

1. Order exists and belongs to the logged-in user (`404 ORDER_NOT_FOUND` otherwise).
2. `razorpayOrderId` matches this purchase order (`400 ORDER_MISMATCH`).
3. HMAC signature is valid (`400 INVALID_SIGNATURE`).
4. Payment fetched from Razorpay belongs to this order (`400 PAYMENT_MISMATCH`).
5. Payment amount equals `gatewayPaise` (`400 PAYMENT_AMOUNT_MISMATCH`).
6. Payment is captured; if only `authorized`, server captures it; otherwise
   `409 PAYMENT_NOT_CAPTURED`.
7. In one Mongo transaction: captures wallet hold, grants all purchases with snapshot
   prices, writes split ledger rows, marks order `PAID`.

**Response `200`**

```json
{
  "purchases": [
    {
      "_id": "...",
      "course": "...",
      "lesson": null,
      "amount": 499,
      "status": "paid",
      "paymentSource": "HYBRID",
      "walletPaise": 38503,
      "gatewayPaise": 11397,
      "paymentOrder": "...",
      "razorpayOrderId": "order_XXXXXXXXXXXXXX",
      "razorpayPaymentId": "pay_XXXXXXXXXXXXXX"
    }
  ],
  "skipped": [],
  "alreadyProcessed": false,
  "idempotentReplay": false,
  "totalPaise": 64800,
  "wallet": { "balance": 0, "heldBalance": 0, "currency": "INR" },
  "split": { "...": "..." },
  "payment": {
    "mode": "HYBRID",
    "razorpayOrderId": "order_XXXXXXXXXXXXXX",
    "razorpayPaymentId": "pay_XXXXXXXXXXXXXX",
    "gatewayPaise": 14800,
    "walletPaise": 50000,
    "walletTxnId": "capture-txn-id"
  },
  "order": {
    "id": "6932aa...",
    "status": "PAID",
    "paidAt": "2026-12-17T12:12:00.000Z"
  }
}
```

- Repeating verify is safe: returns the same purchases with `alreadyProcessed: true` /
  `idempotentReplay: true`; no second charge.
- If the webhook settled first, verify still returns `200` idempotently.
- On `409 CART_CHANGED` or `409 WALLET_PORTION_UNAVAILABLE`, the server releases the wallet
  hold and refunds the Razorpay payment (or queues/retries the refund). Response includes
  `details.refund`. Do **not** grant local access; refresh quote/purchases and show a message
  that the online payment will be refunded.

---

### 4.5 Get order status (polling / missed callback)

`GET /api/v1/training/purchase/order/:id`

Response includes:

```json
{
  "mode": "HYBRID",
  "order": {
    "id": "6932aa...",
    "status": "PAID",
    "razorpayOrderId": "order_XXXXXXXXXXXXXX",
    "amount": 14800,
    "currency": "INR",
    "key": "rzp_live_XXXXXXXX",
    "expiresAt": "..."
  },
  "split": { "...": "..." },
  "wallet": { "balance": 0, "heldBalance": 0 },
  "alreadyPaid": true,
  "purchases": [ "...purchase rows..." ],
  "failureReason": null,
  "refunds": []
}
```

`order.status` values: `RESERVED`, `CREATED`, `PAID`, `FAILED`, `EXPIRED`, `CANCELLED`,
`REFUND_PENDING`, `REFUNDED`.

Use this when the user closes/reopens the app or the checkout callback was missed. If
`alreadyPaid` is `true`, refresh local state from `purchases`.

---

### 4.6 Cancel unpaid order

`POST /api/v1/training/purchase/order/:id/cancel`

Call when the user closes Razorpay Checkout without paying, to release the wallet hold
immediately (otherwise the expiry job releases it after order expiry).

Response:

```json
{
  "mode": "HYBRID",
  "order": { "id": "...", "status": "CANCELLED", ... },
  "split": { ... },
  "wallet": { "balance": 50000, "heldBalance": 0, "currency": "INR" }
}
```

- Cancelling a `PAID` order returns `409 ORDER_ALREADY_PAID`.
- Cancelling an already cancelled order is a harmless no-op.
- If the user somehow still pays the cancelled Razorpay order later, late-payment recovery
  tries to collect the wallet part from available balance or refunds the gateway payment.

---

### 4.7 Webhook

`POST /api/v1/training/purchase/webhook/razorpay`

No bearer token. Razorpay sends the raw JSON body and `x-razorpay-signature`; the server
verifies HMAC using `RAZORPAY_WEBHOOK_SECRET`. See section 3 for dashboard setup.

Handled events:

- `payment.captured`, `order.paid` -> settle order (same as verify).
- `payment.failed` -> record `failureReason` / `lastFailedPaymentId`, keep order + hold open
  for retry.
- `refund.created`, `refund.processed`, `refund.failed` -> update embedded refund status.

---

## 5. Frontend integration

### 5.1 Flow chart

```text
User selects courses/lectures
        |
POST /purchase/quote
        |
   invalid.length > 0 ?  -> show errors, stop
   canCheckout === false ? -> show message (gateway not configured), stop
        |
split.mode === "WALLET" ?
   |-- yes -> POST /purchase/wallet { items, expectedAmountPaise: totalPaise }
   |            -> success: purchases[] -> refresh UI
   |
   |-- no (HYBRID or RAZORPAY)
            -> POST /purchase/order { items, expectedAmountPaise, expectedGatewayPaise, idempotencyKey }
                 |-- mode === "WALLET" -> call /purchase/wallet as above
                 |-- alreadyPaid/reused PAID -> settle done, refresh UI
                 |-- open Razorpay Checkout with:
                       key      = order.key
                       order_id = order.razorpayOrderId
                       amount   = order.amount
                       currency = order.currency
                 |
            success handler -> POST /purchase/order/:id/verify
                 |-- 200 -> purchases[] -> refresh UI / GET /me/purchases
                 |-- 409 CART_CHANGED / WALLET_PORTION_UNAVAILABLE
                 |         -> tell user online payment will be refunded;
                 |            re-run quote, refresh purchases
                 |-- network error -> poll GET /purchase/order/:id
            modal dismissed without paying
                 -> POST /purchase/order/:id/cancel (release hold)
```

### 5.2 JavaScript example (web `Razorpay Checkout`)

Load `https://checkout.razorpay.com/v1/checkout.js` in your page.

```js
const API = '/api/v1/training';

async function trainingApi(path, options = {}) {
  const res = await fetch(`${API}${path}`, {
    method: options.method || 'POST',
    headers: {
      Authorization: `Bearer ${localStorage.getItem('token')}`,
      'Content-Type': 'application/json',
    },
    body: options.body ? JSON.stringify(options.body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const error = new Error(data.message || `Request failed (${res.status})`);
    error.status = res.status;
    error.code = data.code;
    error.details = data.details;
    throw error;
  }
  return data;
}

// items: [{ type: 'course' | 'lesson', id: '...' }]
async function startTrainingCheckout(items, user = {}) {
  const quote = await trainingApi('/purchase/quote', { body: { items } });

  if (quote.invalid?.length) {
    throw new Error('Some items in the cart cannot be bought.');
  }
  if (!quote.canCheckout) {
    throw new Error('Payment is not available right now.');
  }

  // Wallet covers everything: existing wallet-only flow.
  if (quote.split.mode === 'WALLET') {
    return trainingApi('/purchase/wallet', {
      body: { items, expectedAmountPaise: quote.totalPaise },
    });
  }

  // Keep this key stable when retrying the SAME checkout attempt.
  const idempotencyKey = `training-${crypto.randomUUID()}`;

  const created = await trainingApi('/purchase/order', {
    body: {
      items,
      expectedAmountPaise: quote.totalPaise,
      expectedGatewayPaise: quote.split.gatewayPaise,
      idempotencyKey,
    },
  });

  // Wallet balance may have changed between quote and order creation.
  if (created.mode === 'WALLET') {
    return trainingApi('/purchase/wallet', {
      body: { items, expectedAmountPaise: created.totalPaise },
    });
  }
  if (created.alreadyPaid) return created;
  if (created.reused && created.order?.status === 'PAID') return created;

  const order = created.order;

  return new Promise((resolve, reject) => {
    const rzp = new window.Razorpay({
      key: order.key,
      order_id: order.razorpayOrderId,
      amount: order.amount,           // gatewayPaise only
      currency: order.currency,
      name: 'Salon Master Training',
      description: `${created.split.items.length} item(s) - wallet ₹${(
        created.split.walletPaise / 100
      ).toFixed(2)} + online ₹${(order.amount / 100).toFixed(2)}`,
      prefill: {
        name: user.name || '',
        email: user.email || '',
        contact: user.phone || '',
      },
      notes: { trainingOrderId: order.id },
      theme: { color: '#d97706' },

      handler: async (response) => {
        try {
          const settled = await trainingApi(`/purchase/order/${order.id}/verify`, {
            body: {
              razorpayOrderId: response.razorpay_order_id,
              razorpayPaymentId: response.razorpay_payment_id,
              razorpaySignature: response.razorpay_signature,
            },
          });
          resolve(settled);
        } catch (err) {
          if (err.status === 409 &&
              ['CART_CHANGED', 'WALLET_PORTION_UNAVAILABLE'].includes(err.code)) {
            // Hold released; Razorpay part refunded/queued. Do not grant access.
            reject(err);
            return;
          }
          // Network/unknown error: poll the order before showing failure.
          try {
            const status = await trainingApi(`/purchase/order/${order.id}`, { method: 'GET' });
            if (status.alreadyPaid) resolve({ ...status, purchases: status.purchases });
            else reject(err);
          } catch (_) {
            reject(err);
          }
        }
      },

      modal: {
        ondismiss: async () => {
          // Release the wallet hold immediately when user closes without paying.
          try {
            await trainingApi(`/purchase/order/${order.id}/cancel`, { body: {} });
          } catch (_) { /* expiry job will release it later */ }
          reject(Object.assign(new Error('Checkout closed'), { code: 'CHECKOUT_DISMISSED' }));
        },
      },
    });

    rzp.on('payment.failed', (resp) => {
      // Order + hold stay open for retry. Show failure; user can tap Pay again.
      const reason = resp?.error?.description || 'Payment failed';
      // You may reject here or let the user retry on the same Razorpay order.
      console.warn('Razorpay payment failed:', reason);
    });

    rzp.open();
  });
}
```

Usage:

```js
try {
  const result = await startTrainingCheckout(items, currentUser);
  console.log('Purchases:', result.purchases);
  // Refresh course/lecture access and "My purchases".
} catch (err) {
  if (err.code === 'CHECKOUT_DISMISSED') {
    // user closed checkout; no purchase
  } else if (err.code === 'CART_CHANGED' || err.code === 'WALLET_PORTION_UNAVAILABLE') {
    alert('Your cart changed before payment completed. Any online payment will be refunded.');
    // re-run quote and refresh purchases
  } else if (err.code === 'SPLIT_CHANGED' || err.code === 'PRICE_CHANGED') {
    alert('Prices or wallet balance changed. Please review the new amount.');
    // re-run quote and show updated split
  } else {
    alert(err.message || 'Payment could not be completed.');
  }
}
```

### 5.3 Mobile / React Native notes

- Use Razorpay's React Native / native SDK with **order_id** flow:
  - create the order on your backend (`POST /purchase/order`),
  - open checkout with `order_id = order.razorpayOrderId`, `amount = order.amount`,
    `currency = order.currency`, `key = order.key`,
  - on SDK success, send `razorpay_order_id`, `razorpay_payment_id`, `razorpay_signature`
    to `POST /purchase/order/:id/verify`.
- Never put `RAZORPAY_API_SECRET` or `RAZORPAY_WEBHOOK_SECRET` in the app.
- If checkout is dismissed without payment, call cancel endpoint to release the hold.
- If app is backgrounded/killed after payment, on resume call
  `GET /purchase/order/:id` (store `order.id` locally until settled) or fetch
  `GET /me/purchases`.
- On `payment.failed` callback, keep the same order open for retry; no need to create a new
  order unless it expired or was cancelled.
- The order expires 20 minutes after creation (expiry job adds 5-minute grace). Create a fresh
  order for a new attempt after expiry.

### 5.4 Showing the split in UI

Use `quote.split` values directly:

```text
Total: ₹648.00
Pay from wallet: ₹500.00
Pay online: ₹148.00
Wallet balance after payment: ₹0.00
```

Do not calculate the split on the client for charging — the server recomputes it on order
creation. Displaying `quote.split` is safe; sending `expectedGatewayPaise` detects wallet
changes and returns `409 SPLIT_CHANGED`.

---

## 6. Error codes and client handling

| Status | Code | When / action |
| --- | --- | --- |
| `400` | `EMPTY_CART` | No items sent. |
| `400` | `INVALID_CART_ITEM` | Unknown type / missing or malformed id. |
| `400` | `CART_TOO_LARGE` | More than 20 distinct items. |
| `400` | `CART_ITEMS_INVALID` | At least one item cannot be sold; details in `details[]`. Remove and re-quote. |
| `400` | `INVALID_IDEMPOTENCY_KEY` | Key not 8–128 allowed chars. |
| `400` | `INVALID_ORDER_ID` | Malformed purchase order id. |
| `400` | `PAYMENT_DETAILS_REQUIRED` | Missing order/payment/signature in verify. |
| `400` | `INVALID_SIGNATURE` | Razorpay signature check failed. Do not grant access. |
| `400` | `PAYMENT_MISMATCH` / `PAYMENT_AMOUNT_MISMATCH` | Payment is for another order or wrong amount. |
| `400` | `ORDER_MISMATCH` | `razorpayOrderId` does not match the stored order. |
| `400` | `PAYMENT_NOT_CAPTURED` | Razorpay payment not captured/authorized (webhook/verify). |
| `401` | n/a | Missing/invalid bearer token. |
| `402` | `INSUFFICIENT_FUNDS` | Only from `/purchase/wallet` when balance is below total. |
| `404` | `ORDER_NOT_FOUND` | Order does not exist or belongs to another user. |
| `409` | `PRICE_CHANGED` | `expectedAmountPaise` differs from current total. Re-quote. |
| `409` | `SPLIT_CHANGED` | `expectedGatewayPaise` differs (wallet balance changed). Re-quote. |
| `409` | `ORDER_PENDING` | Order is still being created; retry shortly. |
| `409` | `IDEMPOTENCY_CONFLICT` | Key reused for a different cart/prices. |
| `409` | `CART_CHANGED` | Cart changed before settlement; gateway payment refunded/queued. Re-quote, no access granted. |
| `409` | `WALLET_PORTION_UNAVAILABLE` | Late payment after hold expiry and wallet insufficient; gateway payment refunded. |
| `409` | `ORDER_ALREADY_PAID` | Cancel attempted on paid order. |
| `409` | `ORDER_REFUNDING` | Cancel attempted on order being refunded. |
| `409` | `PAYMENT_NOT_CAPTURED` | Payment not captured yet; retry verify. |
| `429` | n/a | More than 30 purchase writes/minute for this user. |
| `502` | `RAZORPAY_ORDER_FAILED` | Razorpay order creation failed; hold released. Retry. |
| `502` | `PAYMENT_VERIFY_FAILED` / `PAYMENT_CAPTURE_FAILED` | Razorpay temporarily unavailable; retry verify or poll order. |
| `502` | `GATEWAY_REFUND_FAILED` | Gateway refund failed; refund intent stored and retried; retry endpoint later. |
| `503` | `GATEWAY_NOT_CONFIGURED` | Server keys missing; wallet-only still works. |

All training errors use the shape:

```json
{
  "message": "Human readable message",
  "code": "ERROR_CODE",
  "details": {}
}
```

(`details` only present when relevant.)

---

## 7. Refunds, ledger and accounting

### Ledger rows

On settlement each purchase writes:

- `TrainingLedgerEntry`: `entryType: "PURCHASE"`, `source: "HYBRID"` (or `"RAZORPAY"` /
  `"WALLET"`), `paymentId` = Razorpay payment id (or wallet txn id for wallet-only),
  `walletTxnId` = capture/debit txn id, `walletPaise`, `gatewayPaise`, `razorpayOrderId`.
- `Purchase` row: `paymentSource`, `walletPaise`, `gatewayPaise`, `paymentOrder`,
  `razorpayOrderId`, `razorpayPaymentId`, `paymentIds` containing a per-target ref
  `<orderId>:<type>:<targetId>`.

Wallet transactions:

- `HOLD` (`referenceType: "TRAINING_ORDER"`, idempotency key `training-order-hold:<orderId>`)
- `CAPTURE` (`idempotencyKey: training-order-capture:<orderId>`) on normal settlement, or
  `DEBIT` (`training-order-debit:<orderId>`) for late payment after hold release
- `RELEASE` (`training-order-release:<orderId>`) on cancel/expiry/conflict
- `REFUND` credit for the wallet part on admin refund.

### Admin refunds

`PUT /api/v1/training/admin/purchases/:purchaseId/refund` (superadmin) is split-aware:

- returns that item's `walletPaise` to the wallet once,
- refunds that item's `gatewayPaise` through Razorpay once,
- writes a `REFUND` ledger row with `walletPaise` / `gatewayPaise`,
- is idempotent: retrying does not double credit or double refund.

If the Razorpay refund fails, the intent is stored and retried by the expiry job or by
calling the refund endpoint again.

### Order-level conflict refunds

When settlement cannot grant the cart (item owned/unavailable, wallet portion unavailable),
the order moves to `REFUND_PENDING` and its embedded refund gets processed. While pending
`order.status` stays `REFUND_PENDING`; once Razorpay refund succeeds it becomes `REFUNDED`.
`GET /purchase/order/:id` shows refund statuses.

---

## 8. Edge cases (already handled by server)

| Situation | Behavior |
| --- | --- |
| Wallet has `heldBalance` and spendable `balance` | Only `balance` is used in the split. Held money is never spendable. |
| Wallet covers total | `/purchase/order` returns `mode: "WALLET"`, no Razorpay order; client calls `/purchase/wallet`. |
| Wallet is 0 | Mode `RAZORPAY`; full amount through Razorpay; no wallet hold. |
| Price changes after order created | Order snapshot prices are used for settlement/capture. |
| Price changes before order created | `expectedAmountPaise` guard returns `409 PRICE_CHANGED`. |
| Wallet balance changes between quote and order | `expectedGatewayPaise` guard returns `409 SPLIT_CHANGED`. |
| Item becomes already owned/unavailable before settlement | Hold released, gateway payment refunded, verify returns `409 CART_CHANGED`; no duplicate access. |
| Payment fails (`payment.failed` webhook or SDK failure) | Order + hold stay open for retry; failure recorded. |
| User closes checkout without paying | Call cancel endpoint to release hold; expiry job releases after 20 min + 5 min grace if not cancelled. |
| Late payment after hold expired/released | Server tries fresh wallet debit for wallet portion; if enough, grants access; if not, refunds gateway payment. |
| Verify + webhook arrive concurrently | Exactly one settlement commits; the other returns idempotent result. |
| Duplicate webhook delivery | Deduplicated by event id. |
| Verify retried after success | Idempotent replay, no second charge/ledger/purchase. |
| Wrong user / bad signature / wrong amount / wrong order | Rejected before granting anything. |
| Gateway keys not configured | Wallet-only fine; hybrid/Razorpay returns `503 GATEWAY_NOT_CONFIGURED`; quote shows `gatewayConfigured: false`. |
| Rounding of per-item split | Largest-remainder allocation; per-item wallet/gateway parts always sum exactly to totals. |

---

## 9. Testing

Run the new hybrid test suite:

```bash
node --experimental-vm-modules node_modules/jest/bin/jest.js tests/trainingHybridPurchase.test.js --runInBand
```

Run all training purchase suites (existing + hybrid):

```bash
node --experimental-vm-modules node_modules/jest/bin/jest.js \
  tests/trainingHybridPurchase.test.js \
  tests/trainingPurchase.test.js \
  tests/trainingCartPurchase.test.js \
  tests/trainingLessonPurchase.test.js \
  --runInBand
```

The tests use an injected fake Razorpay gateway and in-memory MongoDB replica set; they do
not call live Razorpay.

Manual Razorpay test-mode checklist:

1. Use Razorpay **test mode** keys and a test webhook secret.
2. Set wallet balance smaller than cart total (e.g. wallet ₹250, cart ₹400) so mode is HYBRID.
3. `POST /purchase/order` -> confirm `order.amount` equals `40000 - 25001 = 14999` paise, wallet
   `balance` decreased and `heldBalance` increased by 25001.
4. Open Checkout with test card; verify success -> purchases granted, `heldBalance` 0, ledger
   rows `source: "HYBRID"`.
5. Check Razorpay Dashboard webhook deliveries return `200`.
6. Test cancel: create order, cancel it, confirm wallet balance restored and held 0.
7. Test refund: refund one item; confirm wallet part credited and Razorpay refund for gateway
   part only.
8. Test failure/retry: fail a payment, confirm order stays `CREATED`, then pay again.

---

## 10. Files changed for this feature

| File | Purpose |
| --- | --- |
| `src/Utils/training/paymentSplit.js` | Pure split math (`splitPayment`), per-item largest-remainder allocation (`allocateItems`), refund receipt helper. |
| `src/models/TrainingPaymentOrder.js` | Order + embedded refund model (`TrainingPaymentOrder`). |
| `src/services/trainingGateway.js` | Thin Razorpay gateway wrapper + test injection hooks. |
| `src/services/trainingPayments.js` | Order creation, settlement (verify + webhook), cancel, expiry job logic, conflict + admin gateway refunds. |
| `src/Utils/training/cart.js` | Session-aware cart resolution + `cartFingerprint`. |
| `src/Utils/training/purchase.js` | `grantAccess` records funding split; `refundPurchase` split-aware. |
| `src/models/TrainingLedgerEntry.js` | Added `HYBRID` source + `walletPaise`/`gatewayPaise`/`razorpayOrderId`. |
| `src/models/Transaction.js` | Added `TRAINING_ORDER` reference type. |
| `src/Modal/Training/Engagement.js` | Purchase schema split/order fields. |
| `src/Controller/Training/purchase.js` | Quote split fields + order/verify/status/cancel/webhook handlers. |
| `src/Route/Training/training.routes.js` | New order routes + split-aware admin refund. |
| `src/app.js` | Raw-body webhook route before JSON parser. |
| `src/jobs/training-order-expiry.js` + `src/jobs/index.js` | Expiry + refund retry job registered. |
| `src/Config/razorpay.js` | Test mock echoes requested order amount and supports refunds/capture. |
| `tests/trainingHybridPurchase.test.js` | 19 tests covering split, hold/capture, webhook, concurrency, refunds, expiry, edge cases. |
| `docs/training-cart-purchase-api.md` | Full endpoint reference updated with hybrid flow. |
| `docs/training-hybrid-payment-integration.md` | This integration guide. |
