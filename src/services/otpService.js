import crypto from 'crypto';

/**
 * OTP policy and crypto helpers.
 *
 * Design rules:
 *  - 6 digits, generated with crypto.randomInt (never Math.random).
 *  - Stored as an HMAC-SHA256 digest, never in plaintext.
 *  - Compared with timingSafeEqual.
 *  - 10 minute TTL, 5 attempts, 3 resends, 60 second cooldown.
 *  - OTP abuse protection: at most 4 sends / 5 minutes per phone, and a
 *    backstop of 25 distinct phones / 5 minutes per IP. Crossing either limit
 *    blocks OTP sending for that key with escalating durations
 *    (15 minutes -> 1 hour -> 24 hours), auto-lifting when it expires.
 */
export const OTP_POLICY = Object.freeze({
    length: 6,
    ttlMinutes: 10,
    maxAttempts: 5,
    maxResends: 5,         // Increased from 3 to allow more resends
    resendCooldownMs: 30 * 1000,  // Reduced from 60s to 30s cooldown
    sendPerPhonePerHour: 10,      // Increased from 5 to allow more public claims
    sendPerIpPerHour: 50,         // Increased from 20 for higher traffic
    otpWindowMs: 5 * 60 * 1000,   // 5 minute counting window
    maxOtpPerPhonePerWindow: 4,   // Hard limit per phone/account
    maxOtpPerIpPerWindow: 25,     // Backstop: distinct phones per IP (shared NAT safe)
    otpBlockDurationsMs: Object.freeze([
        15 * 60 * 1000,           // 1st offence: 15 minutes
        60 * 60 * 1000,           // 2nd offence: 1 hour
        24 * 60 * 60 * 1000,      // 3rd+ offence: 24 hours
    ]),
    otpBlockResetMs: 24 * 60 * 60 * 1000, // Offence history resets after 24h clean
});

const OTP_SECRET =
    process.env.OTP_SECRET ||
    process.env.JWT_SECRET ||
    'salonmaster-otp-secret-change-me';

export const generateNumericOtp = (length = OTP_POLICY.length) => {
    let otp = '';
    for (let i = 0; i < length; i += 1) {
        otp += crypto.randomInt(0, 10).toString();
    }
    return otp;
};

export const hashOtp = (otp) =>
    crypto.createHmac('sha256', OTP_SECRET).update(String(otp)).digest('hex');

export const otpMatches = (otp, storedHash) => {
    if (!otp || !storedHash) return false;
    const provided = Buffer.from(hashOtp(otp), 'hex');
    const stored = Buffer.from(String(storedHash), 'hex');
    if (provided.length !== stored.length) return false;
    return crypto.timingSafeEqual(provided, stored);
};

/**
 * Constant-time comparison for opaque tokens (claim_token).
 */
export const safeEqual = (a, b) => {
    if (typeof a !== 'string' || typeof b !== 'string' || !a || !b) return false;
    const left = Buffer.from(a);
    const right = Buffer.from(b);
    if (left.length !== right.length) return false;
    return crypto.timingSafeEqual(left, right);
};

export const generateClaimToken = () => crypto.randomBytes(24).toString('hex');

export const maskPhone = (number) => {
    const digits = String(number || '').replace(/\D/g, '');
    if (!digits) return '';
    if (digits.length <= 4) return '*'.repeat(digits.length);
    return '*'.repeat(digits.length - 4) + digits.slice(-4);
};

export const otpExpiry = (minutes = OTP_POLICY.ttlMinutes) =>
    new Date(Date.now() + minutes * 60 * 1000);

/**
 * Best-effort client IP. `trust proxy` is enabled in app.js, so req.ip is the
 * forwarded address when present.
 */
export const getClientIp = (req) => {
    const forwarded = req?.headers?.['x-forwarded-for'];
    if (typeof forwarded === 'string' && forwarded.length) {
        return forwarded.split(',')[0].trim();
    }
    return req?.ip || req?.socket?.remoteAddress || null;
};
