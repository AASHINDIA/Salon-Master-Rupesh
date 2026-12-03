import { hasAccess, resolvePrice, unlock } from '../../services/paywallService.js';
import { Entitlement } from '../../models/index.js';
import { AppError } from '../../core/errorHandler.js';

/**
 * GET /api/v1/paywall/price?resourceType=JOB_APPLICATION_CONTACT&resourceId=123
 * Returns the price in paise for the given resource.
 */
export const getPrice = async (req, res) => {
  try {
    const { resourceType, resourceId } = req.query;
    if (!resourceType || !resourceId) {
      return res.status(400).json({
        success: false,
        error: { code: 400, message: 'resourceType and resourceId are required' },
      });
    }

    const pricePaise = await resolvePrice({ resourceType, resourceId });
    return res.json({ success: true, data: { resourceType, resourceId, price_paise: pricePaise } });
  } catch (error) {
    return res.status(500).json({ success: false, error: { code: 500, message: error.message } });
  }
};

/**
 * POST /api/v1/paywall/unlock
 * Body: { resourceType, resourceId }
 * Debits the user's wallet and creates an entitlement atomically.
 */
export const unlockResource = async (req, res) => {
  try {
    const { resourceType, resourceId } = req.body;
    const ownerId = req.user._id; // authenticated user

    if (!resourceType || !resourceId) {
      return res.status(400).json({
        success: false,
        error: { code: 400, message: 'resourceType and resourceId are required' },
      });
    }

    // Check if already unlocked (optional – unlock() will be idempotent via Entitlement unique index)
    const existing = await hasAccess(ownerId, resourceType, resourceId);
    if (existing) {
      return res.status(409).json({
        success: false,
        error: { code: 409, message: 'Resource already unlocked' },
      });
    }

    const result = await unlock({ ownerId, resourceType, resourceId });
    return res.json({ success: true, data: result });
  } catch (error) {
    if (error instanceof AppError) {
      return res.status(error.statusCode).json({ success: false, error: { code: error.statusCode, message: error.message } });
    }
    return res.status(500).json({ success: false, error: { code: 500, message: error.message } });
  }
};

/**
 * GET /api/v1/paywall/entitlements
 * List current user's entitlements (purchases/unlocks).
 */
export const listEntitlements = async (req, res) => {
  try {
    const ownerId = req.user._id;
    const { resourceType, status = 'ACTIVE', page = 1, limit = 20 } = req.query;
    const skip = (parseInt(page) - 1) * parseInt(limit);

    const filter = { owner_id: ownerId };
    if (resourceType) filter.resource_type = resourceType;
    if (status) filter.status = status;

    const [items, total] = await Promise.all([
      Entitlement.find(filter).sort({ createdAt: -1 }).skip(skip).limit(parseInt(limit)).lean(),
      Entitlement.countDocuments(filter),
    ]);

    return res.json({
      success: true,
      data: {
        items,
        pagination: { page: parseInt(page), limit: parseInt(limit), total, pages: Math.ceil(total / parseInt(limit)) },
      },
    });
  } catch (error) {
    return res.status(500).json({ success: false, error: { code: 500, message: error.message } });
  }
};