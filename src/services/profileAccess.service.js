import Candidate from '../Modal/Candidate/Candidate.js';
import Emp from '../Modal/Dummaydata/Emp.js';
import Salon from '../Modal/Salon/Salon.js';
import JobApplication from '../Modal/JOB/JobApplication.js';
import JobPosting from '../Modal/JOB/JobPosting.js';
import mongoose from 'mongoose';
import { Entitlement } from '../models/index.js';
import { hasAccess, resolvePrice, unlock } from './paywallService.js';
import { maskPhone, maskEmail, maskSocialLinks } from '../Utils/maskContact.js';
import { AppError } from '../core/errorHandler.js';

/**
 * Profile-level contact paywall.
 *
 * ONE paid unlock reveals an employee's (or a salon's) phone, email and social
 * links for the viewer across every request/application. This is deliberately
 * different from the old per-application `JOB_APPLICATION_CONTACT` model:
 *  - `EMPLOYEE_PROFILE_CONTACT` resource id = Candidate._id / Emp._id
 *  - `SALON_PROFILE_CONTACT`    resource id = Salon._id
 *
 * Existing per-application entitlements are still honoured (legacy fallback)
 * so a salon that already paid is never charged twice.
 */
export const EMPLOYEE_PROFILE_CONTACT = 'EMPLOYEE_PROFILE_CONTACT';
export const SALON_PROFILE_CONTACT = 'SALON_PROFILE_CONTACT';
export const LEGACY_APPLICATION_CONTACT = 'JOB_APPLICATION_CONTACT';

export const LOCKED_FIELDS = ['phone', 'email', 'social_links'];

const toId = (value) => {
  if (value === undefined || value === null) return null;
  if (typeof value === 'object' && value._id !== undefined) return value._id;
  return value;
};

const notExpired = (entitlement) => {
  if (!entitlement) return false;
  if (entitlement.expires_at && new Date(entitlement.expires_at) <= new Date()) return false;
  return true;
};

export const employeeProfileExists = async (candidateId) => {
  const id = toId(candidateId);
  if (!id || !mongoose.Types.ObjectId.isValid(id)) return false;
  const [premium, dummy] = await Promise.all([
    Candidate.exists({ _id: id }),
    Emp.exists({ _id: id }),
  ]);
  return Boolean(premium || dummy);
};

export const salonProfileExists = async (salonId) => {
  const id = toId(salonId);
  if (!id || !mongoose.Types.ObjectId.isValid(id)) return false;
  return Boolean(await Salon.exists({ _id: id }));
};

/**
 * Legacy fallback: has this viewer already paid for ANY application from this
 * candidate? Only salons can hold application entitlements. We look up the
 * viewer's salon, its jobs, then the applications of the candidate.
 */
// export const getLegacyApplicationEntitlement = async (viewerId, candidateId) => {
//   const cid = toId(candidateId);
//   if (!viewerId || !cid || !mongoose.Types.ObjectId.isValid(cid)) return null;

//   const salon = await Salon.findOne({ user_id: viewerId }).select('_id').lean();
//   if (!salon) return null;

//   const jobIds = await JobPosting.find({ salon_id: salon._id }).distinct('_id');
//   if (!jobIds.length) return null;

//   const applications = await JobApplication.find({
//     candidate_id: cid,
//     job_id: { $in: jobIds },
//   })
//     .select('_id')
//     .lean();
//   if (!applications.length) return null;

//   const entitlement = await Entitlement.findOne({
//     owner_id: viewerId,
//     resource_type: LEGACY_APPLICATION_CONTACT,
//     resource_id: { $in: applications.map((app) => String(app._id)) },
//     status: 'ACTIVE',
//   }).lean();

//   return notExpired(entitlement) ? entitlement : null;
// };



export const getLegacyApplicationEntitlement = async (viewerId, candidateId, jobId) => {
  if (!viewerId || !candidateId || !jobId) return null;

  const application = await JobApplication.findOne({
    candidate_id: toId(candidateId),
    job_id: toId(jobId),
  }).select('_id').lean();
  if (!application) return null;

  const entitlement = await Entitlement.findOne({
    owner_id: viewerId,
    resource_type: LEGACY_APPLICATION_CONTACT,
    resource_id: String(application._id),
    status: 'ACTIVE',
  }).lean();

  return notExpired(entitlement) ? entitlement : null;
}; 

/**
 * Whether `viewerId` may see the full contact details of an employee profile.
 * @returns {Promise<{isUnlocked:boolean, entitlement:object|null, legacy:boolean}>}
 */
// export const getEmployeeAccess = async ({ viewerId, candidateId }) => {
//   const cid = toId(candidateId);
//   if (!viewerId || !cid) return { isUnlocked: false, entitlement: null, legacy: false };

//   const entitlement = await hasAccess(viewerId, EMPLOYEE_PROFILE_CONTACT, cid);
//   if (entitlement) return { isUnlocked: true, entitlement, legacy: false };

