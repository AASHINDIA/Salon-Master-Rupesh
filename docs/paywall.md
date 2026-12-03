# Paywall & Paid Unlock — Architecture & Usage Guide

> Audience: backend/frontend developers integrating paid features.
> Status: reflects `src/services/paywallService.js`, `src/services/walletDebit.js`, `src/models/Entitlement.js`, `src/models/PaywallProduct.js`, and feature adapters in job applications, training videos, and leads.

---

## 1. Why a Generic Paywall?

Before this layer, every paid feature (job contacts, training videos, etc.) had to implement its own:
- Price lookup
- Wallet debit
- Purchase record creation
- Access check
- Duplicate prevention

The paywall centralizes all of this into **one reusable service** (`paywallService.js`) and **one data model** (`Entitlement`).

### Core Idea

```
User wants resource
       │
       ▼
paywallService.unlock({ ownerId, resourceType, resourceId })
       │
       ├──▶ Resolve price (DB catalogue → per-resource → env default)
       ├──▶ Check existing Entitlement (unique index prevents double charge)
       ├──▶ Ensure wallet exists (lazy create, zero balance)
       └──▶ debit() with onDebit hook
               │
               ├──▶ Wallet debit (atomic)
               └──▶ Create Entitlement (same transaction)
```

---

## 2. Data Models

### `Entitlement` — One row per unlock

```js
// src/models/Entitlement.js
{
  owner_id: ObjectId,           // wallet owner (User._id)
  resource_type: String,        // 'JOB_APPLICATION_CONTACT', 'TRAINING_VIDEO', ...
  resource_id: String,          // resource identifier (application _id, video _id, ...)
  price_paise: Number,          // amount charged (0 for free unlocks)
  wallet_txn_id: String,        // Transaction._id from the debit
  granted_via: Enum,            // 'WALLET' | 'HIRED' | 'FREE' | 'ADMIN' | 'PREMIUM'
  status: Enum,                 // 'ACTIVE' | 'REFUNDED' | 'REVOKED' | 'EXPIRED'
  expires_at: Date | null,      // for time-limited unlocks (e.g., featured job)
  meta: Mixed                   // { resourceType, resourceId, ... }
}
```

**Unique index:** `(owner_id, resource_type, resource_id)` — **the database enforces single-charge guarantee**.

### `PaywallProduct` — Management-editable price catalogue

```js
// src/models/PaywallProduct.js
{
  code: String,                 // matches resource_type exactly
  name: String,
  description: String,
  price_paise: Number,
  currency: 'INR',
  is_active: Boolean,
  meta: Mixed
}
```

Admins can change prices without a code deploy.

---

## 3. Price Resolution (`resolvePrice`)

```js
import { resolvePrice } from '../services/paywallService.js';

const pricePaise = await resolvePrice({ resourceType, resourceId });
```

**Priority order:**
1. `PaywallProduct` with `code === resourceType` and `is_active: true`
2. Per-resource override (e.g., `TrainingVideo.price`, `video.plan.price`)
3. Environment variable `PAYWALL_<RESOURCE_TYPE>_RUPEES`
4. Fallback: `0` (free)

### Env defaults (in `.env`)

```bash
PAYWALL_JOB_CONTACT_RUPEES=20
PAYWALL_LEAD_CONTACT_RUPEES=20
PAYWALL_FEATURED_JOB_RUPEES=199
PAYWALL_TRAINING_VIDEO_RUPEES=299   # used when no plan/video price
```

---

## 4. Access Check (`hasAccess`)

```js
import { hasAccess } from '../services/paywallService.js';

const entitlement = await hasAccess(ownerId, resourceType, resourceId);
if (entitlement) {
  // User has access — show full content
}
```

Returns the `Entitlement` document or `null`. Checks:
- `status === 'ACTIVE'`
- `expires_at` is null or in the future

---

## 5. Unlock (`unlock`)

