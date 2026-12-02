# Salon Claim System — Overview

**Status:** All phases implemented
**Stack:** Node.js + Express 5 + MongoDB/Mongoose + WhatsApp OTP + Cloudinary
**Last updated:** 2026-11-28

---

## 1. What this is

A complete "Claim Your Business" system for SalonMaster. It replaces the original flow, which used a plaintext 4-digit OTP, had no claimant identity, no expiry and no atomic guard.

The design fits this repository: one Express monolith, MongoDB, the existing WhatsApp provider, and the existing Cloudinary/Firebase utilities. There is no Redis, no PostgreSQL and no separate claim service.

### Phase documents

| Phase | Document | Scope |
|---|---|---|
| 0 | [docs/PHASE_0_SECURITY.md](docs/PHASE_0_SECURITY.md) | Security hotfix |
| 1 | [docs/PHASE_1_CLAIM_CORE.md](docs/PHASE_1_CLAIM_CORE.md) | Ownership + claim core |
| 2 | [docs/PHASE_2_DOCUMENT_REVIEW.md](docs/PHASE_2_DOCUMENT_REVIEW.md) | Trust score + document review |
| 3 | [docs/PHASE_3_DISPUTES_TRANSFER.md](docs/PHASE_3_DISPUTES_TRANSFER.md) | Team + transfer + disputes |
| 4 | [docs/PHASE_4_SCALE.md](docs/PHASE_4_SCALE.md) | Field verification + scale |

---

## 2. Ownership model

```js
Salon.owner_id                  // authoritative owner
Salon.claim_status              // UNCLAIMED | PENDING | VERIFIED | DISPUTED | SUSPENDED
Salon.is_claimed                // backward-compatible mirror
Salon.claim_locked_until        // whole-claim expiry while PENDING
Salon.phone_source              // OWNER | FIELD_AGENT | CUSTOMER | IMPORT
Salon.sensitive_frozen_until    // 3-day edit cooling after a claim
Salon.dispute_frozen            // set while a dispute is open
Salon.is_high_value             // forces document review
```

`Salon.user_id` is kept for old queries. On a successful claim it points at the same user as `owner_id`.

`SalonMember` is the authorization table for the team:

```js
salon_id, user_id
role: OWNER | MANAGER | STAFF
is_primary, status, active
```

Exactly one active primary owner per salon is enforced by a partial unique index.

---

## 3. Claim states

```
INITIATED -> OTP_SENT -> OTP_VERIFIED -> APPROVED
                  |            |
                  |            +-> DOCS_REQUIRED -> UNDER_REVIEW -> APPROVED / REJECTED
                  |                                   |
                  |                                   +-> MORE_INFO_NEEDED
                  |
                  +-> FAILED
                  +-> EXPIRED
                  +-> CANCELLED

TRANSFER: OTP_SENT -> COOLING -> APPROVED
```

`active` is `true` only while the claim is live. Every terminal state sets `active: false`, which frees the salon.

---

## 4. API index

### Public / claimant

Base: `/api/v1/salon`

| Method | Path | Auth | Purpose |
|---|---|---|---|
| `POST` | `/claim/send-otp` | optional | Start or resume a claim |
| `POST` | `/claim/resend-otp` | optional | Resend with cooldown |
| `POST` | `/claim/verify-otp` | optional | Verify OTP, grant ownership or request docs |
| `POST` | `/claim/documents` | optional | Upload review documents |
| `POST` | `/claim/cancel` | optional | Cancel a live claim |
| `GET` | `/claim/status` | optional | Masked public status |
| `GET` | `/claim/my` | required | Claimant history |

### Owner / team

| Method | Path | Purpose |
|---|---|---|
| `GET` | `/team` | List members |
| `POST` | `/team` | Add manager/staff |
| `PATCH` | `/team/:userId` | Change role |
| `DELETE` | `/team/:userId` | Revoke member |
| `POST` | `/transfer` | Start voluntary transfer |
| `POST` | `/transfer/resend` | Resend transfer OTP |
| `POST` | `/transfer/cancel` | Cancel transfer |
| `GET` | `/transfer` | Transfer history |
| `POST` | `/disputes` | Open a dispute |
| `GET` | `/disputes` | List disputes for a salon |
| `GET` | `/disputes/:disputeId` | Dispute detail |
| `POST` | `/disputes/:disputeId/respond` | Owner response |
| `POST` | `/disputes/:disputeId/withdraw` | Claimant withdraws |

