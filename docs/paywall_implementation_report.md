# Paywall / Wallet Paid-Unlock — Implementation Report

> Status: **complete** (all planned phases implemented and verified)
> Verified: `npm test -- --runInBand` → **6 suites, 39 tests passing**
> Date: 2026-12-04

---

## 1. Summary

The generic wallet-based paywall was audited, all confirmed blockers were fixed,
and the remaining features were implemented. A user can now pay from their
wallet and actually see the unlocked content across all first-version features:

| Feature | Endpoint | Status |
|---------|----------|--------|
| Job applicant contact (phone + email + socials together) | `POST /api/v1/jobapp/applications/:id/unlock` | ✅ |
| Training video | `POST /api/v1/paymentroute/payments/wallet` | ✅ |
| Salon lead contact | `POST /api/v1/leadsdata/salon-leads/:id/unlock` | ✅ |
| Employee lead contact | `POST /api/v1/leadsdata/employee-leads/:id/unlock` | ✅ |
| Featured job posting | `POST /api/v1/jobpost/:id/feature` | ✅ |
| Generic unlock | `POST /api/v1/paywall/unlock` | ✅ |
| Price lookup | `GET /api/v1/paywall/price` | ✅ |
| My unlocks | `GET /api/v1/paywall/entitlements` | ✅ |
| Admin price catalogue | `/api/v1/admin/paywall/*` (admin auth) | ✅ |

---

## 2. Critical bugs fixed

### C1. Prices always resolved to ₹0
`resolvePrice()` mapped `job_contact`/`lead_contact` but callers passed
`JOB_APPLICATION_CONTACT`/`LEAD_CONTACT`, so the env lookup always missed and
returned `0`. It now uses `config.paywall.*` via an explicit resource-type
switch (`JOB_APPLICATION_CONTACT`, `LEAD_CONTACT`,
`EMPLOYEE_LEAD_CONTACT`, `FEATURED_JOB`, `TRAINING_VIDEO`).

### C2. Free / ₹0 unlock was impossible
`debit()` (and `assertPositiveAmount`) reject `<= 0`. `unlock()` now has an
explicit zero-price path: it creates the `Entitlement` without any wallet
movement and records `granted_via` (`HIRED`, `FREE`, `PREMIUM`, `ADMIN`).

### C3. Job listing never revealed unlocked contacts
`getJobApplications` now:
- checks `hasAccess(salon.user_id, 'JOB_APPLICATION_CONTACT', application._id)`;
- reveals **name, phone, email and social links together** after unlock;
- masks all of them before unlock;
- returns `is_unlocked`, `unlocked_via` and `unlock_price_paise`;
- treats `Hired` as an automatic free unlock.

### C4. Hired did not auto-unlock
`updateApplicationStatus` now creates a `price_paise: 0`, `granted_via: 'HIRED'`
entitlement when status becomes `Hired`.

### C5. Wallet training payment granted no access
`walletTrainingPayment` now creates the legacy `TrainingPurchase` and increments
`purchasesCount` in the **same transaction** as the debit/entitlement.
`checkUserPurchase` / `resolveVideoAccess` now check the `Entitlement` first, so
wallet buyers are not locked out.

### C6. Leads leaked contacts and unlock always failed
- Lead reads (`getSalonLeads`, `getEmployeeLeads`, by-id, unified list) now mask
  phone numbers unless the viewer unlocked that lead.
- Unlock routes are now behind `protect`.
- The broken `salon.user_id.toString() !== ownerId` ownership check was removed;
  leads are marketplace content any authenticated user may unlock.
- Employee leads gained the missing unlock endpoint.
- CSV export always masks phone numbers.

### C7. `AppError` handled with the wrong property
All new controllers read `error.statusCode` while `AppError` exposes `.code`.
They now use `error?.code || error?.statusCode || 500` and never call
`res.status(undefined)`.

### C8. Generic paywall read the wrong user id
`/api/v1/paywall/*` uses the JWT-payload `authenticate` middleware
(`req.user.id`), but the controller read `req.user._id` (always `undefined`).
The controller now accepts both shapes (`currentUserId(req)`), so generic
price/unlock/entitlements actually work.