```js
import { unlock } from '../services/paywallService.js';

const result = await unlock({
  ownerId,
  resourceType,
  resourceId,
  extraOnDebit: async (session, debitResult) => {
    // Optional: domain-specific side effect in the SAME transaction
    // e.g., create TrainingPurchase, increment purchasesCount, set job featured flag
  }
});
```

### What happens inside

1. `pricePaise = await resolvePrice(...)`
2. Ensure wallet exists (lazy create zero balance)
3. `debit(ownerId, pricePaise, { ... onDebit: async (session, debitResult) => {`
   - Create `Entitlement` record (core)
   - Call `extraOnDebit` if provided (feature adapter)
4. Return debit result + wallet state

### Response

```json
{
  "amount": 2000,
  "type": "DEBIT",
  "idempotencyKey": "debit:...",
  "idempotentReplay": false,
  "user": { "id": "...", "name": "Salon Owner", "email": "...", "phone": "..." },
  "wallet": { "walletId": "...", "balance": 48000, "heldBalance": 0, "currency": "INR", "status": "ACTIVE" },
  "transaction": { "txnId": "...", "type": "DEBIT", "amount": 2000, "status": "SUCCESS" }
}
```

### Errors

| Code | Message | When |
|------|---------|------|
| 404 | User not found | `ownerId` has no User record |
| 409 | Resource already unlocked | Unique index hit on `Entitlement` |
| 422 | Insufficient funds | Wallet balance < `pricePaise` |
| 500 | Internal error | DB/transaction failure |

---

## 6. Free / Zero-Price Unlocks

Some resources are free for certain users. Use `granted_via` to track why:

```js
// In feature adapter — e.g., when applicant status becomes "Hired"
await unlock({
  ownerId: salon.userId,
  resourceType: 'JOB_APPLICATION_CONTACT',
  resourceId: applicationId,
  extraOnDebit: undefined  // price = 0, granted_via = 'HIRED'
});
```

The `unlock` service handles `pricePaise === 0` by creating an `Entitlement` with:
- `price_paise: 0`
- `granted_via: 'HIRED' | 'FREE' | 'ADMIN' | 'PREMIUM'`
- `wallet_txn_id: null` (no debit needed)

---

## 7. The `onDebit` Hook — Atomic Side Effects

The `walletDebit.js` `debit()` function accepts an optional `onDebit` callback:

```js
await debit(userId, amountPaise, {
  type: 'DEBIT',
  referenceType: 'PAYWALL',
  referenceId: `paywall:${resourceType}:${resourceId}`,
  idempotencyKey: `paywall:${resourceType}:${resourceId}`,
  meta: { resourceType, resourceId },
  onDebit: async (session, debitResult) => {
    // Runs INSIDE the wallet transaction
    // debitResult = { wallet, txn }
    
    // Example: create TrainingPurchase + increment counter
    const purchase = new TrainingPurchase({ user: ownerId, training: resourceId, ... });
    await purchase.save({ session });
    await TrainingVideo.updateOne({ _id: resourceId }, { $inc: { purchasesCount: 1 } }).session(session);
  }
});
```

**Guarantees:**
- Runs in the same MongoDB transaction as the debit
- If it throws, the debit rolls back — no money moved
- Entitlement creation is the first thing `onDebit` does (built into `paywallService.unlock`)

---

## 8. Feature Adapters — How to Add a New Paid Resource

Each paid feature only needs a small adapter. No wallet logic duplicated.

### Step 1: Define the resource type

```js
const RESOURCE_TYPE = 'FEATURED_JOB';
```

### Step 2: Price resolution (optional — defaults work)

```js
// In resolvePrice() — already handles TRAINING_VIDEO specially
// Add your override here if needed
if (resourceType === 'FEATURED_JOB' && resourceId) {
  const job = await JobPosting.findById(resourceId).select('featuredPrice').lean();
  if (job?.featuredPrice) return Math.round(job.featuredPrice * 100);
}
```

### Step 3: Free bypass (optional)

