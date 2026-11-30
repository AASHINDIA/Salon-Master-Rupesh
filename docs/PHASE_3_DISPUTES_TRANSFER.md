# Phase 3 — Team, Transfers and Disputes

**Status:** Implemented
**Scope:** What happens when a listing is already claimed and someone else believes they should own it.

---

## Three separate paths

| Path | Who starts it | Effect |
|---|---|---|
| Team membership | Current owner | Adds manager/staff access, no ownership change |
| Voluntary transfer | Current owner | Moves ownership to a new phone after OTP + cooling |
| Dispute | Anyone else | Current owner is notified and must respond, or an admin decides |

None of these can run through the normal claim endpoint, which rejects claimed listings with `409 ALREADY_CLAIMED` and a `next: 'DISPUTE'` hint.

---

## Team membership

### Model

`src/Modal/Salon/SalonMember.js`

```js
salon_id, user_id
role: 'OWNER' | 'MANAGER' | 'STAFF'
is_primary: Boolean
status: 'ACTIVE' | 'REVOKED' | 'PENDING_INVITE'
active: Boolean
added_by, revoked_at
```

Indexes:

```js
{ salon_id: 1, user_id: 1 } unique where { active: true }
{ salon_id: 1 } unique where { role: 'OWNER', is_primary: true, active: true }
{ user_id: 1, active: 1 }
{ salon_id: 1, role: 1, active: 1 }
```

`Salon.owner_id` is still the single authoritative owner. `SalonMember` is the authorization table for the rest of the team.

### API

| Method | Path | Purpose |
|---|---|---|
| `GET` | `/api/v1/salon/team` | List active members |
| `POST` | `/api/v1/salon/team` | Add a manager or staff member by phone |
| `PATCH` | `/api/v1/salon/team/:userId` | Change role |
| `DELETE` | `/api/v1/salon/team/:userId` | Revoke membership |

Adding a phone that has no account creates an imported placeholder and a `PENDING_INVITE` membership. The person can later register with the same phone.

The primary owner cannot be revoked; ownership must be transferred first.

---

## Voluntary transfer

### Flow

```
POST /salon/transfer { salonId, newPhone, name?, email? }
  -> owner-only
  -> reject if a claim/transfer is already active
  -> create SalonClaim { claim_type: 'TRANSFER', transfer_from_user_id }
  -> send OTP to newPhone
  -> return claimId + claimToken

POST /salon/claim/verify-otp { claimId, claimToken, otp, password? }
  -> same OTP checks as a normal claim
  -> account activated if needed
  -> status = COOLING, cooling_until = now + 2 days
  -> old owner keeps access during cooling

Cron every 10 minutes
  -> complete transfers whose cooling_until has passed
  -> grantOwnership(reason: 'VOLUNTARY_TRANSFER', allowClaimed: true)
  -> old owner sessions invalidated, both sides notified
```

### Why a cooling period

Ownership transfer is the highest-risk action in the product. A two-day window lets the old owner cancel a transfer they did not intend, for example after a stolen phone or a mistaken OTP.

### API

| Method | Path | Purpose |
|---|---|---|
| `POST` | `/api/v1/salon/transfer` | Start transfer |
| `POST` | `/api/v1/salon/transfer/resend` | Resend transfer OTP |
| `POST` | `/api/v1/salon/transfer/cancel` | Cancel before cooling ends |
| `GET` | `/api/v1/salon/transfer?salonId=...` | Transfer history |

The verification step reuses `POST /api/v1/salon/claim/verify-otp`; the response is `202 { cooling: true, coolingUntil }`.

---

## Disputes

### Model

`src/Modal/Salon/Dispute.js`

```js
salon_id, current_owner_id, claimant_id, claim_id
status: OPEN | OWNER_NOTIFIED | AWAITING_RESPONSES | UNDER_REVIEW
      | RESOLVED | WITHDRAWN | EXPIRED
open: Boolean                         // unique partial index: one live dispute per salon
reason_code: I_AM_OWNER | OWNER_SOLD | PARTNER | FORMER_EMPLOYEE_CLAIMING | FRAUD | OTHER
claimant_statement, owner_statement
owner_response: PENDING | CONTEST | ACCEPT | CO_OWNER | NO_RESPONSE
owner_response_due: Date              // 3 days
evidence: [{ submitted_by, party, doc_type, file_url, file_hash, note }]
resolution: OWNER_RETAINED | OWNERSHIP_TRANSFERRED | CO_OWNERSHIP | REJECTED_AS_ABUSE
resolved_by, resolved_at
```

