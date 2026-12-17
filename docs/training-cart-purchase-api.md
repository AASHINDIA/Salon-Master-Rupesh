# Training Cart Purchase API

Two flows buy one or many paid courses / lectures:

- **Wallet only** when the wallet balance covers the whole cart.
- **Hybrid** when the wallet covers only part of the cart: the wallet part is held and the
  remaining amount is paid through Razorpay.

| Method | Path | Purpose |
| --- | --- | --- |
| `POST` | `/api/v1/training/purchase/quote` | Price the cart and show the wallet / gateway split. **Moves no money.** |
| `POST` | `/api/v1/training/purchase/wallet` | Charge the whole cart in one atomic wallet debit (wallet-only flow). |
| `POST` | `/api/v1/training/purchase/order` | Start a hybrid/Razorpay checkout. Holds the wallet part and returns a Razorpay order for only the remainder. |
| `POST` | `/api/v1/training/purchase/order/:id/verify` | Verify the Razorpay checkout signature and settle the order atomically. |
| `GET` | `/api/v1/training/purchase/order/:id` | Poll an order's status (includes `purchases` once paid). |
| `POST` | `/api/v1/training/purchase/order/:id/cancel` | Cancel an unpaid order and release its wallet hold immediately. |
| `POST` | `/api/v1/training/purchase/webhook/razorpay` | Razorpay server-to-server webhook (no bearer token; signature verified). |

All endpoints except the webhook are **logged in** (`Authorization: Bearer <token>`).

All money values are **paise** (integers). Divide by 100 to display rupees.

The cart itself is **not stored on the server**. There is no create-cart call and no cart id:
your app keeps the selected ids and sends them in the request body each time.

---

## 1. Quote the cart

`POST /api/v1/training/purchase/quote`

**Headers**

```
Authorization: Bearer <token>
Content-Type: application/json
```

**Body — flat list**

```json
{
  "items": [
    { "type": "course", "id": "6920f1a2b3c4d5e6f7a8b9c0" },
    { "type": "lesson", "id": "6920f1a2b3c4d5e6f7a8b9c1" },
    { "type": "lesson", "id": "6920f1a2b3c4d5e6f7a8b9c2" }
  ]
}
```

**Body — separate arrays (alias)**

```json
{
  "courseIds": ["6920f1a2b3c4d5e6f7a8b9c0"],
  "lessonIds": ["6920f1a2b3c4d5e6f7a8b9c1", "6920f1a2b3c4d5e6f7a8b9c2"]
}
```

Both shapes may be mixed in one request. Duplicate targets are ignored. A cart holds at most
**20** items.

**Buying exactly one item** — same body with one element:

```json
{ "items": [{ "type": "lesson", "id": "6920f1a2b3c4d5e6f7a8b9c1" }] }
```