```js
// In hasAccess() or before calling unlock()
if (userHasPremiumPlan || userIsAdmin) {
  return { granted_via: 'PREMIUM', price_paise: 0 };
}
```

### Step 4: Extra onDebit side effect (optional)

```js
const result = await unlock({
  ownerId,
  resourceType: 'FEATURED_JOB',
  resourceId,
  extraOnDebit: async (session, debitResult) => {
    // Set job featured flag with expiry
    await JobPosting.updateOne(
      { _id: resourceId },
      { is_featured: true, featured_until: new Date(Date.now() + 30*24*60*60*1000) }
    ).session(session);
  }
});
```

### Step 5: API endpoint

```js
// Feature-specific endpoint (wraps generic unlock)
router.post('/jobpost/:id/feature', protect, async (req, res) => {
  const result = await unlock({
    ownerId: req.user._id,
    resourceType: 'FEATURED_JOB',
    resourceId: req.params.id,
    extraOnDebit: /* as above */
  });
  res.json({ success: true, data: result });
});

// Or use generic endpoint:
// POST /api/v1/paywall/unlock { resourceType: 'FEATURED_JOB', resourceId: '<id>' }
```

---

## 9. Existing Adapters — Reference

### Job Application Contact

| | |
|---|---|
| Resource type | `JOB_APPLICATION_CONTACT` |
| Resource ID | `JobApplication._id` |
| Price | ₹20 (`PAYWALL_JOB_CONTACT_RUPEES`) |
| Free bypass | Applicant status `Hired` → `granted_via: 'HIRED'` |
| Unlock reveals | `Candidate.contact_no`, `User.email`, `Candidate.portfolio_links` |
| Endpoint | `POST /api/v1/jobapp/applications/:id/unlock` |
| Masking | `maskPhone`, `maskEmail`, `maskName`, `maskSocialLinks` |

### Training Video

| | |
|---|---|
| Resource type | `TRAINING_VIDEO` |
| Resource ID | `TrainingVideo._id` |
| Price | `Plan.discountedPrice` or `video.price` → paise |
| Free bypass | `accessType === 'free'`, trial not expired, premium plan scope, admin |
| Unlock creates | `Entitlement` + legacy `TrainingPurchase` + `purchasesCount++` |
| Endpoint | `POST /api/v1/paymentroute/payments/wallet` |

### Salon Lead Contact

| | |
|---|---|
| Resource type | `LEAD_CONTACT` |
| Resource ID | `SalonLeads._id` |
| Price | ₹20 (`PAYWALL_LEAD_CONTACT_RUPEES`) |
| Free bypass | None |
| Endpoint | `POST /api/v1/leadsdata/salon-leads/:id/unlock` |

---

## 10. Generic API Endpoints

### Price Lookup

```
GET /api/v1/paywall/price?resourceType=JOB_APPLICATION_CONTACT&resourceId=<id>
```

Response:

```json
{ "success": true, "data": { "resourceType": "...", "resourceId": "...", "price_paise": 2000 } }
```

### Unlock

```
POST /api/v1/paywall/unlock
{ "resourceType": "JOB_APPLICATION_CONTACT", "resourceId": "<id>" }
```

### List Entitlements

```
GET /api/v1/paywall/entitlements?resourceType=...&status=ACTIVE&page=1&limit=20
```

---

## 11. Admin APIs

```
GET    /api/v1/admin/paywall/products           # list
GET    /api/v1/admin/paywall/products/:code     # get one
POST   /api/v1/admin/paywall/products           # create
PUT    /api/v1/admin/paywall/products/:code     # update
DELETE /api/v1/admin/paywall/products/:code     # delete
GET    /api/v1/admin/paywall/revenue?resourceType=...  # revenue by owner
```

### Product create body

```json
{
  "code": "FEATURED_JOB",
  "name": "Featured Job Posting",
  "description": "Show job at top of listings for 30 days",
  "price_paise": 19900,
  "currency": "INR",
  "is_active": true
}
```

