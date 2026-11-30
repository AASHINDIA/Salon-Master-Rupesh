# Claim Your Business — Documentation

This folder contains the phase-by-phase implementation record for the SalonMaster ownership and claim system.

| Document | Covers |
|---|---|
| [PHASE_0_SECURITY.md](./PHASE_0_SECURITY.md) | OTP crypto, hashing, logging, JWT expiry, rate limits |
| [PHASE_1_CLAIM_CORE.md](./PHASE_1_CLAIM_CORE.md) | Ownership model, claim schema, service, atomicity, migration |
| [PHASE_2_DOCUMENT_REVIEW.md](./PHASE_2_DOCUMENT_REVIEW.md) | Trust score, document upload, admin review queue |
| [PHASE_3_DISPUTES_TRANSFER.md](./PHASE_3_DISPUTES_TRANSFER.md) | Team members, voluntary transfer, disputes, audit |
| [PHASE_4_SCALE.md](./PHASE_4_SCALE.md) | Field verification, high-value, merge, fraud flags, scale notes |

The root [CLAIM_SYSTEM.md](../CLAIM_SYSTEM.md) is the one-page summary and API index.

---

## Reading order

1. Start with `PHASE_1_CLAIM_CORE.md` to understand the data model and the OTP flow.
2. Read `PHASE_2_DOCUMENT_REVIEW.md` if you are working on the review UI or trust scoring.
3. Read `PHASE_3_DISPUTES_TRANSFER.md` before touching ownership, team or disputes.
4. Read `PHASE_4_SCALE.md` before deploying more than one API instance.

---

## Status

All five phases are implemented in code. Each phase document lists what is implemented and what remains future work.

The system is intentionally built on the existing Express + MongoDB stack:

- no Redis
- no PostgreSQL
- no separate claim microservice
- no new third-party service beyond Cloudinary, which was already in use