Opening a dispute sets `Salon.dispute_frozen = true`. Sensitive edits should check this flag; the ownership path does.

### Flow

```
POST /salon/disputes
  -> listing must be claimed
  -> claimant must not be the owner
  -> one live dispute per salon
  -> notify owner, set owner_response_due = now + 3 days

Owner response
  -> CONTEST   -> UNDER_REVIEW, admin decides
  -> ACCEPT    -> ownership transferred immediately
  -> CO_OWNER  -> claimant added as non-primary OWNER member

Admin decision
  -> OWNER_RETAINED
  -> OWNERSHIP_TRANSFERRED
  -> CO_OWNERSHIP
  -> REJECTED_AS_ABUSE (adds a HIGH fraud flag)
```

If the owner does not respond within 3 days, the hourly sweep sets `owner_response = NO_RESPONSE` and escalates to `UNDER_REVIEW`.

### API

| Method | Path | Who |
|---|---|---|
| `POST` | `/api/v1/salon/disputes` | Any logged-in non-owner |
| `GET` | `/api/v1/salon/disputes?salonId=...` | Owner or claimant |
| `GET` | `/api/v1/salon/disputes/:disputeId` | Owner, claimant or admin |
| `POST` | `/api/v1/salon/disputes/:disputeId/respond` | Current owner |
| `POST` | `/api/v1/salon/disputes/:disputeId/withdraw` | Claimant |
| `GET` | `/api/v1/admin/disputes` | Admin |
| `POST` | `/api/v1/admin/disputes/:disputeId/resolve` | Admin |

---

## Ownership history and audit

Every ownership change writes two records:

1. `OwnershipHistory` — readable timeline: from, to, reason, claim/dispute, decided by.
2. `AuditLog` — append-only action record with actor, IP and metadata.

Both are written by `grantOwnership` in `src/services/ownershipService.js`, so no path can change ownership without leaving a trace.

Reasons:

```
CLAIM_APPROVED | DISPUTE_TRANSFER | VOLUNTARY_TRANSFER
ADMIN_OVERRIDE | SALE | RELEASE
```

---

## Session invalidation

`grantOwnership` and `releaseSalon` call `invalidateSessions(previousOwner)`, which removes `access_token` and `refresh_token` from the old owner's user document.

This is intentionally aggressive: a transfer that leaves the old owner logged in is a security hole, even if the JWT itself has not expired.

---

## Notifications

| Event | Recipient |
|---|---|
| Claim started | Claimant |
| Documents required | Claimant |
| Claim approved | New owner |
| Claim rejected | Claimant |
| Dispute opened | Current owner |
| Dispute resolved | Both parties |
| Ownership transferred | Old owner |
| Team invite | Invitee |

Notifications are best-effort: a failure never rolls back ownership.

---

## Files

| File | Role |
|---|---|
| `src/Modal/Salon/SalonMember.js` | Team table |
| `src/Modal/Salon/Dispute.js` | Dispute table |
| `src/Modal/Salon/OwnershipHistory.js` | Ownership timeline |
| `src/Modal/Audit/AuditLog.js` | Audit trail |
| `src/services/ownershipService.js` | `grantOwnership`, `releaseSalon`, members |
| `src/services/transferService.js` | Voluntary transfer + cooling cron |
| `src/services/disputeService.js` | Disputes + response sweep |
| `src/Controller/Salon/teamController.js` | Team API |
| `src/Controller/Salon/transferController.js` | Transfer API |
| `src/Controller/Salon/disputeController.js` | Dispute API |

---

## Test checklist

- [ ] Owner adds a manager by phone.
- [ ] Manager can read the team; staff cannot add members.
- [ ] Primary owner cannot be revoked.
- [ ] Transfer OTP to a new phone → `COOLING`.
- [ ] Owner cancels during cooling → claim `CANCELLED`.
- [ ] Cooling ends → ownership moves, old sessions invalidated.
- [ ] Non-owner opens a dispute → owner notified.
- [ ] Owner `CONTEST` → `UNDER_REVIEW`.
- [ ] Owner `ACCEPT` → ownership moves immediately.
- [ ] Owner `CO_OWNER` → claimant becomes a non-primary owner.
- [ ] No response after 3 days → escalated.
- [ ] Two disputes for one salon → second gets `409`.
- [ ] Every ownership change has one `OwnershipHistory` row.