---

## 12. Masking — When to Show What

Use `src/Utils/maskContact.js` helpers:

```js
import { maskPhone, maskEmail, maskName, maskSocialLinks, maskContact } from '../Utils/maskContact.js';

// Individual fields
const maskedPhone = maskPhone(candidate.contact_no);       // "98******10"
const maskedEmail = maskEmail(user.email);                 // "ra***@gmail.com"
const maskedName = maskName(candidate.name);               // "R****h K***r"
const maskedLinks = maskSocialLinks(candidate.portfolio_links); // [{ platform, url: "instagram.com/***" }]

// All at once
const display = maskContact({
  name: candidate.name,
  phone: candidate.contact_no,
  email: user.email,
  socialLinks: candidate.portfolio_links
}, { visible: hasEntitlement });  // visible=true after unlock
```

---

## 13. Testing Checklist

For each new resource type:

- [ ] Unlock once → `Entitlement` created, wallet debited
- [ ] Retry same request → `idempotentReplay: true`, no second debit
- [ ] Insufficient funds → `422`, no `Entitlement`
- [ ] Wrong owner → `404` or `403`, cannot unlock other salon's resource
- [ ] Free bypass works → `Entitlement` with `price_paise: 0`, correct `granted_via`
- [ ] Masked data returned before unlock, full data after
- [ ] Admin can create/manage price in `PaywallProduct`
- [ ] Revenue aggregation works

---

## 14. Quick cURL Reference

```bash
# Check price
curl -X GET "https://api.example.com/api/v1/paywall/price?resourceType=JOB_APPLICATION_CONTACT&resourceId=<id>" \
  -H "Authorization: Bearer <JWT>"

# Unlock (generic)
curl -X POST "https://api.example.com/api/v1/paywall/unlock" \
  -H "Authorization: Bearer <JWT>" \
  -H "Content-Type: application/json" \
  -d '{"resourceType":"JOB_APPLICATION_CONTACT","resourceId":"<applicationId>"}'

# Unlock training video (wallet)
curl -X POST "https://api.example.com/api/v1/paymentroute/payments/wallet" \
  -H "Authorization: Bearer <JWT>" \
  -H "Content-Type: application/json" \
  -d '{"trainingId":"<videoId>"}'

# Unlock salon lead
curl -X POST "https://api.example.com/api/v1/leadsdata/salon-leads/<leadId>/unlock" \
  -H "Authorization: Bearer <JWT>"

# List my unlocks
curl -X GET "https://api.example.com/api/v1/paywall/entitlements" \
  -H "Authorization: Bearer <JWT>"

# Admin: create product
curl -X POST "https://api.example.com/api/v1/admin/paywall/products" \
  -H "Authorization: Bearer <ADMIN_JWT>" \
  -H "Content-Type: application/json" \
  -d '{"code":"FEATURED_JOB","name":"Featured Job","price_paise":19900,"is_active":true}'
```

---

## 15. Files Overview

| File | Purpose |
|------|---------|
| `src/models/Entitlement.js` | Core unlock record |
| `src/models/PaywallProduct.js` | Price catalogue |
| `src/services/paywallService.js` | `resolvePrice`, `hasAccess`, `unlock` |
| `src/services/walletDebit.js` | `debit()` with `onDebit` hook |
| `src/modules/paywall/controller.js` | Generic `/paywall/*` endpoints |
| `src/modules/paywall/routes.js` | Generic routes |
| `src/modules/paywall/admin/routes.js` | Admin product/revenue routes |
| `src/Controller/JOB/jobApplicationController.js` | Job contact adapter + unlock endpoint |
| `src/Controller/Tranginvideo/payment.js` | Training video wallet payment |
| `src/Controller/leadsdata/Leadsdata.js` | Salon lead unlock |
| `src/Utils/maskContact.js` | Unified masking helpers |
| `src/Config/index.js` | `paywall.*` env config |

---

*End of Paywall & Paid Unlock Guide*