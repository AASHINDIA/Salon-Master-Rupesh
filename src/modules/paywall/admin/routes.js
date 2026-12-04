import express from 'express';
import { PaywallProduct, Entitlement, Wallet } from '../../../models/index.js';
import MainUser from '../../../Modal/Users/User.js';
import { creditWallet } from '../../wallet/service.js';
import { withTransaction } from '../../../core/transaction.js';
import { v4 as uuidv4 } from 'uuid';
import mongoose from 'mongoose';
import { logger } from '../../../core/logger.js';
import { protect, authorizeDomain } from '../../../Middlewares/authMiddleware/auth.js';

const router = express.Router();

// All admin routes require a valid admin/superadmin token. `protect` loads the
// user document so `req.user.domain_type` is populated for `authorizeDomain`
// (superadmin included) — the same pattern used across the admin API.
router.use(protect, authorizeDomain('admin', 'superadmin'));

const escapeRegex = (value) => String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const parsePaging = (query) => {
  const page = Math.max(Number.parseInt(query.page, 10) || 1, 1);
  const limit = Math.min(Math.max(Number.parseInt(query.limit, 10) || 20, 1), 100);
  return { page, limit, skip: (page - 1) * limit };
};

/* ------------------------------------------------------------------ */
/* Products                                                            */
/* ------------------------------------------------------------------ */

router.get('/products', async (req, res) => {
  try {
    const { page, limit, skip } = parsePaging(req.query);
    const { search, is_active } = req.query;

    const filter = {};
    if (search && String(search).trim()) {
      const regex = { $regex: escapeRegex(String(search).trim()), $options: 'i' };
      filter.$or = [{ code: regex }, { name: regex }];
    }
    if (is_active !== undefined) filter.is_active = is_active === 'true';

    const [products, total] = await Promise.all([
      PaywallProduct.find(filter).sort({ createdAt: -1 }).skip(skip).limit(limit).lean(),
      PaywallProduct.countDocuments(filter),
    ]);

    return res.json({
      success: true,
      total,
      page,
      pages: Math.ceil(total / limit) || 0,
      data: products,
    });
  } catch (error) {
    logger.error({ err: error, requestId: req.id }, 'List paywall products failed');
    return res.status(500).json({ success: false, error: { code: 500, message: 'Internal Server Error' } });
  }
});

router.get('/products/stats', async (req, res) => {
  try {
    const [totalProducts, activeProducts] = await Promise.all([
      PaywallProduct.countDocuments({}),
      PaywallProduct.countDocuments({ is_active: true }),
    ]);
    return res.json({
      success: true,
      data: {
        totalProducts,
        activeProducts,
        inactiveProducts: totalProducts - activeProducts,
      },
    });
  } catch (error) {
    logger.error({ err: error, requestId: req.id }, 'Paywall product stats failed');
    return res.status(500).json({ success: false, error: { code: 500, message: 'Internal Server Error' } });
  }
});

router.get('/products/:code', async (req, res) => {
  try {
    // Admins need to see inactive products too.
    const product = await PaywallProduct.findOne({ code: req.params.code }).lean();
    if (!product) {
      return res.status(404).json({ success: false, error: { code: 404, message: 'Product not found' } });
    }
    return res.json({ success: true, data: product });
  } catch (error) {
    logger.error({ err: error, requestId: req.id }, 'Get paywall product failed');
    return res.status(500).json({ success: false, error: { code: 500, message: 'Internal Server Error' } });
  }
});