**Response `200`**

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
      "id": "6920f1a2b3c4d5e6f7a8b9c1",
      "title": "Lecture 1",
      "pricePaise": 9900,
      "payable": false,
      "reason": "COVERED_BY_COURSE",
      "coveredBy": "6920f1a2b3c4d5e6f7a8b9c0"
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
  "skipped": [
    {
      "type": "lesson",
      "id": "6920f1a2b3c4d5e6f7a8b9c1",
      "title": "Lecture 1",
      "pricePaise": 9900,
      "reason": "COVERED_BY_COURSE",
      "coveredBy": "6920f1a2b3c4d5e6f7a8b9c0"
    }
  ],
  "invalid": [],
  "totalPaise": 64800,
  "currency": "INR",
  "wallet": { "balance": 100000, "heldBalance": 0 },
  "split": {
    "mode": "WALLET",
    "totalPaise": 64800,
    "walletPaise": 64800,
    "gatewayPaise": 0,
    "walletAfterPaise": 35200,
    "gatewayConfigured": true,
    "items": [
      {
        "type": "course",
        "id": "6920f1a2b3c4d5e6f7a8b9c0",
        "title": "Bridal Masterclass",
        "pricePaise": 49900,
        "walletPaise": 49900,
        "gatewayPaise": 0
      },
      {
        "type": "lesson",
        "id": "6920f1a2b3c4d5e6f7a8b9c2",
        "title": "Lecture 2",
        "pricePaise": 14900,
        "walletPaise": 14900,
        "gatewayPaise": 0
      }
    ]
  },
  "canPay": true,
  "canCheckout": true,
  "shortfallPaise": 0
}
```

| Field | Meaning |
| --- | --- |
| `items[]` | One row per cart item, in the order you sent them. |
| `items[].payable` | `true` = will be charged. |
| `items[].reason` | `null` when payable; otherwise why it is not (see the rules table). |
| `items[].coveredBy` | Course id that already gives access (for `COVERED_BY_COURSE` / `COURSE_ALREADY_OWNED`). |
| `skipped[]` | Items that need no payment (owned / covered). Not an error. |
| `invalid[]` | Items that cannot be sold (free / not sold separately / gone). These block checkout. |
| `totalPaise` | What the purchase call would charge. This is the value to send as `expectedAmountPaise`. |
| `wallet.balance` | Spendable wallet balance, in paise (held money is separate). |
| `canPay` | `true` when there are no invalid items **and** the balance covers the total. |
| `canCheckout` | `true` when there are no invalid items and checkout can start: the wallet covers the total, or the gateway is configured for the remainder. |
| `split.mode` | `WALLET` (wallet covers everything), `HYBRID` (wallet part + gateway remainder) or `RAZORPAY` (wallet balance is 0). |
| `split.walletPaise` | How much will be taken from the spendable wallet balance. `heldBalance` is never spendable. |
| `split.gatewayPaise` | Remaining amount to pay through Razorpay for this quote. |
| `split.walletAfterPaise` | Spendable balance left after the wallet part. |
| `split.gatewayConfigured` | Whether Razorpay keys are configured on the server. |
| `split.items[]` | Per-item allocation of the wallet and gateway parts (largest-remainder rounding; sums match exactly). |
| `shortfallPaise` | How much more money is needed (`0` when the balance is enough). |

`quote` creates the user's wallet if it does not exist yet, but never debits it.

---

## 2. Pay the cart

`POST /api/v1/training/purchase/wallet`

**Headers**

```
Authorization: Bearer <token>
Content-Type: application/json
```

**Body**

```json
{
  "items": [
    { "type": "course", "id": "6920f1a2b3c4d5e6f7a8b9c0" },
    { "type": "lesson", "id": "6920f1a2b3c4d5e6f7a8b9c1" },
    { "type": "lesson", "id": "6920f1a2b3c4d5e6f7a8b9c2" }
  ],
  "expectedAmountPaise": 64800,
  "idempotencyKey": "cart-8f3c2a91"
}
```

| Field | Required | Meaning |
| --- | --- | --- |
| `items` / `courseIds` + `lessonIds` | yes | Same shapes as the quote. |
| `expectedAmountPaise` | no | The total the user was shown (use `quote.totalPaise`). If the current total differs, the call fails with `409 PRICE_CHANGED` instead of charging a different amount. |
| `idempotencyKey` | no | Only for retrying the same cart after a timeout. 8–128 chars of `A-Z a-z 0-9 : . _ -`. Must change whenever the cart contents change. |

**Response `200`**

```json
{
  "purchases": [
    {
      "_id": "6931aa...",
      "user": "6920...",
      "course": "6920f1a2b3c4d5e6f7a8b9c0",
      "lesson": null,
      "scope": "course",
      "amount": 499,
      "currency": "INR",
      "status": "paid",
      "expiresAt": null
    },
    {
      "_id": "6931ab...",
      "user": "6920...",
      "course": "6920...",
      "lesson": "6920f1a2b3c4d5e6f7a8b9c2",
      "scope": "lesson",
      "amount": 149,
      "currency": "INR",
      "status": "paid",
      "expiresAt": null
    }
  ],
  "skipped": [
    {
      "type": "lesson",
      "id": "6920f1a2b3c4d5e6f7a8b9c1",
      "title": "Lecture 1",
      "pricePaise": 9900,
      "reason": "COVERED_BY_COURSE",
      "coveredBy": "6920f1a2b3c4d5e6f7a8b9c0"
    }
  ],
  "alreadyPurchased": false,
  "totalPaise": 64800,
  "wallet": { "balance": 35200, "heldBalance": 0, "currency": "INR" },
  "transaction": { "txnId": "TXN-...", "amount": 64800, "status": "SUCCESS" },
  "idempotentReplay": false
}
```

| Field | Meaning |
| --- | --- |
| `purchases[]` | One normal purchase row per paid item. Same rows the single-purchase endpoints create. |
| `alreadyPurchased` | `true` when every item was already owned / covered; nothing was charged (`totalPaise: 0`, `wallet: null`, `transaction: null`). |
| `totalPaise` | Amount actually charged. |
| `wallet` | Balance after payment. |
| `transaction` | The single wallet debit. |
| `idempotentReplay` | `true` when a retry reused an earlier successful debit. |

### Atomicity

1. One wallet debit for `totalPaise` (one `Transaction`, `referenceType: "TRAINING_CART"`).
2. One `Purchase` row per payable item.
3. The debit and every row are written in **one Mongo transaction** — either all succeed or
   nothing is charged.

`GET /training/me/purchases`, access checks, the admin purchase list and refunds need no
changes: a cart just writes several ordinary purchase rows at once. Refunding one row returns
only that item's amount.

---

## 3. Hybrid checkout (wallet part + Razorpay remainder)

The server always computes the split. The client cannot choose how much wallet money to use.

```
walletPaise  = min(totalPaise, wallet.balance)   // heldBalance is excluded
gatewayPaise = totalPaise - walletPaise
mode         = gatewayPaise === 0 ? WALLET : (walletPaise === 0 ? RAZORPAY : HYBRID)
```

Per-item `walletPaise` / `gatewayPaise` values are allocated proportionally with
largest-remainder rounding, deterministically, and always add up to the totals.

### 3.1 Create the order

`POST /api/v1/training/purchase/order`

**Body**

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

| Field | Required | Meaning |
| --- | --- | --- |
| `items` / `courseIds` + `lessonIds` | yes | Same shapes and item rules as the quote. A one-item cart works too. |
| `expectedAmountPaise` | no | `quote.totalPaise`; mismatch returns `409 PRICE_CHANGED`. |
| `expectedGatewayPaise` | no | `quote.split.gatewayPaise`; mismatch (wallet balance changed) returns `409 SPLIT_CHANGED`. |
| `idempotencyKey` | no | Retry key for the same cart, 8-128 allowed chars. Reusing it for a different cart/prices returns `409 IDEMPOTENCY_CONFLICT`. |

**When the wallet covers the total** the response is `200` and **no Razorpay order is created**;
finish with `/purchase/wallet`:

```json
{
  "mode": "WALLET",
  "requiresGateway": false,
  "nextAction": "PAY_WITH_WALLET",
  "totalPaise": 64800,
  "split": { "mode": "WALLET", "walletPaise": 64800, "gatewayPaise": 0, "gatewayConfigured": true },
  "wallet": { "balance": 100000, "heldBalance": 0, "currency": "INR" },
  "items": [],
  "skipped": [],
  "canPay": true
}
```

**When the wallet only covers part (or nothing)** the response is `201` (or `200` on an
idempotent replay with `reused: true`):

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
    "items": [
      { "type": "course", "id": "...", "title": "...", "pricePaise": 49900, "walletPaise": 38503, "gatewayPaise": 11397 },
      { "type": "lesson", "id": "...", "title": "...", "pricePaise": 14900, "walletPaise": 11497, "gatewayPaise": 3403 }
    ]
  },
  "wallet": { "balance": 0, "heldBalance": 50000, "currency": "INR" },
  "skipped": []
}
```

