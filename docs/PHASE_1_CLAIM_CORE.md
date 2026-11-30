# Phase 1 — Claim Core

**Status:** Implemented
**Scope:** One claim path, explicit ownership, atomic concurrency, expiry.

---

## What changed

Before Phase 1, ownership was implied by `Salon.user_id`, which for imported listings points at a passwordless placeholder account. The claim controller wrote `is_claimed` directly and had no atomic guard, so two people could verify at the same time.

Phase 1 introduces:

- `Salon.owner_id` as the authoritative owner.
- `Salon.claim_status` as a readable state machine.
- `SalonClaim` v2 with claimant identity, token, expiry and counters.
- `src/services/claimService.js` as the only code path that can grant ownership from an OTP.

---

## Data model

### Salon additions

```js
owner_id:                ObjectId ref User   // authoritative
claim_status:            'UNCLAIMED' | 'PENDING' | 'VERIFIED' | 'DISPUTED' | 'SUSPENDED'
claim_locked_until:      Date                // whole-claim expiry while PENDING
phone_source:            'OWNER' | 'FIELD_AGENT' | 'CUSTOMER' | 'IMPORT'
phone_updated_at:        Date
sensitive_frozen_until:  Date                // 3-day edit cooling after claim
```

`is_claimed` remains as a mirror of `claim_status === 'VERIFIED'` for older queries.

### SalonClaim v2

```js
salon_id, claimant_id, whatsapp_number
status: INITIATED | OTP_SENT | OTP_VERIFIED | DOCS_REQUIRED | UNDER_REVIEW
      | MORE_INFO_NEEDED | COOLING | APPROVED | REJECTED | FAILED | EXPIRED | CANCELLED
otp_hash, otp_expires_at, otp_attempts, resend_count, last_sent_at
claim_token
trust_score, trust_breakdown
expires_at, active
ip, user_agent, device_id
```

Indexes:

```js
{ salon_id: 1 } unique where { active: true }   // one live claim per salon
{ salon_id: 1, status: 1 }
{ claimant_id: 1, createdAt: -1 }
{ whatsapp_number: 1, last_sent_at: -1 }
{ ip: 1, last_sent_at: -1 }
{ expires_at: 1 }
```

---

## Service API

`src/services/claimService.js`

| Function | Purpose |
|---|---|
| `startClaim` | Validate listing, create/resume a claim, send OTP |
| `verifyClaim` | Check OTP, resolve the account, grant ownership or request documents |
| `submitClaimDocuments` | Phase 2 hook (see that document) |
| `reviewClaim` | Phase 2 admin decision |
| `cancelClaim` | Close a claim and release the listing |
| `expireClaims` | Cron: close claims past `expires_at` |
| `getClaimStatus` | Masked public status |
| `getClaimsForUser` | Claimant history |

`ClaimError` carries `code`, HTTP `status` and optional `data`.

---

## Flow

```
POST /salon/claim/send-otp
  -> resolve salon by id (preferred) or phone
  -> reject if claimed / unavailable
  -> reuse live claim for the same claimant, else create one
  -> per-phone and per-IP send limits
  -> send 6-digit OTP to the listing phone
  -> store HMAC hash, 10-minute TTL, claim token

POST /salon/claim/verify-otp
  -> atomic attempt increment (max 5)
  -> constant-time compare
  -> resolve or create the salon account
  -> compute trust score (Phase 2)
  -> if AUTO: grant ownership atomically
  -> if not: DOCS_REQUIRED
```

Ownership is granted by `grantOwnership` in `src/services/ownershipService.js`:

```js
Salon.findOneAndUpdate(
  { _id, is_claimed: { $ne: true } },
  { $set: { is_claimed: true, owner_id, claim_status: 'VERIFIED', ... } }
)
```

Only one concurrent verify can win. The loser gets `409 ALREADY_CLAIMED`.

---

## Concurrency guards

| Risk | Guard |
|---|---|
| Two claims start at once | Partial unique index on `{ salon_id }` where `active: true` |
| Two verifies at once | `is_claimed: { $ne: true }` in the update filter |
| Parallel OTP guesses | `findOneAndUpdate` with `otp_attempts: { $lt: 5 }` + `$inc` |
| Expiry vs user action | Expiry job filters `active: true` and `expires_at < now`; verify re-checks |
| Provider failure on first send | Claim becomes `FAILED`, listing released |
| Provider failure on resend | Existing OTP kept, `502` returned |
| Account write fails after ownership | Not possible: the account is saved before ownership flips |

---

## API

Base: `/api/v1/salon`

### `POST /claim/send-otp`