router.post('/products', async (req, res) => {
  try {
    const { code, name, description, price_paise, currency, is_active, meta } = req.body;
    if (!code || !name || price_paise === undefined) {
      return res.status(400).json({
        success: false,
        error: { code: 400, message: 'code, name and price_paise are required' },
      });
    }
    if (!Number.isInteger(price_paise) || price_paise < 0) {
      return res.status(400).json({
        success: false,
        error: { code: 400, message: 'price_paise must be a non-negative integer' },
      });
    }

    const codeValue = String(code).trim().toUpperCase();
    const existing = await PaywallProduct.findOne({ code: codeValue });
    if (existing) {
      return res.status(409).json({
        success: false,
        error: { code: 409, message: 'Product code already exists' },
      });
    }

    const product = new PaywallProduct({
      code: codeValue,
      name,
      description,
      price_paise,
      currency: currency || 'INR',
      is_active: is_active ?? true,
      meta: meta || {},
    });

    await product.save();
    return res.status(201).json({ success: true, data: product });
  } catch (error) {
    logger.error({ err: error, requestId: req.id }, 'Create paywall product failed');
    return res.status(500).json({ success: false, error: { code: 500, message: 'Internal Server Error' } });
  }
});

router.put('/products/:code', async (req, res) => {
  try {
    const { code } = req.params;
    const { name, description, price_paise, currency, is_active, meta } = req.body;

    if (price_paise !== undefined && (!Number.isInteger(price_paise) || price_paise < 0)) {
      return res.status(400).json({
        success: false,
        error: { code: 400, message: 'price_paise must be a non-negative integer' },
      });
    }

    const update = {};
    if (name !== undefined) update.name = name;
    if (description !== undefined) update.description = description;
    if (price_paise !== undefined) update.price_paise = price_paise;
    if (currency !== undefined) update.currency = currency;
    if (is_active !== undefined) update.is_active = is_active;
    if (meta !== undefined) update.meta = meta;

    if (Object.keys(update).length === 0) {
      return res.status(400).json({
        success: false,
        error: { code: 400, message: 'No fields provided to update' },
      });
    }

    const product = await PaywallProduct.findOneAndUpdate(
      { code },
      { $set: update },
      { new: true, runValidators: true }
    ).lean();

    if (!product) {
      return res.status(404).json({ success: false, error: { code: 404, message: 'Product not found' } });
    }

    return res.json({ success: true, data: product });
  } catch (error) {
    logger.error({ err: error, requestId: req.id }, 'Update paywall product failed');
    return res.status(500).json({ success: false, error: { code: 500, message: 'Internal Server Error' } });
  }
});

router.delete('/products/:code', async (req, res) => {
  try {
    const { code } = req.params;
    const product = await PaywallProduct.findOneAndDelete({ code });
    if (!product) {
      return res.status(404).json({ success: false, error: { code: 404, message: 'Product not found' } });
    }
    return res.json({ success: true, message: 'Product deleted' });
  } catch (error) {
    logger.error({ err: error, requestId: req.id }, 'Delete paywall product failed');
    return res.status(500).json({ success: false, error: { code: 500, message: 'Internal Server Error' } });
  }
});

/* ------------------------------------------------------------------ */
/* Entitlements (who unlocked what)                                    */
/* ------------------------------------------------------------------ */

router.get('/entitlements', async (req, res) => {
  try {
    const { page, limit, skip } = parsePaging(req.query);
    const { resourceType, status, search } = req.query;

    const filter = {};
    if (resourceType) filter.resource_type = resourceType;
    if (status) filter.status = status;

    if (search && String(search).trim()) {
      const owners = await MainUser.find({
        $or: [
          { name: { $regex: escapeRegex(String(search).trim()), $options: 'i' } },
          { email: { $regex: escapeRegex(String(search).trim()), $options: 'i' } },
        ],
      })
        .select('_id')
        .limit(500)
        .lean();
      filter.owner_id = { $in: owners.map((o) => o._id) };
    }

    const [items, total] = await Promise.all([
      Entitlement.find(filter).sort({ createdAt: -1 }).skip(skip).limit(limit).lean(),
      Entitlement.countDocuments(filter),
    ]);

    const owners = await MainUser.find({ _id: { $in: items.map((i) => i.owner_id) } })
      .select('name email whatsapp_number')
      .lean();
    const ownerMap = new Map(owners.map((o) => [String(o._id), o]));

    const data = items.map((item) => {
      const owner = ownerMap.get(String(item.owner_id));
      return {
        ...item,
        owner_name: owner?.name || 'Unknown User',
        owner_email: owner?.email || '',
        owner_phone: owner?.whatsapp_number || '',
      };
    });

    return res.json({
      success: true,
      total,
      page,
      pages: Math.ceil(total / limit) || 0,
      data,
    });
  } catch (error) {
    logger.error({ err: error, requestId: req.id }, 'List entitlements failed');
    return res.status(500).json({ success: false, error: { code: 500, message: 'Internal Server Error' } });
  }
});