What happened on the server:

1. Inside one Mongo transaction the server re-reads the wallet and cart, computes the split,
   places a wallet **HOLD** for `walletPaise` (moved from `balance` to `heldBalance`) and saves
   the order as `RESERVED`.
2. Outside the transaction it creates a Razorpay order for **only `gatewayPaise`**, then saves
   `razorpayOrderId` and marks the order `CREATED`. If Razorpay fails, the hold is released and
   the order is marked `FAILED` (`502 RAZORPAY_ORDER_FAILED`).
3. A cart that needs Razorpay returns `503 GATEWAY_NOT_CONFIGURED` when keys are missing.

If a previously created order is still being created (Razorpay step in flight), the call returns
`409 ORDER_PENDING`; retry in a moment.

### 3.2 Open Razorpay Checkout, then verify

Use the returned `order.key` and `order.razorpayOrderId` with amount `order.amount` (the
remainder only). On the client success callback send:

`POST /api/v1/training/purchase/order/:id/verify`

```json
{
  "razorpayOrderId": "order_XXXXXXXXXXXXXX",
  "razorpayPaymentId": "pay_XXXXXXXXXXXXXX",
  "razorpaySignature": "hex_signature"
}
```

(`razorpay_order_id`, `razorpay_payment_id`, `razorpay_signature` are also accepted.)

