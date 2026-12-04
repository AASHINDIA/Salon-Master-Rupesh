import jwt from 'jsonwebtoken';
import User from '../Modal/Users/User.js';
import { config } from '../Config/index.js';
import { logger } from './logger.js';
import { AppError } from './errorHandler.js';

// Paths that don't require authentication
const PUBLIC_PATHS = [
  '/healthz',
  '/api/docs',
];

export const authenticate = (req, res, next) => {
  // Skip authentication for public paths
  if (PUBLIC_PATHS.some((path) => req.path.startsWith(path))) {
    return next();
  }

  const authHeader = req.headers.authorization;
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    logger.warn({ requestId: req.id }, 'Authentication failed: missing bearer token');
    return next(new AppError(401, 'Unauthorized'));
  }

  try {
    const token = authHeader.slice('Bearer '.length).trim();
    req.user = jwt.verify(token, config.jwt.secret);
    return next();
  } catch (error) {
    logger.warn({ err: error, requestId: req.id }, 'Authentication failed: invalid or expired token');
    return next(new AppError(401, 'Unauthorized'));
  }
};

export const authorizeRole = (roles) => async (req, res, next) => {
  try {
    const allowed = roles.map((role) => String(role).toLowerCase());
    let rawRole = String(req.user?.role || req.user?.domain_type || '').toLowerCase();

    // Older tokens may only carry `id`. Resolve the role from the user record
    // so valid admin/superadmin sessions are not rejected.
    if (!rawRole && req.user?.id) {
      const user = await User.findById(req.user.id).select('domain_type');
      rawRole = String(user?.domain_type || '').toLowerCase();
    }

    // `superadmin` is a superset of `admin` for admin operations.
    const normalizedRole = rawRole === 'superadmin' ? 'admin' : rawRole;

    if (!req.user || !allowed.includes(normalizedRole)) {
      logger.warn({ user: req.user, requestId: req.id }, 'Authorization failed');
      return res.status(403).json({ success: false, error: { code: 403, message: 'Forbidden' } });
    }
    return next();
  } catch (error) {
    logger.warn({ err: error, requestId: req.id }, 'Authorization error');
    return res.status(401).json({ success: false, error: { code: 401, message: 'Unauthorized' } });
  }
};
