# Phase 2 — Document Review and Trust Scoring

**Status:** Implemented
**Scope:** What happens after the phone is verified but the claim is not trusted enough to auto-approve.

---

## Why

An OTP proves control of the phone number on the listing. It does not prove that the person is the owner. Listings imported from CSV may have a receptionist's number, an old number, or a number that was never verified.

Phase 2 adds a small, explainable trust score and a document review queue. Clean, owner-sourced, old listings still auto-approve. Everything else goes to a human.

---

## Trust score

`src/services/trustService.js`

| Signal | Points |
|---|---|
| Phone proven by OTP | +10 |
| Phone source `OWNER` or `FIELD_AGENT` | +40 |
| Phone source `CUSTOMER` | +25 |
| Phone source `IMPORT` | +10 |
| Phone updated less than 6 months ago | +15 |
| Phone updated 6–18 months ago | +8 |
| Claimant account older than 7 days | +5 |
| No rejected claims in 90 days | +10 |
| Each rejected claim in 90 days | −10 (max −30) |
| More than 5 claims in 24 hours | −30 |
| Listing marked high value | −20 |

The score is clamped to 0–100.

| Score | Path | Required documents |
|---|---|---|
| ≥ 70 | `AUTO` | 0 |
| 40–69 | `DOCS_1` | 1 |
| < 40 | `DOCS_2` | 2 |

The breakdown is stored on the claim as `trust_breakdown`, so a reviewer can see exactly why a claim was escalated.

---

## Flow

```
verify-otp
  -> phone verified
  -> account created or activated (password set)
  -> trust score computed
  -> AUTO: grant ownership immediately
  -> DOCS_1 / DOCS_2:
       claim.status = DOCS_REQUIRED
       claim.required_docs = 1 or 2
       claim.claimant_id = user
       response 202 { requiresDocuments: true, claimToken }
```

The claim stays `active: true`, so the listing remains reserved for that claimant while documents are reviewed. The whole-claim expiry (7 days) still applies.

```
POST /claim/documents
  -> upload files to Cloudinary (folder: salon-claims)
  -> SHA-256 each file
  -> duplicate hash check across claims
  -> append documents
  -> status = UNDER_REVIEW
```

```
Admin review
  -> APPROVE   -> grant ownership, status APPROVED, active false
  -> REJECT    -> status REJECTED, active false, listing released
  -> MORE_INFO -> status MORE_INFO_NEEDED, claimant can upload again
```

---

## Data model

### Claim documents

```js
documents: [{
  doc_type: String,        // GST, UDYAM, LICENSE, OWNER_ID, OTHER
  file_url: String,
  file_hash: String,       // SHA-256
  status: 'PENDING' | 'APPROVED' | 'REJECTED',
  reviewer_note: String,
  uploaded_at: Date,
}]
required_docs: Number
reviewed_by: ObjectId
reviewed_at: Date
rejection_reason: String
reviewer_note: String
claimant_statement: String
```

### Supporting collections

| Collection | Purpose |
|---|---|
| `AuditLog` | Append-only record of every review action |
| `FraudFlag` | Duplicate document hashes and claim velocity |

---

## API

### `POST /api/v1/salon/claim/documents`

`multipart/form-data`

| Field | Type | Notes |
|---|---|---|
| `documents` | file[] | Up to 5 files, 5 MB each |
| `claimId` | string | Required |
| `claimToken` | string | Required when the claim has one |
| `note` | string | Optional claimant statement |
| `doc_type` | string | Applied to all files in the request |

Response:

```json
{
  "success": true,
  "data": {
    "claimId": "66a...",
    "status": "UNDER_REVIEW",
    "documents": 2,
    "submitted_at": "2026-11-28T10:00:00.000Z"
  }
}
```

### `GET /api/v1/admin/claims?status=UNDER_REVIEW`

Admin only. Returns populated salon and claimant summaries, paginated.

### `GET /api/v1/admin/claims/:claimId`

Full claim, salon, claimant, documents and trust breakdown.

### `POST /api/v1/admin/claims/:claimId/review`

```json
{ "decision": "APPROVE" | "REJECT" | "MORE_INFO", "reason": "optional" }
```

| Decision | Effect |
|---|---|
| `APPROVE` | `grantOwnership`, claim `APPROVED`, listing `VERIFIED` |
| `REJECT` | Claim `REJECTED`, listing released, claimant notified |
| `MORE_INFO` | Claim `MORE_INFO_NEEDED`, claimant notified to upload again |

---

## Fraud checks

`src/services/fraudService.js`

- **Duplicate document hash** — the same file used in another claim raises a `HIGH` flag on the document hash and the user.
- **Claim velocity** — more than 5 claims per user per day, or 20 per IP per day, raises a `MEDIUM` flag.
- Flags are visible to admins and can be cleared after review.

---

## Reviewer checklist

- [ ] Document name matches the business name or owner name.
- [ ] Address on the document matches the listing address.
- [ ] Phone on the document matches the listing phone, or the claimant explains the difference.
- [ ] Document hash is not reused from another claim.
- [ ] Trust breakdown makes sense for the listing source.
- [ ] For `MORE_INFO`, the request names exactly what is missing.

---

## Files

| File | Role |
|---|---|
| `src/services/trustService.js` | Score and path |
| `src/services/fraudService.js` | Duplicate docs, velocity, flags |
| `src/Controller/Salon/claimController.js` | Document upload |
| `src/Controller/Salon/claimReviewController.js` | Admin queue and decisions |
| `src/Route/Salon/claimReviewRoutes.js` | Admin routes |
| `src/Modal/Audit/AuditLog.js` | Audit trail |
| `src/Modal/Fraud/FraudFlag.js` | Fraud flags |

---

## Operational notes

- Cloudinary is already configured; documents use the `salon-claims` folder.
- The duplicate-hash check is a `findOne` on `documents.file_hash`. Add an index if the claims collection grows large.
- Reviewers should be `admin` or `superadmin`; the route enforces this with `authorizeDomain`.
- A claim in `DOCS_REQUIRED` keeps the listing locked. If the claimant disappears, the 7-day expiry releases it.
