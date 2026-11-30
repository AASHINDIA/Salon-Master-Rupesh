# Phase 0 — Security Hotfix

**Status:** Implemented
**Scope:** The claim endpoints that already existed, hardened before adding new features.

---

## Why this phase existed

The original claim flow could be taken over by anyone who knew a salon id or phone number:

| Problem | Impact |
|---|---|
| OTP generated with `Math.random()` | Predictable codes |
| 4-digit OTP | 10,000 guesses, no meaningful entropy |
| OTP stored in plaintext (`otp_code`) | A database read or backup leak exposes live codes |
| OTP written to logs | Log readers can claim any business |
| No expiry on JWTs | A stolen token worked forever |
| No rate limits | Unlimited OTP sends and guesses |
| No claim expiry | An abandoned claim blocked the listing forever |

Phase 0 fixes these without changing the product flow, so it can ship before any schema or client work.

---

## Changes

### OTP generation

`src/Utils/generateOtp.js`

- Uses `crypto.randomInt` instead of `Math.random`.
- Default length is 6 digits.
- The length argument is still supported for legacy callers.

### OTP storage and comparison

`src/services/otpService.js` (new)

- `hashOtp(code)` → HMAC-SHA256 using `OTP_SECRET` (falls back to `JWT_SECRET`).
- `otpMatches(code, hash)` → constant-time `crypto.timingSafeEqual`.
- `maskPhone(phone)` → `********3210`.
- `generateClaimToken()` → 32 random bytes as hex.
- `otpExpiry()` → now + 10 minutes.
- `getClientIp(req)` → respects `trust proxy` and `x-forwarded-for`.

The plaintext OTP is returned only to `sendWhatsAppOtp`; it is never persisted.

### Logging

`src/Utils/whatsapp.js`

- Removed the OTP from success and failure logs.
- Removed the unused `Math.random` helper.
- Logs still include the provider response for debugging, which does not contain the code.

### Token lifetime

`src/Modal/Users/User.js`

```js
jwt.sign(payload, process.env.JWT_SECRET, {
    expiresIn: process.env.JWT_EXPIRES_IN || '7d',
});
```

Refresh tokens use `JWT_REFRESH_EXPIRES_IN || '30d'`.

> Deploying this logs out every existing session once, because old tokens have no `exp` claim. Schedule it for a low-traffic window.

### Rate limits

`src/Route/Salon/salonRoutes.js`

| Route | Limit |
|---|---|
| `POST /salon/claim/send-otp` | 10 / 15 min / IP |
| `POST /salon/claim/resend-otp` | 10 / 15 min / IP |
| `POST /salon/claim/verify-otp` | 30 / 15 min / IP |
| `POST /salon/claim/documents` | 30 / 15 min / IP |
| `POST /salon/claim/cancel` | 30 / 15 min / IP |

The service adds per-phone and per-IP send counters on top of the route limit.

### Optional authentication

`src/Middlewares/authMiddleware/auth.js`

`optionalAuth` attaches `req.user` when a valid Bearer token is present and never rejects. It is used on claim routes so a logged-in claimant is bound to the claim, while anonymous claims still work.

`authMiddleware1` was intentionally left untouched.

---

## Files touched

| File | Change |
|---|---|
| `src/Utils/generateOtp.js` | Crypto RNG, 6 digits |
| `src/Utils/whatsapp.js` | No OTP logging |
| `src/services/otpService.js` | New crypto/policy helpers |
| `src/Modal/Users/User.js` | JWT expiry |
| `src/Middlewares/authMiddleware/auth.js` | `optionalAuth` |
| `src/Route/Salon/salonRoutes.js` | Route rate limits |

---

## Verification

- `node --check` on every modified file.
- Smoke test: `generateOTP()` matches `/^\d{6}$/`, hash comparison accepts the right code and rejects the wrong one, masking works.
- No OTP appears in `SalonClaim` documents or logs.

---

## Rollout notes

1. Set `OTP_SECRET` to a stable random value. Rotating it invalidates in-flight OTPs only.
2. Set `JWT_EXPIRES_IN` and `JWT_REFRESH_EXPIRES_IN`.
3. Deploy during a quiet window because all sessions expire.
4. No migration is required for Phase 0.

---

## Known limits

- Rate limits are in-process. Multiple instances need a shared store (see Phase 4).
- The route limiter keys on IP only; the service adds phone-level limits.
