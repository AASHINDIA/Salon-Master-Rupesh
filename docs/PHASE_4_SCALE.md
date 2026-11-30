# Phase 4 — Scale, Verification and Abuse Controls

**Status:** Implemented (v1 of each control)
**Scope:** The operations that only matter once claim volume grows: field verification, high-value listings, duplicate merges, fraud flags and multi-instance limits.

---

## Why

Phases 1–3 assume that phone + documents are enough. At scale, three problems appear:

1. Some listings cannot be verified remotely (disputed address, high-value business, no documents).
2. The same salon is imported twice under slightly different names.
3. A small number of actors generate most of the abuse.

Phase 4 adds the operational tools to handle those without changing the claim flow.

---

## Field verification

### Model

`src/Modal/Salon/FieldVerification.js`

```js
salon_id, claim_id
agent_id, assigned_by
status: ASSIGNED | IN_PROGRESS | COMPLETED | CANCELLED
due_at, visited_at
result: VERIFIED | NOT_FOUND | MISMATCH | REFUSED
notes
photos: [{ file_url, file_hash, uploaded_at }]
location: { lat, lng }
```

### API

| Method | Path | Purpose |
|---|---|---|
| `POST` | `/api/v1/admin/verifications` | Assign an agent |
| `GET` | `/api/v1/admin/verifications?agentId=...&status=...` | Agent queue |
| `POST` | `/api/v1/admin/verifications/:id/complete` | Record the visit |

When an agent completes a verification:

- `VERIFIED` moves the linked claim to `UNDER_REVIEW` with `method: FIELD_AGENT`.
- Any other result moves it to `MORE_INFO_NEEDED` with the agent's note.

The final ownership decision is still made by an admin through the claim review endpoint.

---

## High-value listings

`POST /api/v1/admin/salons/:salonId/high-value`

```json
{ "isHighValue": true }
```

`Salon.is_high_value` lowers the trust score by 20 points, which pushes the claim from `AUTO` to `DOCS_1` or `DOCS_2`. Use it for listings with significant revenue, many employees, or a history of disputes.

---

## Duplicate merge

`POST /api/v1/admin/salons/merge`

```json
{ "primaryId": "...", "duplicateId": "..." }
```

The merge:

1. Refuses if the duplicate is already merged or still has an owner.
2. Moves active `SalonMember` rows to the primary listing.
3. Moves `JobPosting` rows to the primary listing.
4. Marks the duplicate `merged_into`, `is_deleted`, `is_claimed: false`, `owner_id: null`.
5. Writes an audit row.

The duplicate row is kept so old links and references do not break.

---

## Fraud flags

### Model

`src/Modal/Fraud/FraudFlag.js`

```js
entity_type: USER | PHONE | DEVICE | IP | DOC_HASH
entity_value: String
reason, severity: LOW | MEDIUM | HIGH
active, created_by, expires_at
```

### Sources

| Source | Flag |
|---|---|
| Duplicate document hash across claims | `DOC_HASH` + `USER`, `HIGH` |
| More than 5 claims per user per day | `USER`, `MEDIUM` |
| More than 20 claims per IP per day | `IP`, `MEDIUM` |
| Admin marks a dispute as abuse | `USER`, `HIGH` |

### API

| Method | Path | Purpose |
|---|---|---|
| `GET` | `/api/v1/admin/fraud-flags` | List active flags |
| `POST` | `/api/v1/admin/fraud-flags` | Create a flag manually |
| `POST` | `/api/v1/admin/fraud-flags/:flagId/resolve` | Clear a flag |

Flags are advisory. The claim flow does not hard-block on a flag yet; that is a deliberate choice so a false positive cannot lock a real owner out.

---

## Multi-instance limits

The current rate limits use `express-rate-limit` in process memory. That is correct for one instance and incorrect for several.

When the API runs on more than one instance:

1. Move the route limiter to a shared store (`rate-limit-redis`, `rate-limit-mongo`, or a gateway limiter).
2. Move the per-phone and per-IP OTP counters from `countDocuments` on `SalonClaim` to the same store, or accept slightly looser limits.
3. Keep the unique partial indexes. They are the real concurrency guard and work across instances.