/**
 * POST /api/v1/admin/paywall/entitlements/:id/revoke
 * Body: { refund?: boolean, reason?: string }
 * Revokes access. Optionally refunds the wallet (only for WALLET-granted paid
 * unlocks) atomically with the status change.
 */
router.post('/entitlements/:id/revoke', async (req, res) => {
  try {
    const { id } = req.params;
    if (!mongoose.isValidObjectId(id)) {
      return res.status(400).json({ success: false, error: { code: 400, message: 'Invalid entitlement id' } });
    }

    const { refund = false, reason } = req.body || {};
    const entitlement = await Entitlement.findById(id);
    if (!entitlement) {
      return res.status(404).json({ success: false, error: { code: 404, message: 'Entitlement not found' } });
    }
    if (entitlement.status === 'REVOKED') {
      return res.status(409).json({ success: false, error: { code: 409, message: 'Entitlement already revoked' } });
    }

    const shouldRefund =
      Boolean(refund) && entitlement.granted_via === 'WALLET' && Number(entitlement.price_paise) > 0;

    let refundTxn = null;

    const result = await withTransaction(async (session) => {
      entitlement.status = 'REVOKED';
      entitlement.meta = {
        ...(entitlement.meta || {}),
        revoked_at: new Date().toISOString(),
        revoked_by: String(req.user?._id || req.user?.id || 'admin'),
        revoke_reason: reason || null,
        refunded: shouldRefund,
      };
      await entitlement.save({ session });

      if (shouldRefund) {
        const wallet = await Wallet.findOne({ userId: entitlement.owner_id }).session(session);
        if (!wallet) throw new Error('Owner wallet not found for refund');
        const credited = await creditWallet(
          wallet._id,
          Number(entitlement.price_paise),
          uuidv4(),
          session,
          {
            idempotencyKey: `paywall-refund:${entitlement._id}`,
            type: 'REFUND',
            referenceType: 'REFUND',
            referenceId: String(entitlement._id),
            meta: { reason: reason || 'entitlement_revoked' },
          }
        );
        refundTxn = credited.txn;
      }

      return entitlement;
    });

    return res.json({
      success: true,
      data: { entitlement: result, refunded: shouldRefund, refundTxn },
    });
  } catch (error) {
    logger.error({ err: error, requestId: req.id }, 'Revoke entitlement failed');
    const message = error?.message || 'Internal Server Error';
    if (/not found/i.test(message)) {
      return res.status(404).json({ success: false, error: { code: 404, message } });
    }
    if (/not active|frozen/i.test(message)) {
      return res.status(409).json({ success: false, error: { code: 409, message } });
    }
    return res.status(500).json({ success: false, error: { code: 500, message: 'Internal Server Error' } });
  }
});

/**
 * POST /api/v1/admin/paywall/entitlements/:id/restore
 * Re-activates a previously revoked/expired entitlement.
 */
