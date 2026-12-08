import express from 'express';
import mongoose from 'mongoose';
import Salon from '../../../Modal/Salon/Salon.js';
import { protect, authorizeDomain } from '../../../Middlewares/authMiddleware/auth.js';
import {
  quotaSnapshot,
  getSalonQuota,
  setFreeLimit,
  resetFreeUsed
} from '../../../services/jobPostingQuota.service.js';
import { logger } from '../../../core/logger.js';

const router = express.Router();

// All quota management routes are admin-only.
router.use(protect, authorizeDomain('admin', 'superadmin'));

const parsePaging = (query) => {
  const page = Math.max(Number.parseInt(query.page, 10) || 1, 1);
  const limit = Math.min(Math.max(Number.parseInt(query.limit, 10) || 20, 1), 100);
  return { page, limit, skip: (page - 1) * limit };
};

const escapeRegex = (value) => String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const salonSummary = (salon) => ({
  salon_id: salon._id,
  salon_name: salon.salon_name || '',
  brand_name: salon.brand_name || '',
  contact_number: salon.contact_number || '',
  is_claimed: Boolean(salon.is_claimed),
  area: salon.location || salon.address?.city || '',
  quota: quotaSnapshot(salon.job_posting_quota)
});

/* ------------------------------------------------------------------ */
/* Job posting quota                                                   */
/* ------------------------------------------------------------------ */

// GET /api/v1/admin/jobpost-quotas?search=&page=&limit=
router.get('/', async (req, res) => {
  try {
    const { page, limit, skip } = parsePaging(req.query);
    const { search } = req.query;

    const filter = { is_deleted: { $ne: true } };
    if (search && String(search).trim()) {
      const regex = { $regex: escapeRegex(String(search).trim()), $options: 'i' };
      filter.$or = [
        { salon_name: regex },
        { brand_name: regex },
        { contact_number: regex },
        { location: regex }
      ];
    }

    const [salons, total] = await Promise.all([
      Salon.find(filter)
        .select('salon_name brand_name contact_number is_claimed location address job_posting_quota')
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(limit)
        .lean(),
      Salon.countDocuments(filter)
    ]);

    return res.json({
      success: true,
      total,
      page,
      pages: Math.ceil(total / limit) || 0,
      data: salons.map(salonSummary)
    });
  } catch (error) {
    logger.error({ err: error, requestId: req.id }, 'List job posting quotas failed');
    return res.status(500).json({ success: false, error: { code: 500, message: 'Internal Server Error' } });
  }
});

// GET /api/v1/admin/jobpost-quotas/:salonId
router.get('/:salonId', async (req, res) => {
  try {
    if (!mongoose.isValidObjectId(req.params.salonId)) {
      return res.status(400).json({ success: false, error: { code: 400, message: 'Invalid salon id' } });
    }

    const salon = await Salon.findById(req.params.salonId)
      .select('salon_name brand_name contact_number is_claimed location address job_posting_quota')
      .lean();
    if (!salon) {
      return res.status(404).json({ success: false, error: { code: 404, message: 'Salon not found' } });
    }

    // Resolve the effective quota (applies the lazy monthly reset).
    const quota = await getSalonQuota(salon._id);
    return res.json({ success: true, data: { ...salonSummary(salon), quota } });
  } catch (error) {
    logger.error({ err: error, requestId: req.id }, 'Get job posting quota failed');
    return res.status(500).json({ success: false, error: { code: 500, message: 'Internal Server Error' } });
  }
});

// PATCH /api/v1/admin/jobpost-quotas/:salonId
// Body: { free_limit?: number, reset_used?: boolean }
router.patch('/:salonId', async (req, res) => {
  try {
    const { salonId } = req.params;
    if (!mongoose.isValidObjectId(salonId)) {
      return res.status(400).json({ success: false, error: { code: 400, message: 'Invalid salon id' } });
    }

    const { free_limit, reset_used } = req.body || {};
    if (free_limit === undefined && reset_used === undefined) {
      return res.status(400).json({
        success: false,
        error: { code: 400, message: 'Provide free_limit and/or reset_used' }
      });
    }

    const salon = await Salon.findById(salonId).select('_id').lean();
    if (!salon) {
      return res.status(404).json({ success: false, error: { code: 404, message: 'Salon not found' } });
    }

    if (free_limit !== undefined) await setFreeLimit(salonId, free_limit);
    if (reset_used === true) await resetFreeUsed(salonId);

    const quota = await getSalonQuota(salonId);
    return res.json({ success: true, data: { salon_id: salonId, quota } });
  } catch (error) {
    if (error?.code === 400 || error?.code === 404) {
      return res.status(error.code).json({ success: false, error: { code: error.code, message: error.message } });
    }
    logger.error({ err: error, requestId: req.id }, 'Update job posting quota failed');
    return res.status(500).json({ success: false, error: { code: 500, message: 'Internal Server Error' } });
  }
});

// POST /api/v1/admin/jobpost-quotas/:salonId/reset
router.post('/:salonId/reset', async (req, res) => {
  try {
    const { salonId } = req.params;
    if (!mongoose.isValidObjectId(salonId)) {
      return res.status(400).json({ success: false, error: { code: 400, message: 'Invalid salon id' } });
    }

    const salon = await Salon.findById(salonId).select('_id').lean();
    if (!salon) {
      return res.status(404).json({ success: false, error: { code: 404, message: 'Salon not found' } });
    }

    const quota = await resetFreeUsed(salonId);
    return res.json({ success: true, data: { salon_id: salonId, quota } });
  } catch (error) {
    if (error?.code === 400 || error?.code === 404) {
      return res.status(error.code).json({ success: false, error: { code: error.code, message: error.message } });
    }
    logger.error({ err: error, requestId: req.id }, 'Reset job posting quota failed');
    return res.status(500).json({ success: false, error: { code: 500, message: 'Internal Server Error' } });
  }
});

export default router;