### C9. Application ownership queries always 404
`job_id: { salon_id }` compared an ObjectId field to an object. All
unlock/status/interview queries now use
`job_id: { $in: await JobPosting.find({ salon_id }).distinct('_id') }`.

### C10. Broken lazy-wallet creation in `unlock()`
Removed the invalid `new Wallet({ status: 'active' })` + `.save()` destructuring;
`unlock()` now uses `ensureUserWallet()` (no signup bonus, race-safe).

---

## 3. Hardening & completeness

- **Admin paywall auth**: `/api/v1/admin/paywall/*` now requires a valid
  admin/superadmin token (`authenticate` + `authorizeRole(['ADMIN'])`).
- **Generic unlock safety**: resource-type whitelist + per-type ownership checks
  for job applications and featured jobs, plus existence validation for
  training videos and leads so a bad id is never charged; leads/training are
  marketplace content.
- **Idempotency**: `unlock()` pre-checks `hasAccess`, uses
  `paywall:<type>:<id>:<owner>` as the debit idempotency key, and treats a
  duplicate entitlement as a replay — never charging twice.
- **Featured jobs**: added `JobPosting.is_featured`, `featured_until`,
  `featured_price_paise`; `POST /jobpost/:id/feature`; listings sort featured
  first.
- **Training price consistency**: wallet and Razorpay now both use the
  discounted `Plan.price` (then `video.price`, then env fallback).
- **Per-video training pricing**: each video's own `price` (rupees) now wins
  over the global `TRAINING_VIDEO` catalogue row, so every video can have a
  different paywall price. The catalogue/env values remain fallbacks only.
- **Legacy users**: read endpoints lazily create zero-balance wallets through
  `ensureUserWallet` (concurrency-safe, no bonus).
- **Seed script**: `scripts/seed-paywall-products.js` + `npm run seed:paywall`.
- **Tests**: `tests/paywall.test.js` covers price resolution, paid unlock,
  replay, free/Hired, insufficient funds, transaction rollback, expiry.
- **Docs**: `docs/paywall.md` and `docs/wallet_module.md` updated to match the
  code (resource types, env vars, endpoints, admin auth, seed command).

---

## 4. API quick reference

### Generic

```bash
GET  /api/v1/paywall/price?resourceType=JOB_APPLICATION_CONTACT&resourceId=<id>
POST /api/v1/paywall/unlock          { "resourceType": "...", "resourceId": "..." }
GET  /api/v1/paywall/entitlements?resourceType=...&status=ACTIVE
```

### Features

```bash
POST /api/v1/jobapp/applications/:applicationId/unlock
POST /api/v1/paymentroute/payments/wallet      { "trainingId": "<id>" }
POST /api/v1/leadsdata/salon-leads/:id/unlock
POST /api/v1/leadsdata/employee-leads/:id/unlock
POST /api/v1/jobpost/:id/feature               { "days": 30 }   # optional
```

### Admin

```bash
GET    /api/v1/admin/paywall/products
POST   /api/v1/admin/paywall/products
PUT    /api/v1/admin/paywall/products/:code
DELETE /api/v1/admin/paywall/products/:code
GET    /api/v1/admin/paywall/revenue
```

---

## 5. Prices & configuration

All money is stored in **paise**. Environment defaults (rupees):

```bash
PAYWALL_JOB_CONTACT_RUPEES=20
PAYWALL_LEAD_CONTACT_RUPEES=20
PAYWALL_EMPLOYEE_LEAD_CONTACT_RUPEES=20
PAYWALL_FEATURED_JOB_RUPEES=199
PAYWALL_TRAINING_VIDEO_RUPEES=299
SIGNUP_WALLET_BONUS_RUPEES=50
```

Priority: `PaywallProduct` catalogue → per-resource override → env default → `0`.

Seed the catalogue (idempotent):

```bash
npm run seed:paywall
```

---

## 6. Files changed / added

