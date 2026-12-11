import { Entitlement, PaywallProduct, Plan } from '../models/index.js';
import TrainingVideo from '../Modal/SuperAdmin/TraningVideos.js';
import JobPosting from '../Modal/JOB/JobPosting.js';
import { debit } from './walletDebit.js';
import { ensureUserWallet } from './walletProvisioning.js';
import { config } from '../Config/index.js';
import { AppError } from '../core/errorHandler.js';
import { logger } from '../core/logger.js';
import { withTransaction, isDuplicateKeyError } from '../core/transaction.js';

const roundPaise = (rupees) => Math.round(Number(rupees) * 100);

/**
 * Hard safety net for every paid resource type. If the config value is missing
 * (for example because a long-running process booted before the key was added),
 * we must never silently fall back to "free" — use the known price instead.
 */
const HARD_DEFAULT_RUPEES = {
  JOB_APPLICATION_CONTACT: 20,
  LEAD_CONTACT: 20,
  EMPLOYEE_LEAD_CONTACT: 20,
  // Profile-level contact paywalls share the employee lead-contact price.
  EMPLOYEE_PROFILE_CONTACT: 20,
  SALON_PROFILE_CONTACT: 20,
  FEATURED_JOB: 199,
  TRAINING_VIDEO: 299,
  JOB_POSTING: 99,
};

const warnedMissingDefaults = new Set();

const safeRupees = (resourceType, configured, fallback) => {
  const value = Number(configured);
  if (Number.isFinite(value) && value >= 0) return value;

  if (!warnedMissingDefaults.has(resourceType)) {
    warnedMissingDefaults.add(resourceType);
    logger.warn(
      { resourceType, fallbackRupees: fallback },
      'Paywall default price is missing; using the hard fallback instead of free'
    );
  }
  return fallback;
};

/**
 * Resolve the configured default price (in rupees) for a known resource type.
 * Returns `undefined` when the type has no default (then we fall back to 0).
 *
 * A paid type NEVER returns 0 because of a missing config value: missing or
 * invalid values are replaced by the hard default above. An explicit `0` (env
 * or DB catalogue) still means "free".
 */
const defaultRupeesFor = (resourceType) => {
  switch (resourceType) {
    case 'JOB_APPLICATION_CONTACT':
      return safeRupees(resourceType, config.paywall.jobContactRupees, HARD_DEFAULT_RUPEES.JOB_APPLICATION_CONTACT);
    case 'LEAD_CONTACT':
      return safeRupees(resourceType, config.paywall.leadContactRupees, HARD_DEFAULT_RUPEES.LEAD_CONTACT);
    case 'EMPLOYEE_LEAD_CONTACT':
      return safeRupees(
        resourceType,
        config.paywall.employeeLeadContactRupees,
        HARD_DEFAULT_RUPEES.EMPLOYEE_LEAD_CONTACT
      );
    case 'EMPLOYEE_PROFILE_CONTACT':
    case 'SALON_PROFILE_CONTACT':
      return safeRupees(
        resourceType,
        config.paywall.employeeLeadContactRupees,
        HARD_DEFAULT_RUPEES.EMPLOYEE_PROFILE_CONTACT
      );
    case 'FEATURED_JOB':
      return safeRupees(resourceType, config.paywall.featuredJobRupees, HARD_DEFAULT_RUPEES.FEATURED_JOB);
    case 'TRAINING_VIDEO':
      return safeRupees(resourceType, config.paywall.trainingVideoRupees, HARD_DEFAULT_RUPEES.TRAINING_VIDEO);
    case 'JOB_POSTING':
      return safeRupees(resourceType, config.paywall.jobPostingRupees, HARD_DEFAULT_RUPEES.JOB_POSTING);
    default:
      return undefined;
  }
};

/**
 * Resolve the price (in paise) for a given resource.
 *
 * Priority:
 *  1. Per-resource override – training video `price`/`plan`, featured-job override.
 *  2. DB catalogue – `PaywallProduct` with `code === resourceType` (fallback for
 *     resources that do not carry their own price).
 *  3. Environment/config default for the resource type (`config.paywall.*`).
 *  4. 0 (free).
 *
 * For training videos the per-video `price` (rupees) always wins, so every
 * video can have its own paywall price. The `TRAINING_VIDEO` catalogue row and
 * `PAYWALL_TRAINING_VIDEO_RUPEES` are only fallbacks for videos with no price
 * and no plan.
 *
 * @returns {Promise<number>} positive integer paise (0 means free)
 */
