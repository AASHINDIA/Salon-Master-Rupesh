# Training Cart Purchase API

Two endpoints buy one or many paid courses / lectures with wallet money:

| Method | Path | Purpose |
| --- | --- | --- |
| `POST` | `/api/v1/training/purchase/quote` | Price the cart. **Moves no money.** |
| `POST` | `/api/v1/training/purchase/wallet` | Charge the whole cart in one atomic wallet debit. |

Both are **logged in** (`Authorization: Bearer <token>`).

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
  "canPay": true,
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
| `409` | `PRICE_CHANGED` | `expectedAmountPaise` differs from the current total. Purchase only. |
| `409` | `CART_CHANGED` | Another purchase grabbed one of the items while paying; nothing was charged. Retry with a fresh quote. |
| `429` | — | More than 30 purchase calls per minute for this user. |
| `500` | `WALLET_PAYMENT_FAILED` | Wallet error; nothing was granted. |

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