**Modified**
- `src/services/paywallService.js`
- `src/modules/paywall/controller.js`
- `src/modules/paywall/admin/routes.js`
- `src/modules/wallet/controller.js`
- `src/Controller/JOB/jobApplicationController.js`
- `src/Controller/JOB/jobPostingController.js`
- `src/Controller/Tranginvideo/payment.js`
- `src/Controller/Tranginvideo/Trangin.js`
- `src/Controller/leadsdata/Leadsdata.js`
- `src/Route/JOB/jobPostingRoutes.js`
- `src/Route/salon_leads/leads.routes.js`
- `src/Modal/JOB/JobPosting.js`
- `src/Config/index.js`
- `.env.example`
- `package.json`
- `docs/paywall.md`
- `docs/wallet_module.md`

**Added**
- `scripts/seed-paywall-products.js`
- `scripts/generate-docs.js`
- `tests/paywall.test.js`
- `docs/paywall_implementation_report.md` (this file)
- `docs/generated/*` (auto-generated reference)

---

## 7. Test results

```
Test Suites: 6 passed, 6 total
Tests:       41 passed, 41 total
```

Paywall suite (`tests/paywall.test.js`) — 10/10:
- env default price resolution (₹20 → 2000 paise)
- DB catalogue override
- per-video training price wins over the global `TRAINING_VIDEO` row
- training fallback to the catalogue when a video has no price/plan
- paid unlock debits once + creates `ACTIVE` entitlement
- second unlock is an idempotent replay (no second debit)
- free/Hired unlock creates entitlement without wallet movement
- insufficient funds → `422`, no entitlement
- `extraOnDebit` runs in-transaction and rolls back on failure
- expired entitlements are ignored by `hasAccess`

---

## 8. Deployment checklist

1. Ensure production MongoDB is a **replica set** (transactions). Standalone
   deployments fall back to non-transactional writes with a warning.
2. Run once after deploy:
   ```bash
   npm run migrate:wallet-indexes
   npm run seed:paywall
   ```
3. Existing/legacy users get zero-balance wallets lazily — no migration needed.
4. Confirm `PAYWALL_*` values in the production environment (or edit prices via
   the admin catalogue).

---

## 9. Notes / follow-ups

- Featured-job flags are set with `featured_until`; expired features stop
  granting access (entitlement expiry) but the stored `is_featured` flag keeps
  ranking the job until a cleanup/refresh. A small cron can clear
  `is_featured` where `featured_until <= now()` if desired.
- Razorpay training purchases still rely on the legacy `TrainingPurchase` for
  access (works); only wallet purchases also create an `Entitlement`. If you
  want Razorpay purchases to appear in `/paywall/entitlements`, add an
  entitlement write in `verifyTrainingPayment`.
- The CSV lead export always masks phone numbers by design; add a paid-export
  path if operators need full numbers.

---

## 10. Auto-generated code reference

`scripts/generate-docs.js` scans `src/` and writes a deterministic reference to
`docs/generated/`:

| File | Contents |
|------|----------|
| `MODELS.md` | 70 Mongoose model files, field types, defaults, enums, refs, indexes |
| `ROUTES.md` | 50 mounted routers and 319 endpoints (method, full path, middleware, handler, controller) |
| `CONTROLLERS.md` | 81 controller/module files with exports, JSDoc descriptions and route usage counts |
| `SERVICES.md` | 45 services/modules and their exports |
| `FILES.md` | every source file (274) with purpose, exports and line count |
| `DOCS_GAPS.md` | files missing a header comment and exports missing JSDoc |
| `api-endpoints.json` | machine-readable endpoint/model/file inventory |

It also injects/updates a link block in `docs/README.md` between
`<!-- AUTO-DOCS:START -->` and `<!-- AUTO-DOCS:END -->`, leaving all
hand-written docs untouched.

### Commands

```bash
npm run docs:sync          # regenerate docs/generated + README index
npm run docs:check         # CI: exit 1 when generated docs are stale
npm run docs:watch         # regenerate on every source change
npm run docs:fix-headers   # add a header comment to files missing one
npm run docs:sync -- --only=models,routes   # rebuild selected documents
```

CI runs `npm run docs:check` in the lint job, so a PR that changes models,
routes or controllers without refreshing the generated docs fails.

> Generated docs are committed. Run `npm run docs:sync` after changing models,
> routes or controllers, then commit `docs/generated/` with the code change.