export const resolvePrice = async ({ resourceType, resourceId }) => {
  if (!resourceType) {
    throw new AppError(400, 'resourceType is required');
  }

  // 1️⃣ Per-resource overrides (video-wise / job-wise pricing)
  if (resourceId) {
    if (resourceType === 'TRAINING_VIDEO') {
      const video = await TrainingVideo.findById(resourceId).select('price plan').lean();
      if (video) {
        // Per-video price wins over every global default.
        if (Number(video.price) > 0) {
          return roundPaise(video.price);
        }
        if (video.plan) {
          const plan = await Plan.findById(video.plan).select('price discount').lean();
          if (plan && Number(plan.price) > 0) {
            const base = Number(plan.price);
            const discount = Number(plan.discount) || 0;
            const finalPrice = discount > 0 ? base - (base * discount) / 100 : base;
            return roundPaise(finalPrice);
          }
        }
      }
    }

    if (resourceType === 'FEATURED_JOB') {
      const job = await JobPosting.findById(resourceId).select('featured_price_paise').lean();
      if (job && Number(job.featured_price_paise) > 0) {
        return Math.round(Number(job.featured_price_paise));
      }
    }
  }

  // 2️⃣ DB catalogue (management-editable fallback)
  const product = await PaywallProduct.findOne({ code: resourceType, is_active: true }).lean();
  if (product) {
    return Number(product.price_paise) || 0;
  }

  // 3️⃣ Configured default for the resource type
  const rupees = defaultRupeesFor(resourceType);
  if (rupees !== undefined) {
    return roundPaise(rupees);
  }

  // 4️⃣ Unknown type → free
  return 0;
};

/**
 * Whether a zero price is intentional (env set to 0, or an active DB catalogue
 * row priced at 0) instead of the result of missing configuration.
 *
 * Used as a last line of defence by paywalled actions so a misconfigured price
 * can never publish content for free by accident.
 */
export const isExplicitFreePrice = async (resourceType) => {
  if (!resourceType) return false;

  const product = await PaywallProduct.findOne({ code: resourceType, is_active: true }).lean();
  if (product) return Number(product.price_paise) === 0;

  const rupees = defaultRupeesFor(resourceType);
  return Number(rupees) === 0;
};

/**
 * Check whether a user already has an active entitlement for a resource.
 *
 * @param {string|import('mongoose').Types.ObjectId} ownerId  Main-app user _id (wallet owner)
 * @param {string} resourceType
 * @param {string|import('mongoose').Types.ObjectId} resourceId
 * @returns {Promise<object|null>} Entitlement document (lean) or null
 */
// export const hasAccess = async (ownerId, resourceType, resourceId) => {
//   if (!ownerId || !resourceType || resourceId === undefined || resourceId === null) {
//     return null;
//   }

//   const entitlement = await Entitlement.findOne({
//     owner_id: ownerId,
//     resource_type: resourceType,
//     resource_id: String(resourceId),
//     status: 'ACTIVE',
//   }).lean();

//   if (!entitlement) return null;
//   if (entitlement.expires_at && new Date(entitlement.expires_at) <= new Date()) {
//     return null;
//   }
//   return entitlement;
// };


export const hasAccess = async (ownerId, resourceType, resourceId, resourceUseId = '', session) => {
  if (!ownerId || !resourceType || resourceId === undefined || resourceId === null) return null;

  const useId = String(resourceUseId || '');
  const query = Entitlement.findOne({
    owner_id: ownerId,
    resource_type: resourceType,
    resource_id: String(resourceId),
    // Exact match on resource_use_id when provided; fallback to ''/null only when not specified
    resource_use_id: useId ? useId : { $in: ['', null] },
    status: 'ACTIVE',
  });
  if (session) query.session(session);

  const entitlement = await query.lean();
  if (!entitlement) return null;
  if (entitlement.expires_at && new Date(entitlement.expires_at) <= new Date()) return null;
  return entitlement;
};
 


/**
 * Create one Entitlement row. Runs inside the caller's transaction session
 * when provided. Throws a duplicate-key error if the unique
 * (owner, type, resource) index already exists — callers translate that into
 * an idempotent replay.
 */
