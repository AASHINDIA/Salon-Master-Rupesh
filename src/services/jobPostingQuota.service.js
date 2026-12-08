import Salon from '../Modal/Salon/Salon.js';
import { config } from '../Config/index.js';
import { AppError } from '../core/errorHandler.js';

/**
 * Monthly free job-posting quota, stored on each Salon document.
 *
 * The allowance is per salon and resets lazily on the first read/consume of a
 * new UTC calendar month. `free_limit` defaults to `PAYWALL_JOB_POSTING_FREE_LIMIT`
 * (0 = always paid) but an admin can override it per salon.
 */

export const FREE_QUOTA_EXHAUSTED = 'FREE_QUOTA_EXHAUSTED';

const defaultFreeLimit = () => {
  const parsed = parseInt(config.paywall.jobPostingFreeLimit, 10);
  return Number.isFinite(parsed) ? Math.max(0, parsed) : 0;
};

const normalizeLimit = (value) => {
  if (value === undefined || value === null) return defaultFreeLimit();
  const parsed = Number(value);
  return Number.isFinite(parsed) ? Math.max(0, Math.floor(parsed)) : defaultFreeLimit();
};

/** First instant of the current month in UTC. */
export const startOfMonthUTC = (date = new Date()) =>
  new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), 1, 0, 0, 0, 0));

/**
 * Build a public quota snapshot from a raw quota subdocument. Never writes.
 * A stale `period_start` is treated as a fresh (fully unused) month.
 */
export const quotaSnapshot = (quotaDoc = {}) => {
  const monthStart = startOfMonthUTC();
  const periodStart = quotaDoc?.period_start ? new Date(quotaDoc.period_start) : null;
  const isCurrentPeriod = Boolean(periodStart && periodStart.getTime() >= monthStart.getTime());

  const freeLimit = normalizeLimit(quotaDoc?.free_limit);
  const freeUsed = isCurrentPeriod ? Math.max(0, Number(quotaDoc?.free_used) || 0) : 0;
  const freeRemaining = Math.max(0, freeLimit - freeUsed);

  return {
    free_limit: freeLimit,
    free_used: freeUsed,
    free_remaining: freeRemaining,
    next_post_is_free: freeRemaining > 0,
    period_start: isCurrentPeriod ? periodStart : monthStart,
    period: 'monthly'
  };
};

/**
 * Reset the counter when the stored period is missing or belongs to an older
 * month. Idempotent, so concurrent callers are safe.
 *
 * @param {import('mongoose').Types.ObjectId|string} salonId
 * @param {import('mongoose').ClientSession} [session]
 */
const resetIfNeeded = async (salonId, session) => {
  const monthStart = startOfMonthUTC();

  const query = Salon.findOneAndUpdate(
    {
      _id: salonId,
      $or: [
        { 'job_posting_quota.period_start': { $exists: false } },
        { 'job_posting_quota.period_start': null },
        { 'job_posting_quota.period_start': { $lt: monthStart } }
      ]
    },
    [
      {
        $set: {
          'job_posting_quota.free_limit': {
            $ifNull: ['$job_posting_quota.free_limit', defaultFreeLimit()]
          },
          'job_posting_quota.free_used': 0,
          'job_posting_quota.period_start': monthStart,
          'job_posting_quota.updated_at': new Date()
        }
      }
    ],
    { new: true }
  );

  if (session) query.session(session);
  return query;
};

/**
 * Read a salon's quota, applying the lazy monthly reset first.
 * @returns {Promise<object>} quota snapshot (see `quotaSnapshot`)
 */
export const getSalonQuota = async (salonId) => {
  await resetIfNeeded(salonId);
  const salon = await Salon.findById(salonId).select('job_posting_quota').lean();
  if (!salon) throw new AppError(404, 'Salon not found');
  return quotaSnapshot(salon.job_posting_quota);
};

/**
 * Atomically consume one free post for the salon.
 *
 * Throws `409 FREE_QUOTA_EXHAUSTED` when the current month's allowance is
 * already used. Safe under concurrency: the conditional `$inc` lets exactly one
 * caller take the last free post.
 *
 * @param {import('mongoose').Types.ObjectId|string} salonId
 * @param {import('mongoose').ClientSession} [session]
 * @returns {Promise<object>} updated quota snapshot
 */
export const consumeFreePost = async (salonId, session) => {
  const monthStart = startOfMonthUTC();

  await resetIfNeeded(salonId, session);

  const query = Salon.findOneAndUpdate(
    {
      _id: salonId,
      'job_posting_quota.period_start': monthStart,
      $expr: {
        $lt: [
          { $ifNull: ['$job_posting_quota.free_used', 0] },
          { $ifNull: ['$job_posting_quota.free_limit', defaultFreeLimit()] }
        ]
      }
    },
    {
      $inc: { 'job_posting_quota.free_used': 1 },
      $set: { 'job_posting_quota.updated_at': new Date() }
    },
    { new: true }
  );

  if (session) query.session(session);
  const salon = await query;

  if (!salon) {
    throw new AppError(
      409,
      'No free job posts left this month. Pay the posting fee to publish.',
      { code: FREE_QUOTA_EXHAUSTED }
    );
  }

  return quotaSnapshot(salon.job_posting_quota);
};

/**
 * Give back one consumed free post (used when the publish step fails after the
 * quota was taken).
 */
export const refundFreePost = async (salonId, session) => {
  const query = Salon.updateOne(
    {
      _id: salonId,
      'job_posting_quota.free_used': { $gt: 0 }
    },
    {
      $inc: { 'job_posting_quota.free_used': -1 },
      $set: { 'job_posting_quota.updated_at': new Date() }
    }
  );

  if (session) query.session(session);
  return query;
};

/** Admin: change a salon's monthly free-post allowance. */
export const setFreeLimit = async (salonId, freeLimit) => {
  const parsed = Number(freeLimit);
  if (!Number.isFinite(parsed) || !Number.isInteger(parsed) || parsed < 0) {
    throw new AppError(400, 'free_limit must be a non-negative integer');
  }

  await resetIfNeeded(salonId);

  const salon = await Salon.findByIdAndUpdate(
    salonId,
    {
      $set: {
        'job_posting_quota.free_limit': parsed,
        'job_posting_quota.updated_at': new Date()
      }
    },
    { new: true }
  )
    .select('job_posting_quota')
    .lean();

  if (!salon) throw new AppError(404, 'Salon not found');
  return quotaSnapshot(salon.job_posting_quota);
};

/** Admin: zero the used counter for the current month. */
export const resetFreeUsed = async (salonId) => {
  await resetIfNeeded(salonId);

  const monthStart = startOfMonthUTC();
  const salon = await Salon.findByIdAndUpdate(
    salonId,
    {
      $set: {
        'job_posting_quota.free_used': 0,
        'job_posting_quota.period_start': monthStart,
        'job_posting_quota.updated_at': new Date()
      }
    },
    { new: true }
  )
    .select('job_posting_quota')
    .lean();

  if (!salon) throw new AppError(404, 'Salon not found');
  return quotaSnapshot(salon.job_posting_quota);
};

export default {
  startOfMonthUTC,
  quotaSnapshot,
  getSalonQuota,
  consumeFreePost,
  refundFreePost,
  setFreeLimit,
  resetFreeUsed,
  FREE_QUOTA_EXHAUSTED
};