The database-level guarantees do not need to change:

- one active claim per salon;
- one active dispute per salon;
- one active primary owner per salon;
- atomic ownership flip.

---

## Index plan

| Collection | Index | Purpose |
|---|---|---|
| `SalonClaim` | `{ salon_id: 1 }` unique where `active: true` | One live claim |
| `SalonClaim` | `{ expires_at: 1 }` | Expiry cron |
| `SalonClaim` | `{ whatsapp_number: 1, last_sent_at: -1 }` | Phone rate limit |
| `SalonClaim` | `{ ip: 1, last_sent_at: -1 }` | IP rate limit |
| `SalonMember` | `{ salon_id: 1, user_id: 1 }` unique where `active: true` | One membership |
| `SalonMember` | `{ salon_id: 1 }` unique where owner+primary+active | One primary owner |
| `Dispute` | `{ salon_id: 1 }` unique where `open: true` | One live dispute |
| `OwnershipHistory` | `{ salon_id: 1, createdAt: -1 }` | Timeline |
| `AuditLog` | `{ entity_type: 1, entity_id: 1, createdAt: -1 }` | Entity history |
| `FieldVerification` | `{ agent_id: 1, status: 1, due_at: 1 }` | Agent queue |
| `FraudFlag` | `{ entity_type: 1, entity_value: 1, active: 1 }` | Lookup |

`npm run migrate:claims -- --apply` creates all of them.

---

## Cron schedule

| Job | Schedule | Purpose |
|---|---|---|
| Claim expiry | `*/15 * * * *` | Release claims past `expires_at` |
| Transfer completion | `*/10 * * * *` | Finish transfers after cooling |
| Dispute sweep | `0 * * * *` | Escalate unanswered disputes |
| Legacy job cleanup | `0 0 * * *` | Existing behaviour |

All jobs are idempotent and safe to run on every instance, though running them on one scheduler is cleaner.

---

## API summary

### Admin

| Method | Path |
|---|---|
| `GET` | `/api/v1/admin/claims` |
| `GET` | `/api/v1/admin/claims/:claimId` |
| `POST` | `/api/v1/admin/claims/:claimId/review` |
| `GET` | `/api/v1/admin/disputes` |
| `GET` | `/api/v1/admin/disputes/:disputeId` |
| `POST` | `/api/v1/admin/disputes/:disputeId/resolve` |
| `POST` | `/api/v1/admin/salons/:salonId/high-value` |
| `POST` | `/api/v1/admin/salons/merge` |
| `POST` | `/api/v1/admin/verifications` |
| `GET` | `/api/v1/admin/verifications` |
| `POST` | `/api/v1/admin/verifications/:verificationId/complete` |
| `GET` | `/api/v1/admin/fraud-flags` |
| `POST` | `/api/v1/admin/fraud-flags` |
| `POST` | `/api/v1/admin/fraud-flags/:flagId/resolve` |

All admin routes require `domain_type` `admin` or `superadmin`.

---

## What is still future work

| Area | Why it is deferred |
|---|---|
| GST / Udyam API verification | Needs a paid integration and legal review |
| Automatic duplicate detection | Needs fuzzy matching and a review UI; merge is manual for now |
| Device fingerprinting | Needs a client SDK change |
| Hard blocking on fraud flags | Needs an appeals process first |
| Redis-backed counters | Only needed when running multiple instances |
| Field-agent mobile app | The API and queue exist; the app does not |

---

## Operational checklist

- [ ] Run the migration and create indexes.
- [ ] Create at least one admin account with `domain_type: admin`.
- [ ] Confirm the claim review queue is reachable.
- [ ] Confirm the transfer cron runs and completes a test transfer.
- [ ] Confirm the dispute sweep escalates an unanswered test dispute.
- [ ] Confirm a duplicate document raises a fraud flag.
- [ ] Confirm a merged listing no longer appears as claimable.