// const createEntitlement = async (
//   session,
//   { ownerId, resourceType, resourceId, pricePaise, walletTxnId, externalTxnId, grantedVia, expiresAt, meta }
// ) => {
//   const doc = new Entitlement({
//     owner_id: ownerId,
//     resource_type: resourceType,
//     resource_id: String(resourceId),
//     price_paise: pricePaise,
//     wallet_txn_id: walletTxnId ? String(walletTxnId) : undefined,
//     external_txn_id: externalTxnId ? String(externalTxnId) : undefined,
//     granted_via: grantedVia || 'WALLET',
//     status: 'ACTIVE',
//     expires_at: expiresAt || null,
//     meta: {
//       resource_type: resourceType,
//       resource_id: String(resourceId),
//       ...(meta || {}),
//     },
//   });
//   await doc.save(session ? { session } : undefined);
//   return doc;
// };

// const entitlementToObject = (doc) => (doc && typeof doc.toObject === 'function' ? doc.toObject() : doc);


const createEntitlement = async (
  session,
  { ownerId, resourceType, resourceId, resourceUseId = '', pricePaise, walletTxnId, externalTxnId, grantedVia, expiresAt, meta }
) => {
  const doc = new Entitlement({
    owner_id: ownerId,
    resource_type: resourceType,
    resource_id: String(resourceId),
    resource_use_id: String(resourceUseId || ''),
    price_paise: pricePaise,
    wallet_txn_id: walletTxnId ? String(walletTxnId) : undefined,
    external_txn_id: externalTxnId ? String(externalTxnId) : undefined,
    granted_via: grantedVia || 'WALLET',
    status: 'ACTIVE',
    expires_at: expiresAt || null,
    meta: {
      resource_type: resourceType,
      resource_id: String(resourceId),
      resource_use_id: String(resourceUseId || ''),
      ...(meta || {}),
    },
  });
  await doc.save(session ? { session } : undefined);
  return doc;
};

const entitlementToObject = (doc) => (doc && typeof doc.toObject === 'function' ? doc.toObject() : doc);

const replay = (entitlement) => ({
  entitlement,
  amount: Number(entitlement.price_paise) || 0,
  idempotentReplay: true,
  free: Number(entitlement.price_paise) === 0,
  granted_via: entitlement.granted_via,
  is_unlocked: true,
}); 

/**
 * Unlock a paid (or free/granted) resource for a user.
 *
 * - `pricePaise > 0`: debits the wallet and creates the entitlement in one
 *   atomic transaction (idempotent key = `paywall:<type>:<id>:<owner>`).
 * - `pricePaise === 0` (or an explicit override): creates the entitlement
 *   without touching the wallet, recording `grantedVia` (HIRED/FREE/ADMIN/PREMIUM).
 *
 * @param {object} params
 * @param {string|import('mongoose').Types.ObjectId} params.ownerId
 * @param {string} params.resourceType
 * @param {string|import('mongoose').Types.ObjectId} params.resourceId
 * @param {function} [params.extraOnDebit] Optional side-effect hook `(session, debitResult) => Promise`
 * @param {string} [params.grantedVia='WALLET'] WALLET | HIRED | FREE | ADMIN | PREMIUM
 * @param {Date|null} [params.expiresAt=null] Optional entitlement expiry
 * @param {object} [params.meta] Extra audit metadata
 * @param {number} [params.pricePaise] Force a price (e.g. 0 for Hired bypass)
 * @returns {Promise<object>} debit result (or `{ entitlement, amount: 0, free: true }`)
 */
// export const unlock = async ({
//   ownerId,
//   resourceType,
//   resourceId,
//   extraOnDebit,
//   grantedVia = 'WALLET',
//   expiresAt = null,
//   meta = {},
//   pricePaise: priceOverride,
// }) => {
//   if (!ownerId) throw new AppError(400, 'ownerId is required');
//   if (!resourceType) throw new AppError(400, 'resourceType is required');
//   if (resourceId === undefined || resourceId === null || resourceId === '') {
//     throw new AppError(400, 'resourceId is required');
//   }

//   // Already unlocked → idempotent replay, never charge again.
//   const existing = await hasAccess(ownerId, resourceType, resourceId);
//   if (existing) {
//     return {
//       entitlement: existing,
//       amount: Number(existing.price_paise) || 0,
//       idempotentReplay: true,
//       free: Number(existing.price_paise) === 0,
//       granted_via: existing.granted_via,
//       is_unlocked: true,
//     };
//   }

//   const pricePaise = priceOverride !== undefined
//     ? Number(priceOverride)
//     : await resolvePrice({ resourceType, resourceId });

//   if (!Number.isFinite(pricePaise) || pricePaise < 0) {
//     throw new AppError(400, 'Unable to resolve unlock price for this resource');
//   }
//   if (!Number.isInteger(pricePaise)) {
//     throw new AppError(400, 'Unlock price must be an integer number of paise');
//   }