router.post('/entitlements/:id/restore', async (req, res) => {
  try {
    const { id } = req.params;
    if (!mongoose.isValidObjectId(id)) {
      return res.status(400).json({ success: false, error: { code: 400, message: 'Invalid entitlement id' } });
    }

    const entitlement = await Entitlement.findById(id);
    if (!entitlement) {
      return res.status(404).json({ success: false, error: { code: 404, message: 'Entitlement not found' } });
    }
    if (entitlement.status === 'ACTIVE') {
      return res.status(409).json({ success: false, error: { code: 409, message: 'Entitlement already active' } });
    }

    entitlement.status = 'ACTIVE';
    // Clear an expiry that has already lapsed so the restored access is usable.
    if (entitlement.expires_at && new Date(entitlement.expires_at) <= new Date()) {
      entitlement.expires_at = null;
    }
    entitlement.meta = {
      ...(entitlement.meta || {}),
      restored_at: new Date().toISOString(),
      restored_by: String(req.user?._id || req.user?.id || 'admin'),
    };
    await entitlement.save();

    return res.json({ success: true, data: entitlement });
  } catch (error) {
    logger.error({ err: error, requestId: req.id }, 'Restore entitlement failed');
    return res.status(500).json({ success: false, error: { code: 500, message: 'Internal Server Error' } });
  }
});

/* ------------------------------------------------------------------ */
/* Revenue                                                             */
/* ------------------------------------------------------------------ */

// Legacy per-owner rupee map (kept for backward compatibility).
router.get('/revenue', async (req, res) => {
  try {
    const { resourceType } = req.query;
    const match = {};
    if (resourceType) match.resource_type = resourceType;

    const total = await Entitlement.aggregate([
      { $match: match },
      { $group: { _id: '$owner_id', total_paise: { $sum: '$price_paise' } } },
      { $project: { owner_id: 1, total_paise: 1, _id: 0 } },
    ]);

    const revenue = total.reduce((acc, item) => {
      acc[item.owner_id] = Math.round(item.total_paise / 100);
      return acc;
    }, {});

    return res.json({ success: true, data: revenue });
  } catch (error) {
    logger.error({ err: error, requestId: req.id }, 'Revenue failed');
    return res.status(500).json({ success: false, error: { code: 500, message: 'Internal Server Error' } });
  }
});

// Rich revenue breakdown for the admin dashboard.
router.get('/revenue/summary', async (req, res) => {
  try {
    const match = { status: { $in: ['ACTIVE', 'EXPIRED'] } };
    if (req.query.resourceType) match.resource_type = req.query.resourceType;

    const [byResource, totals, topOwners] = await Promise.all([
      Entitlement.aggregate([
        { $match: match },
        {
          $group: {
            _id: '$resource_type',
            total_paise: { $sum: '$price_paise' },
            count: { $sum: 1 },
          },
        },
        { $sort: { total_paise: -1 } },
      ]),
      Entitlement.aggregate([
        { $match: match },
        {
          $group: {
            _id: null,
            total_paise: { $sum: '$price_paise' },
            count: { $sum: 1 },
          },
        },
      ]),
      Entitlement.aggregate([
        { $match: match },
        { $group: { _id: '$owner_id', total_paise: { $sum: '$price_paise' }, count: { $sum: 1 } } },
        { $sort: { total_paise: -1 } },
        { $limit: 20 },
      ]),
    ]);

    const ownerIds = topOwners.map((o) => o._id);
    const owners = await MainUser.find({ _id: { $in: ownerIds } })
      .select('name email')
      .lean();
    const ownerMap = new Map(owners.map((o) => [String(o._id), o]));

    return res.json({
      success: true,
      data: {
        totals: {
          total_paise: totals[0]?.total_paise || 0,
          count: totals[0]?.count || 0,
        },
        byResource: byResource.map((r) => ({
          resource_type: r._id,
          total_paise: r.total_paise,
          count: r.count,
        })),
        topOwners: topOwners.map((o) => ({
          owner_id: o._id,
          owner_name: ownerMap.get(String(o._id))?.name || 'Unknown User',
          owner_email: ownerMap.get(String(o._id))?.email || '',
          total_paise: o.total_paise,
          count: o.count,
        })),
      },
    });
  } catch (error) {
    logger.error({ err: error, requestId: req.id }, 'Revenue summary failed');
    return res.status(500).json({ success: false, error: { code: 500, message: 'Internal Server Error' } });
  }
});

export default router;