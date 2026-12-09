import { hasAccess, resolvePrice, unlock } from '../../services/paywallService.js';
import {
  EMPLOYEE_PROFILE_CONTACT,
  SALON_PROFILE_CONTACT,
  employeeProfileExists,
  salonProfileExists,
  getEmployeeAccess,
} from '../../services/profileAccess.service.js';
import { Entitlement } from '../../models/index.js';
import { AppError } from '../../core/errorHandler.js';
import { config } from '../../Config/index.js';
import Salon from '../../Modal/Salon/Salon.js';
import JobApplication from '../../Modal/JOB/JobApplication.js';
import JobPosting from '../../Modal/JOB/JobPosting.js';
import TrainingVideo from '../../Modal/SuperAdmin/TraningVideos.js';
import SalonLeads from '../../Modal/Leaddata/salonLeads.js';
import EmployeeLeads from '../../Modal/Leaddata/empleads.js';

// Only these resource types may be unlocked through the generic endpoint.
const UNLOCKABLE_TYPES = new Set([
  'JOB_APPLICATION_CONTACT',
  'TRAINING_VIDEO',
  'LEAD_CONTACT',
  'EMPLOYEE_LEAD_CONTACT',
  'EMPLOYEE_PROFILE_CONTACT',
  'SALON_PROFILE_CONTACT',
  'FEATURED_JOB',
]);

const sendError = (res, error) => {
  const code = error?.code || error?.statusCode || 500;
  return res.status(code).json({
    success: false,
    error: { code, message: code >= 500 ? 'Internal Server Error' : error.message },
  });
};

/**
 * `authenticate` (core/auth.js) puts the raw JWT payload on `req.user`
 * (`{ id, email, role }`), while `protect` puts the full Mongoose document
 * (`{ _id, ... }`). Support both shapes so this controller works with either
 * middleware.
 */
const currentUserId = (req) => req.user?._id || req.user?.id;

/**
 * Ownership checks for resources that belong to a specific salon. Leads and
 * training videos are marketplace content any authenticated user may buy.
 */