//   // --- Free / granted unlock (no wallet movement) ---
//   if (pricePaise === 0) {
//     try {
//       const entitlement = await withTransaction(async (session) => {
//         const doc = await createEntitlement(session, {
//           ownerId,
//           resourceType,
//           resourceId,
//           pricePaise: 0,
//           grantedVia,
//           expiresAt,
//           meta,
//         });
//         if (typeof extraOnDebit === 'function') {
//           await extraOnDebit(session, { entitlement: doc, txn: null, wallet: null });
//         }
//         return doc;
//       });

//       return {
//         entitlement: entitlementToObject(entitlement),
//         amount: 0,
//         free: true,
//         idempotentReplay: false,
//         granted_via: grantedVia,
//         is_unlocked: true,
//       };
//     } catch (error) {
//       if (isDuplicateKeyError(error)) {
//         const again = await hasAccess(ownerId, resourceType, resourceId);
//         if (again) {
//           return {
//             entitlement: again,
//             amount: 0,
//             free: true,
//             idempotentReplay: true,
//             granted_via: again.granted_via,
//             is_unlocked: true,
//           };
//         }
//       }
//       throw error;
//     }
//   }

//   // --- Paid unlock ---
//   await ensureUserWallet(ownerId);

//   const idempotencyKey = `paywall:${resourceType}:${resourceId}:${ownerId}`;
//   let createdEntitlement = null;

//   const onDebit = async (session, debitResult) => {
//     createdEntitlement = await createEntitlement(session, {
//       ownerId,
//       resourceType,
//       resourceId,
//       pricePaise,
//       walletTxnId: debitResult?.txn?.txnId,
//       grantedVia,
//       expiresAt,
//       meta,
//     });
//     if (typeof extraOnDebit === 'function') {
//       await extraOnDebit(session, { ...(debitResult || {}), entitlement: createdEntitlement });
//     }
//   };

//   const result = await debit(ownerId, pricePaise, {
//     type: 'DEBIT',
//     referenceType: 'MANUAL',
//     referenceId: idempotencyKey,
//     idempotencyKey,
//     meta: { resourceType, resourceId: String(resourceId), ...(meta || {}) },
//     onDebit,
//   });

//   if (!createdEntitlement) {
//     // A concurrent/concurrent-replay path may have committed the entitlement.
//     createdEntitlement = await hasAccess(ownerId, resourceType, resourceId);
//   }

//   return {
//     ...result,
//     entitlement: entitlementToObject(createdEntitlement),
//     is_unlocked: true,
//   };
// };

export const unlock = async ({
  ownerId,
  resourceType,
  resourceId,
  resourceUseId = '',
  extraOnDebit,
  grantedVia = 'WALLET',
  expiresAt = null,
  meta = {},
  pricePaise: priceOverride,
}) => {
  if (!ownerId) throw new AppError(400, 'ownerId is required');
  if (!resourceType) throw new AppError(400, 'resourceType is required');
  if (resourceId === undefined || resourceId === null || resourceId === '') {
    throw new AppError(400, 'resourceId is required');
  }
  const useId = String(resourceUseId || '');

  const existing = await hasAccess(ownerId, resourceType, resourceId, useId);
  if (existing) return replay(existing);

  const pricePaise = priceOverride !== undefined
    ? Number(priceOverride)
    : await resolvePrice({ resourceType, resourceId });

  if (!Number.isInteger(pricePaise) || pricePaise < 0) {
    throw new AppError(400, 'Unable to resolve unlock price for this resource');
  }

  const base = { ownerId, resourceType, resourceId, resourceUseId: useId, pricePaise, grantedVia, expiresAt, meta };

  // Free unlock
  if (pricePaise === 0) {
    try {
      const entitlement = await withTransaction(async (session) => {
        const doc = await createEntitlement(session, base);
        if (typeof extraOnDebit === 'function') {
          await extraOnDebit(session, { entitlement: doc, txn: null, wallet: null });
        }
        return doc;
      });
      return {
        entitlement: entitlementToObject(entitlement),
        amount: 0,
        free: true,
        idempotentReplay: false,
        granted_via: grantedVia,
        is_unlocked: true,
      };
    } catch (error) {
      if (isDuplicateKeyError(error)) {
        const again = await hasAccess(ownerId, resourceType, resourceId, useId);
        if (again) return replay(again);
      }
      throw error;
    }
  }

  // Paid unlock
  await ensureUserWallet(ownerId);

  // The job ID must be in the key, otherwise job 2 looks like a repeat of job 1
  const idempotencyKey = [`paywall:${resourceType}:${resourceId}:${ownerId}`, useId]
    .filter(Boolean)
    .join(':');
  let createdEntitlement = null;

  const result = await debit(ownerId, pricePaise, {
    type: 'DEBIT',
    referenceType: 'MANUAL',
    referenceId: idempotencyKey,
    idempotencyKey,
    meta: { resourceType, resourceId: String(resourceId), resourceUseId: useId, ...meta },
    onDebit: async (session, debitResult) => {
      createdEntitlement = await createEntitlement(session, {
        ...base,
        walletTxnId: debitResult?.txn?.txnId,
      });
      if (typeof extraOnDebit === 'function') {
        await extraOnDebit(session, { ...(debitResult || {}), entitlement: createdEntitlement });
      }
    },
  });

  if (!createdEntitlement) {
    createdEntitlement = await hasAccess(ownerId, resourceType, resourceId, useId);
  }
  // Never report "unlocked" when no entitlement exists
  if (!createdEntitlement) {
    throw new AppError(409, 'Payment found but unlock is not active. Please contact support.');
  }

  return { ...result, entitlement: entitlementToObject(createdEntitlement), is_unlocked: true };
};