### Admin

Base: `/api/v1/admin` — requires `domain_type` `admin` or `superadmin`.

| Method | Path | Purpose |
|---|---|---|
| `GET` | `/claims` | Review queue |
| `GET` | `/claims/:claimId` | Claim detail |
| `POST` | `/claims/:claimId/review` | `APPROVE` / `REJECT` / `MORE_INFO` |
| `GET` | `/disputes` | Dispute queue |
| `GET` | `/disputes/:disputeId` | Dispute detail |
| `POST` | `/disputes/:disputeId/resolve` | Admin decision |
| `POST` | `/salons/:salonId/high-value` | Flag high-value listing |
| `POST` | `/salons/merge` | Merge duplicate listing |
| `GET` | `/claim-agents` | Field-agent picker |
| `POST` | `/verifications` | Assign field agent |
| `GET` | `/verifications` | Agent queue |
| `POST` | `/verifications/:verificationId/complete` | Record visit |
| `GET` | `/fraud-flags` | List flags |
| `POST` | `/fraud-flags` | Create flag |
| `POST` | `/fraud-flags/:flagId/resolve` | Clear flag |

---

## 5. Security policy

| Control | Value |
|---|---|
| OTP length | 6 digits |
| Generation | `crypto.randomInt` |
| Storage | HMAC-SHA256 (`OTP_SECRET` or `JWT_SECRET`) |
| Compare | `crypto.timingSafeEqual` |
| OTP TTL | 10 minutes |
| Max attempts | 5 |
| Max resends | 3 |
| Resend cooldown | 60 seconds |
| Per-phone sends | 5 / hour |
| Per-IP sends | 20 / hour |
| Route limits | 10 sends / 15 min / IP; 30 verifies / 15 min / IP |
| Claim lifetime | 7 days |
| Transfer cooling | 2 days |
| Sensitive edit cooling | 3 days after claim |
| JWT access | 7 days |
| JWT refresh | 30 days |
| OTP logging | None |

The OTP is always sent to the phone stored on the listing. A request cannot redirect it.

---

## 6. Concurrency

| Risk | Guard |
|---|---|
| Two claims start at once | Partial unique index `{ salon_id }` where `active: true` |
| Two verifies at once | `findOneAndUpdate({ is_claimed: { $ne: true } })` |
| Parallel OTP guesses | Atomic attempt increment with `otp_attempts < 5` |
| Expiry vs user action | Expiry cron filters `active: true` and `expires_at < now` |
| Two disputes | Partial unique index `{ salon_id }` where `open: true` |
| Two primary owners | Partial unique index on `SalonMember` |
| Provider outage on first send | Claim `FAILED`, listing released |
| Provider outage on resend | Existing OTP kept, `502` returned |
| Account write failure | Account is saved before ownership flips |

---

## 7. Trust and review

Four signals, score 0–100:

| Signal | Points |
|---|---|
| Phone proven by OTP | +10 |
| Phone source OWNER/FIELD_AGENT | +40 |
| Phone source CUSTOMER | +25 |
| Phone source IMPORT | +10 |
| Phone age < 6 months | +15 |
| Phone age 6–18 months | +8 |
| Account age > 7 days | +5 |
| No rejected claims in 90 days | +10 |
| Rejected claims (each) | −10, max −30 |
| > 5 claims in 24h | −30 |
| High-value listing | −20 |

| Score | Path | Documents |
|---|---|---|
| ≥ 70 | AUTO | 0 |
| 40–69 | DOCS_1 | 1 |
| < 40 | DOCS_2 | 2 |

Document hashes are SHA-256 and checked across claims. Reuse raises a `HIGH` fraud flag.

---

## 8. Ownership transitions

Every change goes through `grantOwnership` in `src/services/ownershipService.js`. It:

1. Atomically flips `is_claimed` (unless `allowClaimed`).
2. Sets `owner_id`, `user_id`, `claim_status`, `claimed_at`.
3. Revokes the previous primary owner membership.
4. Upserts the new primary owner membership.
5. Writes `OwnershipHistory`.
6. Writes `AuditLog`.
7. Notifies the new owner.
8. Invalidates the previous owner's sessions.

Reasons: `CLAIM_APPROVED`, `DISPUTE_TRANSFER`, `VOLUNTARY_TRANSFER`, `ADMIN_OVERRIDE`, `SALE`, `RELEASE`.

---

## 9. Data collections

