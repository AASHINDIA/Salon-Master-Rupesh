import mongoose from 'mongoose';
import { Wallet, Entitlement, PaywallProduct, Plan } from '../models/index.js';
import { debit } from './walletDebit.js';
import { config } from '../Config/index.js';
import { AppError } from '../core/errorHandler.js';

/**
 * Resolve the price (in paise) for a given resource.
 *
 * Priority:
 *  1. DB catalogue – PaywallProduct matching `resourceType` (code field).
 *  2. Per‑resource override: if `resourceId` is a training‑video id we look up
 *     the video's price/plan, if a job‑application id we could look up a job‑specific
 *     override, etc.
 *  3. Env defaults from `config.paywall.<resourceType>_rupees`.
 *
 * Returns the price in paise (positive integer) or throws if unknown.
 */
export const resolvePrice = async ({ resourceType, resourceId }) => {
   // 1️⃣ Try the DB catalogue
   const product = await PaywallProduct.findOne({ code: resourceType, is_active: true }).lean();
   if (product) {
     return product.price_paise;
   }

   // 2️⃣ Per‑resource overrides (training video price, job‑specific overrides, etc.)
   if (resourceId) {
     // training video: resourceId = video _id
     if (resourceType === 'TRAINING_VIDEO') {
       const TrainingVideo = mongoose.model('TrainingVideo');
       const video = await TrainingVideo.findById(resourceId).select('price plan').lean();
       if (video && video.price) {
         const paise = Math.round(Number(video.price) * 100);
         return paise;
       }
       // fall through to plan price if video.price is absent
       if (video && video.plan) {
         const plan = await Plan.findById(video.plan).select('price').lean();
         if (plan && plan.price) {
           const paise = Math.round(Number(plan.price) * 100);
           return paise;
         }
       }
     }

     // job‑application‑contact override – optional; currently use env default
     if (resourceType === 'JOB_APPLICATION_CONTACT') {
       // nothing extra – fall through to env default
     }
   }

   // 3️⃣ Env defaults – look up the appropriate key for the resource type
   const envMap = {
     job_contact: process.env.PAYWALL_JOB_CONTACT_RUPEES,
     lead_contact: process.env.PAYWALL_LEAD_CONTACT_RUPEES,
     featured_job: process.env.PAYWALL_FEATURED_JOB_RUPEES,
     training_video: process.env.PAYWALL_TRAINING_VIDEO_RUPEES,
   };
   const rawRupees = envMap[resourceType] || process.env[`PAYWALL_${resourceType.toUpperCase()}_RUPEES`];
   if (rawRupees !== undefined) {
     const rupees = Number(rawRupees);
     if (!isNaN(rupees) && rupees >= 0) {
       return Math.round(rupees * 100);
     }
   }

   // Ultimate fallback – 0 (free)
   return 0;
};

/**
 * Check whether a user already has an active entitlement for a resource.
 *
 * @param {string} ownerId          Main‑app user _id (wallet owner)
 * @param {string} resourceType     Resource type string (e.g. 'JOB_APPLICATION_CONTACT')
 * @param {string} resourceId       Resource identifier (e.g. job application _id, video _id)
 * @returns {Promise<import('../models/Entitlement').default|null>} Entitlement doc or null
 */
export const hasAccess = async (ownerId, resourceType, resourceId) => {
   const entitlement = await Entitlement.findOne({
     owner_id: ownerId,
     resource_type: resourceType,
     resource_id: resourceId,
     status: 'ACTIVE',
   }).lean();

   if (!entitlement) return null;

   // If there's an expiry, ensure it hasn't passed
   if (entitlement.expires_at && entitlement.expires_at <= new Date()) {
     return null;
   }

   return entitlement;
};

/**
 * Internal hook that creates an Entitlement inside the wallet transaction.
 * Called by wallet `debit()` via the `onDebit` option.
 *
 * @param {import('mongoose').ClientSession} session
 * @param {object} debitResult        Result from `debitWallet` (contains wallet, txn)
 * @param {object} params             { ownerId, resourceType, resourceId, pricePaise }
 */
const createEntitlementHook = async (session, debitResult, { ownerId, resourceType, resourceId, pricePaise }) => {
   const entitlement = new Entitlement({
     owner_id: ownerId,
     resource_type: resourceType,
     resource_id: resourceId,
     price_paise: pricePaise,
     wallet_txn_id: debitResult.txn._id,
     granted_via: 'WALLET',
     status: 'ACTIVE',
     expires_at: null,
     meta: { resource_type: resourceType, resource_id: resourceId },
   });
   await entitlement.save({ session });
};

/**
 * Unlock a paid resource for a user.
 *
 * The function:
 *   1. Resolves the price for the resource.
 *   2. Ensures the user has a wallet (auto‑provisioned, zero balance).
 *   3. Calls the wallet `debit()` service with an `onDebit` hook that,
 *      inside the same transaction, creates an `Entitlement` row so the money
 *      movement and the entitlement are atomic.
 *   4. Returns the debit result (wallet balance, transaction id, etc.).
 *
 * @param {object} params
 * @param {string} params.ownerId          Main‑app user _id that pays
 * @param {string} params.resourceType     Resource type key
 * @param {string} params.resourceId       Resource identifier
 * @param {function} [params.extraOnDebit] Optional extra side‑effect hook called after the entitlement is created.
 * @returns {Promise<object>} debit result from the wallet service
 * @throws {AppError} if insufficient funds, user not found, etc.
 */
export const unlock = async ({ ownerId, resourceType, resourceId, extraOnDebit }) => {
   // 1️⃣ Resolve price
   const pricePaise = await resolvePrice({ resourceType, resourceId });
   if (pricePaise < 0) {
     throw new AppError(400, 'Unable to resolve unlock price for this resource');
   }

   // 2️⃣ Ensure the owner has a wallet (auto‑provision, zero‑balance)
   const wallet = await Wallet.findOne({ userId: ownerId });
   if (!wallet) {
     // lazy provision – the wallet will be created with zero balance
     const { wallet: newWallet } = await new Wallet({ userId: ownerId, balance: 0, currency: 'INR', status: 'active' }).save();
     // note: we do NOT apply the signup bonus here; that is only for new registrations
   }

   // 3️⃣ Perform the debit with the onDebit hook.
   const onDebit = async (session, debitResult) => {
     // Create the core Entitlement record atomically
     await createEntitlementHook(session, debitResult, { ownerId, resourceType, resourceId, pricePaise });
     // If caller provided an extra hook, run it too
     if (typeof extraOnDebit === 'function') {
       await extraOnDebit(session, debitResult);
     }
   };

   const debitResult = await debit(ownerId, pricePaise, {
     type: 'DEBIT',
     referenceType: 'MANUAL',
     referenceId: `paywall:${resourceType}:${resourceId}`,
     meta: {
       resourceType,
       resourceId,
     },
     onDebit,
   });

   return debitResult;
};