/**
 * Grant an entitlement for a payment that was collected outside the wallet
 * (e.g. a Razorpay job-posting payment).
 *
 * This never touches the wallet. When `session` is supplied the entitlement is
 * written inside the caller's transaction so it commits together with the
 * payment record and the resource activation.
 *
 * @returns {Promise<object>} Entitlement document
 */
// export const grantEntitlement = async ({
//   ownerId,
//   resourceType,
//   resourceId,
//   pricePaise = 0,
//   grantedVia = 'RAZORPAY',
//   externalTxnId,
//   expiresAt = null,
//   meta = {},
//   session,
// }) => {
//   if (!ownerId) throw new AppError(400, 'ownerId is required');
//   if (!resourceType) throw new AppError(400, 'resourceType is required');
//   if (resourceId === undefined || resourceId === null || resourceId === '') {
//     throw new AppError(400, 'resourceId is required');
//   }

//   const findExisting = async (s) => {
//     const query = Entitlement.findOne({
//       owner_id: ownerId,
//       resource_type: resourceType,
//       resource_id: String(resourceId),
//       status: 'ACTIVE',
//     });
//     if (s) query.session(s);
//     const doc = await query.lean();
//     if (!doc) return null;
//     if (doc.expires_at && new Date(doc.expires_at) <= new Date()) return null;
//     return doc;
//   };

//   const existing = await findExisting(session);
//   if (existing) return existing;

//   const run = (s) =>
//     createEntitlement(s, {
//       ownerId,
//       resourceType,
//       resourceId,
//       pricePaise,
//       externalTxnId,
//       grantedVia,
//       expiresAt,
//       meta,
//     });

//   if (session) return run(session);

//   try {
//     return await withTransaction(run);
//   } catch (error) {
//     if (isDuplicateKeyError(error)) {
//       const again = await findExisting(undefined);
//       if (again) return again;
//     }
//     throw error;
//   }
// };

export const grantEntitlement = async ({
  ownerId,
  resourceType,
  resourceId,
  resourceUseId = '',
  pricePaise = 0,
  grantedVia = 'RAZORPAY',
  externalTxnId,
  expiresAt = null,
  meta = {},
  session,
}) => {
  if (!ownerId) throw new AppError(400, 'ownerId is required');
  if (!resourceType) throw new AppError(400, 'resourceType is required');
  if (resourceId === undefined || resourceId === null || resourceId === '') {
    throw new AppError(400, 'resourceId is required');
  }

  const find = (s) => hasAccess(ownerId, resourceType, resourceId, resourceUseId, s);

  const existing = await find(session);
  if (existing) return existing;

  const run = (s) =>
    createEntitlement(s, {
      ownerId, resourceType, resourceId, resourceUseId, pricePaise,
      externalTxnId, grantedVia, expiresAt, meta,
    });

  if (session) return run(session);

  try {
    return await withTransaction(run);
  } catch (error) {
    if (isDuplicateKeyError(error)) {
      const again = await find();
      if (again) return again;
    }
    throw error;
  }
};
export default { resolvePrice, isExplicitFreePrice, hasAccess, unlock, grantEntitlement };
