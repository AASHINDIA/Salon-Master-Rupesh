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
  max: 100, // 100 requests per minute per wallet (higher for testing)
  keyGenerator: (req) => req.user?.id || req.ip,
});