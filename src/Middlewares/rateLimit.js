import crypto from 'crypto';
import rateLimit from 'express-rate-limit';

export const rateLimiter = (options = {}) => {
  return rateLimit({
    windowMs: options.windowMs || 15 * 60 * 1000, // 15 minutes
    max: options.max || 100, // limit each IP to 100 requests per windowMs
    message: { success: false, error: { code: 429, message: 'Too many requests' } },
    standardHeaders: true,
    legacyHeaders: false,
    keyGenerator: (req) => req.ip,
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