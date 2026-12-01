import jwt from 'jsonwebtoken';
import { config } from '../Config/index.js';
import { logger } from './logger.js';

// Paths that don't require authentication
const PUBLIC_PATHS = [
  '/healthz',
  '/api/docs',
];

export const authenticate = (req, res, next) => {
  // Skip authentication for public paths
  if (PUBLIC_PATHS.some(path => req.path.startsWith(path))) {
    return next();
  }
  
  try {
    const authHeader = req.headers.authorization;
    if (!authHeader) {
      throw new Error('No authentication token');
    }

    const token = authHeader.split(' ')[1];
    const payload = jwt.verify(token, config.jwt.secret);
    req.user = payload;
    next();
  } catch (error) {
    logger.error({ error, requestId: req.id }, 'Authentication failed');
    next(new Error('Unauthorized'));
  }
};

export const authorizeRole = (roles) => (req, res, next) => {
  if (!req.user || !roles.includes(req.user.role)) {
    logger.warn({ user: req.user, requestId: req.id }, 'Authorization failed');
    return res.status(403).json({ success: false, error: { code: 403, message: 'Forbidden' } });
  }
  next();
};