| Collection | Purpose |
|---|---|
| `Salon` | Listing + authoritative owner |
| `SalonClaim` | Every claim attempt |
| `SalonMember` | Team authorization |
| `Dispute` | Ownership disputes |
| `OwnershipHistory` | Ownership timeline |
| `AuditLog` | Append-only action log |
| `FraudFlag` | Abuse signals |
| `FieldVerification` | Physical verification |

---

## 10. Migration and deployment

```bash
# Preview
npm run migrate:claims

# Apply
npm run migrate:claims -- --apply
```

The migration:

- backfills `owner_id` and `claim_status`;
- sets `phone_source`;
- converts legacy claim statuses;
- keeps one active claim per salon;
- removes plaintext `otp_code`;
- creates owner memberships for existing claimed salons;
- creates every new index.

Run it **before** deploying the new code. Mongoose defaults can briefly report an un-migrated claimed salon as `UNCLAIMED`.

Adding JWT expiry logs out existing sessions once. Plan the deploy for a low-traffic window.

### Environment

| Variable | Default | Purpose |
|---|---|---|
| `OTP_SECRET` | `JWT_SECRET` | HMAC key for OTP hashes |
| `JWT_EXPIRES_IN` | `7d` | Access token lifetime |
| `JWT_REFRESH_EXPIRES_IN` | `30d` | Refresh token lifetime |
| `CLOUDINARY_*` | existing | Document uploads |
| `WHATSAPP_*` | existing | OTP delivery |

---

## 11. Crons

| Job | Schedule |
|---|---|
| Claim expiry | `*/15 * * * *` |
| Transfer completion | `*/10 * * * *` |
| Dispute escalation | `0 * * * *` |
| Legacy job cleanup | `0 0 * * *` |

---

## 12. Client contract

1. Send `salonId` to `send-otp`, not a phone number.
2. Store `claimId` and `claimToken` from the response.
3. Send both to `verify-otp`.
4. Handle `202 requiresDocuments` by uploading to `/claim/documents`.
5. Handle `202 cooling` by showing the transfer cooling period.
6. Handle `409 ALREADY_CLAIMED` by offering the dispute flow.
7. Handle `409 CLAIM_IN_PROGRESS`, `429 OTP_COOLDOWN`, `410 OTP_EXPIRED`.

Legacy `salonId`-only verify still works, without claim-token protection.

---

## 13. Known limits

- Route rate limits are per process. Use a shared store for multiple instances.
- Fraud flags are advisory, not blocking.
- Duplicate merge is manual.
- GST/Udyam verification is not integrated.
- Field-agent mobile app is not part of this repo.

See [docs/PHASE_4_SCALE.md](docs/PHASE_4_SCALE.md) for the scale plan.

---

## 14. File map

### Models

- `src/Modal/Salon/Salon.js`
- `src/Modal/Salon/SalonClaim.js`
- `src/Modal/Salon/SalonMember.js`
- `src/Modal/Salon/Dispute.js`
- `src/Modal/Salon/OwnershipHistory.js`
- `src/Modal/Salon/FieldVerification.js`
- `src/Modal/Audit/AuditLog.js`
- `src/Modal/Fraud/FraudFlag.js`

### Services

- `src/services/otpService.js`
- `src/services/claimService.js`
- `src/services/claimError.js`
- `src/services/ownershipService.js`
- `src/services/transferService.js`
- `src/services/disputeService.js`
- `src/services/trustService.js`
- `src/services/fraudService.js`
- `src/services/verificationService.js`
- `src/services/auditService.js`
- `src/services/notificationService.js`

### Controllers

- `src/Controller/Salon/claimController.js`
- `src/Controller/Salon/claimReviewController.js`
- `src/Controller/Salon/teamController.js`
- `src/Controller/Salon/transferController.js`
- `src/Controller/Salon/disputeController.js`

### Routes

- `src/Route/Salon/salonRoutes.js`
- `src/Route/Salon/claimReviewRoutes.js`

### Jobs and scripts

- `src/Controller/Cronjob/cronJobs.js`
- `scripts/migrateClaimV2.js`

### Docs

- `docs/README.md`
- `docs/PHASE_0_SECURITY.md`
- `docs/PHASE_1_CLAIM_CORE.md`
- `docs/PHASE_2_DOCUMENT_REVIEW.md`
- `docs/PHASE_3_DISPUTES_TRANSFER.md`
- `docs/PHASE_4_SCALE.md`