```json
{ "salonId": "65f...", "claimToken": "optional", "deviceId": "optional" }
```

Response:

```json
{
  "success": true,
  "data": {
    "salonId": "65f...",
    "salon_name": "Glow Salon",
    "claimId": "66a...",
    "claimToken": "8f3c...",
    "whatsapp_number": "******3210",
    "otpSent": true,
    "expiresIn": 600
  }
}
```

The destination phone always comes from the listing. The body cannot redirect the OTP.

### `POST /claim/verify-otp`

```json
{
  "claimId": "66a...",
  "claimToken": "8f3c...",
  "otp": "123456",
  "password": "at-least-6-chars",
  "name": "optional",
  "email": "optional"
}
```

Legacy clients may send `salonId` or `contact_no` instead of `claimId` + `claimToken`. That path still works but has no claim-token protection.

Response variants:

- `200` — ownership granted, tokens returned.
- `202 { requiresDocuments: true }` — see Phase 2.
- `202 { cooling: true }` — see Phase 3.

### `POST /claim/cancel`

```json
{ "claimId": "66a...", "claimToken": "8f3c..." }
```

### `GET /claim/status?salonId=...`

Public, masked. Never returns `claimToken`.

### `GET /claim/my`

Authenticated claim history.

---

## Error codes

| Code | HTTP | Meaning |
|---|---|---|
| `SALON_NOT_FOUND` | 404 | Unknown listing |
| `ALREADY_CLAIMED` | 409 | Use the dispute flow |
| `CLAIM_IN_PROGRESS` | 409 | Someone else has a live claim |
| `NO_PHONE` | 422 | Listing has no phone |
| `OTP_COOLDOWN` | 429 | 60-second resend cooldown |
| `RESEND_LIMIT` | 429 | 3 resends used |
| `OTP_RATE_LIMIT` | 429 | Per-phone or per-IP cap |
| `OTP_SEND_FAILED` | 502 | WhatsApp provider failed |
| `INVALID_OTP_FORMAT` | 422 | Not 4–6 digits |
| `CLAIM_NOT_FOUND` | 404 | No active claim |
| `INVALID_CLAIM_TOKEN` | 403 | Token mismatch |
| `CLAIM_NOT_ACTIVE` | 410 | Already closed |
| `OTP_EXPIRED` | 410 | Older than 10 minutes |
| `INVALID_OTP` | 400 | Wrong code, `data.remaining` included |
| `TOO_MANY_ATTEMPTS` | 429 | 5 wrong attempts |
| `PASSWORD_REQUIRED` | 422 | New/imported account needs a password |
| `LOGIN_REQUIRED` | 409 | Verified account exists for the phone |

---

## Migration

`scripts/migrateClaimV2.js` (`npm run migrate:claims`)

- `is_claimed: true` → `owner_id = user_id`, `claim_status = 'VERIFIED'`.
- `is_claimed: false` → `owner_id = null`, `claim_status = 'UNCLAIMED'`.
- `phone_source = 'IMPORT'` for CSV listings, `'OWNER'` otherwise.
- Legacy claim statuses: `pending → OTP_SENT`, `verified → APPROVED`, `expired → EXPIRED`.
- Keeps one active claim per salon; extras become `EXPIRED`.
- Removes plaintext `otp_code`.
- Creates the new indexes.

Dry run by default; pass `--apply` to write.

---

## Files

| File | Role |
|---|---|
| `src/Modal/Salon/SalonClaim.js` | v2 claim schema |
| `src/Modal/Salon/Salon.js` | ownership fields |
| `src/services/otpService.js` | OTP primitives |
| `src/services/claimService.js` | claim orchestration |
| `src/services/claimError.js` | typed errors |
| `src/Controller/Salon/claimController.js` | HTTP layer |
| `src/Route/Salon/salonRoutes.js` | routes + limits |
| `src/Controller/Cronjob/cronJobs.js` | expiry cron |
| `scripts/migrateClaimV2.js` | data migration |

---

## Test checklist

- [ ] Correct OTP → `APPROVED`, `owner_id` set.
- [ ] 5 wrong OTPs → `FAILED`, listing released.
- [ ] OTP older than 10 minutes → `OTP_EXPIRED`.
- [ ] Resend before 60s → `OTP_COOLDOWN`.
- [ ] Fourth resend → `RESEND_LIMIT`.
- [ ] Listing with no phone → `NO_PHONE`.
- [ ] Claimed listing → `ALREADY_CLAIMED`.
- [ ] 50 parallel sends → one active claim.
- [ ] 2 parallel verifies → one `APPROVED`.
- [ ] 6 parallel wrong OTPs → attempts never exceed 5.