The server verifies the HMAC signature, fetches the payment from Razorpay, checks it belongs
to this order and equals `gatewayPaise`, captures it if it is only `authorized`, and then in
one Mongo transaction:

1. captures the wallet hold (`CAPTURE {walletPaise}`),
2. grants every purchase with the order's locked prices,
3. writes one `HYBRID` / `RAZORPAY` ledger row per purchase with the exact split,
4. marks the order `PAID`.

**Response `200`**

```json
{
  "purchases": [ { "_id": "...", "status": "paid", "amount": 499, "paymentSource": "HYBRID", "walletPaise": 38503, "gatewayPaise": 11397 } ],
  "skipped": [],
  "alreadyProcessed": false,
  "idempotentReplay": false,
  "totalPaise": 64800,
  "wallet": { "balance": 0, "heldBalance": 0, "currency": "INR" },
  "split": { "mode": "HYBRID", "totalPaise": 64800, "walletPaise": 50000, "gatewayPaise": 14800, "items": [] },
  "payment": {
    "mode": "HYBRID",
    "razorpayOrderId": "order_XXXXXXXXXXXXXX",
    "razorpayPaymentId": "pay_XXXXXXXXXXXXXX",
    "gatewayPaise": 14800,
    "walletPaise": 50000,
    "walletTxnId": "capture-txn-id"
  },
  "order": { "id": "6932aa...", "status": "PAID", "paidAt": "..." }
}
```

Settlement is idempotent across verify retries, webhook retries and concurrent verify + webhook
arrivals: exactly one caller captures the hold/gateway payment and grants access; replays return
the same purchases with `alreadyProcessed: true` / `idempotentReplay: true`.

Edge cases handled:

- **Prices change after order creation**: the order snapshot locks prices; settlement charges
  the snapshot amount, not the new price.
- **Item becomes unavailable or already owned before settlement**: the hold is released, the
  gateway payment is refunded through Razorpay, and verify returns `409 CART_CHANGED` /
  `409 WALLET_PORTION_UNAVAILABLE` with `details.refund`. No duplicate access is granted.
- **Late payment after the hold expired/was released**: settlement tries to debit the wallet
  portion from the current spendable balance. If it succeeds, access is granted; if the balance
  is insufficient, the gateway remainder is refunded instead.
- **Payment not captured / wrong amount / wrong order / wrong signature / wrong user**: rejected
  with `400`/`404`/`409` before any money or access changes.
- **`payment.failed`**: recorded on the order (`failureReason`, `lastFailedPaymentId`); the order
  and hold stay open so the user can retry Razorpay checkout on the same order.

### 3.3 Poll / cancel

- `GET /api/v1/training/purchase/order/:id` returns `{ mode, order, split, wallet, alreadyPaid, purchases, failureReason, refunds }`.
  Use it if the app missed the checkout callback. If the webhook settled the payment first,
  `alreadyPaid` is `true` and `purchases` is populated.
