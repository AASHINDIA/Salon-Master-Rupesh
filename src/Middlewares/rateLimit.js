import crypto from 'crypto';
import rateLimit from 'express-rate-limit';
import { clientIpKey } from '../Utils/clientIp.js';

export const rateLimiter = (options = {}) => {
  return rateLimit({
    windowMs: options.windowMs || 15 * 60 * 1000, // 15 minutes
    max: options.max || 100, // limit each IP to 100 requests per windowMs
    message: { success: false, error: { code: 429, message: 'Too many requests' } },
    standardHeaders: true,
    legacyHeaders: false,
    keyGenerator: clientIpKey,
    ...options,
  });
};

export const walletRateLimiter = rateLimiter({
  windowMs: 60 * 1000, // 1 minute
  max: 100, // 100 requests per minute per wallet/token
  // The limiter runs before route-level auth, so prefer the bearer token as a
  // stable per-user key and fall back to IP for unauthenticated callers.
  // Hash the token so raw credentials are never used/stored as a bucket key.
  keyGenerator: (req) => {
    if (req.user?.id) return `user:${req.user.id}`;
    const auth = req.headers.authorization;
    if (auth) {
      return `token:${crypto.createHash('sha256').update(auth).digest('hex').slice(0, 32)}`;
    }
    return `ip:${req.ip}`;
  },
});

const otpBlockedHandler = (windowMs) => (req, res) => {
  const retryAfter = Math.max(1, Math.ceil(windowMs / 1000));
  res.set('Retry-After', String(retryAfter));
  res.status(429).json({
    success: false,
    code: 'OTP_RATE_LIMITED',
    message: 'Too many OTP requests. Please try again later.',
    error: { code: 429, message: 'Too many OTP requests. Please try again later.' },
  });
};

/**
 * Loose per-IP backstop for OTP-send endpoints (60 requests / 5 min).
 * The precise per-phone limit (4 / 5 min) and the distinct-phone IP limit
 * (25 / 5 min) live in services/otpRateLimit.js. This only stops raw floods
 * before they reach the database and is generous enough for shared NATs.
 */
export const otpSendLimiter = rateLimit({
  windowMs: 5 * 60 * 1000,
  max: 60,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: clientIpKey,
  handler: otpBlockedHandler(5 * 60 * 1000),
});

/**
 * Generous limiter for auth endpoints (login / verify / reset). Kept high
 * (200 / 15 min per IP) so shared offices and carrier NATs are not affected.
 */
export const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 200,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: clientIpKey,
  handler: (req, res) => {
    res.set('Retry-After', String(15 * 60));
    res.status(429).json({
      success: false,
      message: 'Too many requests. Please try again later.',
      error: { code: 429, message: 'Too many requests. Please try again later.' },
    });
  },
});

/**
 * Soft slow-down: after `threshold` requests in a window, delay responses
 * progressively (maxDelayMs) instead of immediately rejecting. This absorbs
 * busy-but-legitimate clients and scripted bursts alike.
 */
export const slowDown = (options = {}) => {
  const windowMs = options.windowMs || 60 * 1000;
  const threshold = options.threshold ?? 8;
  const stepMs = options.stepMs ?? 200;
  const maxDelayMs = options.maxDelayMs ?? 1500;
  const buckets = new Map();

  return (req, res, next) => {
    const key = clientIpKey(req);
    const now = Date.now();
    let bucket = buckets.get(key);

    if (!bucket || bucket.resetAt <= now) {
      bucket = { count: 0, resetAt: now + windowMs };
      buckets.set(key, bucket);
      // Bounded memory: never let the map grow without limit.
      if (buckets.size > 50000) buckets.clear();
    }

    bucket.count += 1;
    if (bucket.count <= threshold) return next();

    const delay = Math.min(maxDelayMs, (bucket.count - threshold) * stepMs);
    setTimeout(next, delay);
  };
};
