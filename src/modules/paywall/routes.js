import express from 'express';
import { getPrice, unlockResource, listEntitlements } from './controller.js';
import { authenticate } from '../../core/auth.js';
import { rateLimiter } from '../../Middlewares/rateLimit.js';

const router = express.Router();

// All paywall routes require authentication
router.use(authenticate);
router.use(rateLimiter({ windowMs: 60 * 1000, max: 50 })); // 50 requests per minute

router.get('/price', getPrice);
router.post('/unlock', unlockResource);
router.get('/entitlements', listEntitlements);

export default router;