- `POST /api/v1/training/purchase/order/:id/cancel` cancels an unpaid `RESERVED`/`CREATED`
  order, releases the wallet hold immediately and returns the order with `status: "CANCELLED"`.
  Cancelling a `PAID` order returns `409 ORDER_ALREADY_PAID`.

### 3.4 Order expiry job

A background job runs every minute:

- fails stale `RESERVED` orders (order creation never completed) and releases their hold;
- expires `CREATED` orders past `expiresAt` + 5-minute grace and releases their hold;
- retries `PENDING`/`FAILED`/`PROCESSING` gateway refunds.

### 3.5 Refunds (admin)

Admin refunds are split-aware. Refunding a purchase from a hybrid/Razorpay order:

- returns only that item's `walletPaise` to the wallet (once), and
- queues/executes a Razorpay refund for only that item's `gatewayPaise` (once).

Repeating the refund is idempotent: no double wallet credit and no double gateway refund. Both
the wallet credit and refund intent are stored with the purchase ledger row; if the gateway
refund call fails, the refund is retried by the expiry job or by calling the refund endpoint
again.

### 3.6 Razorpay webhook setup

Configure this webhook in the Razorpay Dashboard (Settings -> Webhooks):

```
URL:    https://<your-api-domain>/api/v1/training/purchase/webhook/razorpay
Secret: the value of RAZORPAY_WEBHOOK_SECRET in the server .env
Events: payment.captured, order.paid, payment.failed,
        refund.processed, refund.failed, refund.created
```

Notes:

- The route is mounted with `express.raw({ type: 'application/json' })` before the global JSON
  parser, so it verifies the `x-razorpay-signature` HMAC against the raw body. Invalid
  signatures get `400`.
- Events are deduplicated by `x-razorpay-event-id` (or a deterministic fallback) in the
  `WebhookEvent` collection.
- `payment.captured` / `order.paid` settle the order (same code path as verify).
- `payment.failed` records the failure but does not release the hold, so the user can retry.
- `refund.*` updates the embedded refund status (`REFUNDED` / `FAILED` / `PROCESSING`).
- Configure the webhook secret to match `RAZORPAY_WEBHOOK_SECRET`; without it every webhook
  fails signature validation.

---

## Item rules

| Cart item | Charged | Result |
| --- | --- | --- |
| Live course, `price > 0`, not owned | `course.price` | bought |
| Live lecture, `price > 0`, not `isFree`, not owned | `lesson.price` | bought |
| Course already owned | — | `skipped: ALREADY_OWNED` |
| Lecture already owned | — | `skipped: ALREADY_OWNED` |
| Lecture whose course is also in the cart | — | `skipped: COVERED_BY_COURSE` |
| Lecture whose course the user already owns | — | `skipped: COURSE_ALREADY_OWNED` |
| Free course / `price = 0` | — | `invalid: FREE_COURSE` |
| `isFree` lecture | — | `invalid: FREE_LESSON` |
| Lecture with `price = 0` (course-only lecture) | — | `invalid: NOT_SOLD_SEPARATELY` |
| Missing, draft, deleted or not-yet-published target | — | `invalid: COURSE_NOT_FOUND` / `LESSON_NOT_FOUND` |
| Course/lecture price not configured | — | `invalid: PRICE_MISSING` |

- **Skipped** items never charge and never block the purchase.
- **Invalid** items reject the whole cart with `400 CART_ITEMS_INVALID`; nothing is charged.
  The quote returns the same reasons so the UI can remove them before paying.
- Adding a course and its own lectures to the same cart is safe: the lectures are not charged.

---

## Error codes