const assertCanUnlock = async (req, resourceType, resourceId) => {
  const userId = currentUserId(req);
  if (!userId) throw new AppError(401, 'Unauthorized');

  if (resourceType === 'JOB_APPLICATION_CONTACT') {
    const salon = await Salon.findOne({ user_id: userId }).lean();
    if (!salon) throw new AppError(403, 'Salon account required to unlock applications');

    const jobIds = await JobPosting.find({ salon_id: salon._id }).distinct('_id');
    const application = await JobApplication.findOne({
      _id: resourceId,
      job_id: { $in: jobIds },
    }).lean();
    if (!application) throw new AppError(404, 'Application not found or not authorized');
  }

  if (resourceType === 'FEATURED_JOB') {
    const salon = await Salon.findOne({ user_id: userId }).lean();
    if (!salon) throw new AppError(403, 'Salon account required to feature a job');

    const job = await JobPosting.findOne({ _id: resourceId, salon_id: salon._id }).lean();
    if (!job) throw new AppError(404, 'Job not found or not authorized');

    // A promotion only makes sense for a job that is already paid and live.
    // Otherwise the salon would be charged for a hidden draft.
    if (job.payment_status && job.payment_status !== 'PAID') {
      throw new AppError(402, 'Pay the job posting fee and publish this job before promoting it.');
    }
    if (job.is_active === false) {
      throw new AppError(409, 'This job is not active. Publish it before promoting it.');
    }
  }

  // Marketplace content: any authenticated user may buy, but the resource
  // must exist so we never charge for a typo/invalid id.
  if (resourceType === 'TRAINING_VIDEO') {
    const exists = await TrainingVideo.exists({ _id: resourceId });
    if (!exists) throw new AppError(404, 'Training video not found');
  }

  if (resourceType === 'LEAD_CONTACT') {
    const exists = await SalonLeads.exists({ _id: resourceId });
    if (!exists) throw new AppError(404, 'Salon lead not found');
  }

  if (resourceType === 'EMPLOYEE_LEAD_CONTACT') {
    const exists = await EmployeeLeads.exists({ _id: resourceId });
    if (!exists) throw new AppError(404, 'Employee lead not found');
  }

  if (resourceType === EMPLOYEE_PROFILE_CONTACT) {
    const salon = await Salon.findOne({ user_id: userId }).select('_id').lean();
    if (!salon) throw new AppError(403, 'Salon account required to unlock employee profiles');

    const exists = await employeeProfileExists(resourceId);
    if (!exists) throw new AppError(404, 'Employee profile not found');
  }

  if (resourceType === SALON_PROFILE_CONTACT) {
    if (!(await salonProfileExists(resourceId))) throw new AppError(404, 'Salon not found');

    const salon = await Salon.findById(resourceId).select('user_id').lean();
    if (!salon) throw new AppError(404, 'Salon not found');
    if (String(salon.user_id) === String(userId)) {
      throw new AppError(409, 'You already have access to your own salon contact');
    }
  }
};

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
    if (!UNLOCKABLE_TYPES.has(resourceType)) {
      return res.status(400).json({
        success: false,
        error: { code: 400, message: `Unsupported resourceType: ${resourceType}` },
      });
    }

    const userId = currentUserId(req);
    if (!userId) {
      return res.status(401).json({ success: false, error: { code: 401, message: 'Unauthorized' } });
    }

    const pricePaise = await resolvePrice({ resourceType, resourceId });
    const alreadyUnlocked = resourceType === EMPLOYEE_PROFILE_CONTACT
      ? (await getEmployeeAccess({ viewerId: userId, candidateId: resourceId })).isUnlocked
      : Boolean(await hasAccess(userId, resourceType, resourceId));

    return res.json({
      success: true,
      data: { resourceType, resourceId, price_paise: pricePaise, is_unlocked: alreadyUnlocked },
    });
  } catch (error) {
    return sendError(res, error);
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
    const ownerId = currentUserId(req); // authenticated user

    if (!resourceType || !resourceId) {
      return res.status(400).json({
        success: false,
        error: { code: 400, message: 'resourceType and resourceId are required' },
      });
    }
    if (!UNLOCKABLE_TYPES.has(resourceType)) {
      return res.status(400).json({
        success: false,
        error: { code: 400, message: `Unsupported resourceType: ${resourceType}` },
      });
    }

    await assertCanUnlock(req, resourceType, resourceId);

    // `EMPLOYEE_PROFILE_CONTACT` also honours legacy per-application
    // entitlements, so a salon that already paid is never charged twice.
    const existing = resourceType === EMPLOYEE_PROFILE_CONTACT
      ? await getEmployeeAccess({ viewerId: ownerId, candidateId: resourceId })
      : null;

    if (existing?.isUnlocked) {
      return res.status(409).json({
        success: false,
        error: { code: 409, message: 'Resource already unlocked' },
      });
    }

    if (!existing) {
      const alreadyUnlocked = await hasAccess(ownerId, resourceType, resourceId);
      if (alreadyUnlocked) {
        return res.status(409).json({
          success: false,
          error: { code: 409, message: 'Resource already unlocked' },
        });
      }
    }

    let expiresAt = null;
    let extraOnDebit;
    if (resourceType === 'FEATURED_JOB') {
      expiresAt = new Date(Date.now() + config.paywall.featuredJobDays * 24 * 60 * 60 * 1000);
      extraOnDebit = async (session) => {
        await JobPosting.updateOne(
          { _id: resourceId },
          { is_featured: true, featured_until: expiresAt }
        ).session(session);
      };
    }

    const result = await unlock({
      ownerId,
      resourceType,
      resourceId,
      expiresAt,
      extraOnDebit,
      meta: { source: 'generic_paywall' },
    });

    return res.json({ success: true, data: result });
  } catch (error) {
    return sendError(res, error);
  }
};

/**
 * GET /api/v1/paywall/entitlements
 * List current user's entitlements (purchases/unlocks).
 */
export const listEntitlements = async (req, res) => {
  try {
    const ownerId = currentUserId(req);
    const { resourceType, status = 'ACTIVE' } = req.query;

    const page = Math.max(parseInt(req.query.page, 10) || 1, 1);
    const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 20, 1), 100);
    const skip = (page - 1) * limit;

    const filter = { owner_id: ownerId };
    if (resourceType) filter.resource_type = resourceType;
    if (status) filter.status = status;

    const [items, total] = await Promise.all([
      Entitlement.find(filter).sort({ createdAt: -1 }).skip(skip).limit(limit).lean(),
      Entitlement.countDocuments(filter),
    ]);

    return res.json({
      success: true,
      data: {
        items,
        pagination: {
          page,
          limit,
          total,
          pages: Math.ceil(total / limit),
        },
      },
    });
  } catch (error) {
    return sendError(res, error);
  }
};