//   const legacy = await getLegacyApplicationEntitlement(viewerId, cid);
//   if (legacy) return { isUnlocked: true, entitlement: legacy, legacy: true };

//   return { isUnlocked: false, entitlement: null, legacy: false };
// };

export const getEmployeeAccess = async ({ viewerId, candidateId, jobId }) => {
  const cid = toId(candidateId);
  const jid = toId(jobId);
  const locked = { isUnlocked: false, entitlement: null, legacy: false };
  if (!viewerId || !cid || !jid) return locked;

  const entitlement = await Entitlement.findOne({
    owner_id: viewerId,
    resource_type: EMPLOYEE_PROFILE_CONTACT,
    resource_id: String(cid),
    resource_use_id: String(jid),
    status: 'ACTIVE',
  }).lean();
  if (notExpired(entitlement)) return { isUnlocked: true, entitlement, legacy: false };

  const legacy = await getLegacyApplicationEntitlement(viewerId, cid, jid);
  return legacy ? { isUnlocked: true, entitlement: legacy, legacy: true } : locked;
};
/**
 * Whether `viewerId` may see the full contact details of a salon profile.
 */
export const getSalonAccess = async ({ viewerId, salonId }) => {
  const sid = toId(salonId);
  if (!viewerId || !sid) return { isUnlocked: false, entitlement: null };

  const entitlement = await hasAccess(viewerId, SALON_PROFILE_CONTACT, sid);
  return { isUnlocked: Boolean(entitlement), entitlement: entitlement || null };
};

// export const unlockEmployeeProfile = async ({ viewerId, candidateId, meta = {} }) => {
//   const cid = toId(candidateId);
//   if (!cid) throw new AppError(400, 'candidateId is required');

//   return unlock({
//     ownerId: viewerId,
//     resourceType: EMPLOYEE_PROFILE_CONTACT,
//     resourceId: String(cid),
//     meta: { ...meta, candidateId: String(cid), source: meta.source || 'employee_profile' },
//   });
// };


export const unlockEmployeeProfile = async ({ viewerId, candidateId, jobId, meta = {} }) => {
  const cid = toId(candidateId);
  if (!cid) throw new AppError(400, 'candidateId is required');
  const jid = toId(jobId);

  return unlock({
    ownerId: viewerId,
    resourceType: EMPLOYEE_PROFILE_CONTACT,
    resourceId: String(cid),
    resourceUseId: jid ? String(jid) : '',
    meta: { ...meta, candidateId: String(cid), source: meta.source || 'employee_profile' },
  });
};

export const unlockSalonProfile = async ({ viewerId, salonId, meta = {} }) => {
  const sid = toId(salonId);
  if (!sid) throw new AppError(400, 'salonId is required');

  return unlock({
    ownerId: viewerId,
    resourceType: SALON_PROFILE_CONTACT,
    resourceId: String(sid),
    meta: { ...meta, salonId: String(sid), source: meta.source || 'salon_profile' },
  });
};

/**
 * Build the standard lock metadata returned alongside masked contacts.
 * Pass `pricePaise` when the caller already resolved the global price once.
 */
export const buildContactLock = async ({
  resourceType,
  resourceId,
  isUnlocked,
  unlockEndpoint,
  pricePaise,
}) => {
  let price = pricePaise;
  if (price === undefined) {
    price = isUnlocked ? 0 : await resolvePrice({ resourceType, resourceId });
  }

  if (isUnlocked) {
    return {
      is_unlocked: true,
      unlock_price_paise: 0,
      unlock_endpoint: null,
      locked_fields: [],
    };
  }

  return {
    is_unlocked: false,
    unlock_price_paise: price,
    unlock_endpoint: unlockEndpoint,
    locked_fields: [...LOCKED_FIELDS],
  };
};

/**
 * Mask (or reveal) a contact payload. Social links are hidden when locked.
 */
export const shapeContact = ({ isUnlocked, phone, email, socialLinks } = {}) => {
  const links = Array.isArray(socialLinks) ? socialLinks : [];

  if (isUnlocked) {
    return {
      phone: phone || '',
      email: email || '',
      social_links: links,
    };
  }

  return {
    phone: maskPhone(phone || ''),
    email: maskEmail(email || ''),
    social_links: maskSocialLinks(links),
  };
};

export const unlockEndpointForEmployee = (candidateId) =>
  `/api/v1/jobpost/candidates/${toId(candidateId)}/unlock`;

export const unlockEndpointForSalon = (salonId) =>
  `/api/v1/salon/${toId(salonId)}/unlock-contact`;

export default {
  EMPLOYEE_PROFILE_CONTACT,
  SALON_PROFILE_CONTACT,
  LEGACY_APPLICATION_CONTACT,
  LOCKED_FIELDS,
  employeeProfileExists,
  salonProfileExists,
  getLegacyApplicationEntitlement,
  getEmployeeAccess,
  getSalonAccess,
  unlockEmployeeProfile,
  unlockSalonProfile,
  buildContactLock,
  shapeContact,
  unlockEndpointForEmployee,
  unlockEndpointForSalon,
};