| Status | `code` | When |
| --- | --- | --- |
| `400` | `EMPTY_CART` | No items sent. |
| `400` | `INVALID_CART_ITEM` | Unknown `type`, missing id, or malformed id. |
| `400` | `CART_TOO_LARGE` | More than 20 distinct items. |
| `400` | `CART_ITEMS_INVALID` | At least one item cannot be sold. Details in `details[]`. |
| `400` | `INVALID_IDEMPOTENCY_KEY` | Key is not 8–128 allowed characters. |
| `401` | — | Missing or invalid bearer token. |
| `402` | `INSUFFICIENT_FUNDS` | Wallet balance below `required`. Purchase only. |
| `409` | `PRICE_CHANGED` | `expectedAmountPaise` differs from the current total. Purchase/order creation only. |
| `409` | `SPLIT_CHANGED` | `expectedGatewayPaise` differs from the current wallet/gateway split. Order creation only. |
| `409` | `ORDER_PENDING` | The order for this idempotency key is still being created; retry shortly. |
| `409` | `IDEMPOTENCY_CONFLICT` | The idempotency key was already used for a different cart/prices. |
| `409` | `CART_CHANGED` | Another purchase grabbed one of the items, or settlement found the cart changed. On verify/order conflict any gateway payment is refunded; retry with a fresh quote. |
| `409` | `WALLET_PORTION_UNAVAILABLE` | Late payment arrived after the hold expired and the wallet no longer covers its part; the gateway remainder is refunded. |
| `409` | `ORDER_ALREADY_PAID` | Tried to cancel an order that is already paid. |
| `409` | `ORDER_REFUNDING` | Tried to cancel an order whose payment is being refunded. |
| `409` | `PAYMENT_NOT_CAPTURED` | Razorpay payment is not in a captured/authorized state. |
| `429` | — | More than 30 purchase calls per minute for this user. |
| `500` | `WALLET_PAYMENT_FAILED` | Wallet error; nothing was granted. |
| `502` | `RAZORPAY_ORDER_FAILED` | Razorpay order creation failed; the wallet hold was released. |
| `502` | `PAYMENT_VERIFY_FAILED` / `PAYMENT_CAPTURE_FAILED` | Could not fetch/capture the payment from Razorpay; safe to retry verify. |
| `502` | `GATEWAY_REFUND_FAILED` | Razorpay refund failed; the refund intent is stored and will be retried. |
| `503` | `GATEWAY_NOT_CONFIGURED` | Cart needs a gateway payment but Razorpay keys are missing. Wallet-only carts still work. |

Example `CART_ITEMS_INVALID`:

```json
{
  "message": "Some items in the cart cannot be bought. Remove them and try again.",
  "code": "CART_ITEMS_INVALID",
  "details": [
    {
      "type": "course",
      "id": "6920f1a2b3c4d5e6f7a8b9c9",
      "title": "Free Intro",
      "pricePaise": 0,
      "reason": "FREE_COURSE"
    }
  ]
}
```

Example `INSUFFICIENT_FUNDS` (`402`):

```json
{
  "message": "Not enough wallet balance.",
  "code": "INSUFFICIENT_FUNDS",
  "required": 64800,
  "available": 10000,
  "currency": "INR"
}
```

Example `PRICE_CHANGED` (`409`):

```json
{
  "message": "The price changed. Check the new amount and try again.",
  "code": "PRICE_CHANGED",
  "details": { "expectedAmountPaise": 49900, "totalPaise": 64800 }
}
```

---

## App flow (local cart)

```
User ticks courses/lectures
        ↓
local state: [{ type, id }, ...]
        ↓
POST /purchase/quote        (debounced on every cart change)
        ↓ totalPaise, canPay, per-item reason
User taps "Pay ₹X"
        ↓
POST /purchase/wallet       (expectedAmountPaise = quote.totalPaise)
        ↓
purchases[] → clear local cart → refresh course screen / GET /me/purchases
```

Hybrid flow (when `quote.split.gatewayPaise > 0`):

```
POST /purchase/order        -> order.id, order.razorpayOrderId, order.key, order.amount (remainder only)
        ->
Razorpay Checkout           (amount = order.amount, order_id = order.razorpayOrderId)
        ->
POST /purchase/order/:id/verify   { razorpayOrderId, razorpayPaymentId, razorpaySignature }
        -> 200 purchases[]  (or 409 CART_CHANGED / WALLET_PORTION_UNAVAILABLE; gateway part refunded)
```

If the app is closed right after paying, the `payment.captured` webhook settles the order, or
`GET /purchase/order/:id` shows `alreadyPaid: true`. When `/purchase/order` returns
`mode: "WALLET"`, call `/purchase/wallet` exactly as before.

Recommended local state (display data locally, send only ids):

```js
// app state
{
  courses: [{ id, title, pricePaise, owned }],
  lessons: [{ id, title, pricePaise, courseId, owned }]
}

// body builder
const items = [
  ...cart.courses.map((c) => ({ type: 'course', id: c.id })),
  ...cart.lessons.map((l) => ({ type: 'lesson', id: l.id })),
];
```

UI notes:

1. If `canPay` is `false`, show `shortfallPaise` and route to the wallet top-up.
2. Show `items[].reason` on rows the user selected but will not be charged for
   (`ALREADY_OWNED`, `COVERED_BY_COURSE`), so the total does not look wrong.
3. Show `details[]` from `CART_ITEMS_INVALID` on the matching rows and ask the user to remove
   them; there is no partial charge.
4. On `409 PRICE_CHANGED`, re-run the quote and ask the user to confirm the new total.

### JavaScript example

```js
const auth = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };

const quote = await fetch('/api/v1/training/purchase/quote', {
  method: 'POST',
  headers: auth,
  body: JSON.stringify({ items }),
}).then((r) => r.json());

if (!quote.canPay) {
  // show wallet shortfall / invalid items
}

const paid = await fetch('/api/v1/training/purchase/wallet', {
  method: 'POST',
  headers: auth,
  body: JSON.stringify({ items, expectedAmountPaise: quote.totalPaise }),
}).then((r) => r.json());
```

### cURL example

```bash
# quote
curl -X POST https://api.example.com/api/v1/training/purchase/quote \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"items":[{"type":"course","id":"6920f1a2b3c4d5e6f7a8b9c0"},{"type":"lesson","id":"6920f1a2b3c4d5e6f7a8b9c2"}]}'

# pay
curl -X POST https://api.example.com/api/v1/training/purchase/wallet \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"items":[{"type":"course","id":"6920f1a2b3c4d5e6f7a8b9c0"},{"type":"lesson","id":"6920f1a2b3c4d5e6f7a8b9c2"}],"expectedAmountPaise":64800}'
```

---

## Retries and idempotency

- The wallet debit uses a unique `(wallet, idempotencyKey)` index. A retry or a double tap
  replays the same debit instead of charging twice.
- Without `idempotencyKey`, the server derives one from the user, every payable target with
  its price, and the previous purchase state. The same cart replays; a re-buy after a refund
  is a new charge.
- Retrying a cart whose items are already owned returns `200` with `alreadyPurchased: true`
  and charges nothing.
- If the response is lost after a successful payment, just retry: the user is not charged
  again and the purchases are returned.

---

## Single-item endpoints (unchanged)

The cart endpoints do not replace these; both still work exactly as before.

| Method | Path | Body |
| --- | --- | --- |
| `POST` | `/api/v1/training/courses/:id/purchase/wallet` | `{ "expectedAmountPaise": 49900 }` |
| `POST` | `/api/v1/training/lessons/:id/purchase/wallet` | `{ "expectedAmountPaise": 9900 }` |

They return `{ purchase, alreadyPurchased, wallet, transaction, idempotentReplay }` (one row
instead of `purchases[]`) and keep their existing error codes: `FREE_COURSE`, `FREE_LESSON`,
`NOT_SOLD_SEPARATELY`, `COURSE_ALREADY_OWNED`.

---

## Limits

| Limit | Value |
| --- | --- |
| Items per cart | 20 (after de-duplication) |
| Price-change guard | `expectedAmountPaise` must equal the current total |
| Purchase rate limit | 30 requests / minute per user |
| Quote rate limit | none beyond login |
| Order lifetime | 20 minutes (`expiresAt`); expiry job adds a 5-minute grace before releasing the hold |
| Payment split | Server-computed: wallet covers `min(balance, totalPaise)`, Razorpay charged only the remainder; `heldBalance` is never spendable |
| Webhook | `POST /api/v1/training/purchase/webhook/razorpay`, raw-body HMAC verified with `RAZORPAY_WEBHOOK_SECRET` |
