import Salon from '../Modal/Salon/Salon.js';
import User from '../Modal/Users/User.js';
import SalonClaim from '../Modal/Salon/SalonClaim.js';
import crypto from 'crypto';
import { sendWhatsAppOtp } from '../Utils/whatsapp.js';
import { normalizePhone } from './jobPostingImport.service.js';
import {
    OTP_POLICY,
    generateNumericOtp,
    hashOtp,
    otpMatches,
    safeEqual,
    generateClaimToken,
    otpExpiry,
    getClientIp,
    maskPhone,
} from './otpService.js';
import { ClaimError } from './claimError.js';
import { grantOwnership } from './ownershipService.js';
import { logAudit } from './auditService.js';
import { computeTrustScore } from './trustService.js';
import { isSuppressed } from './listingCreateService.js';
import { detectClaimAbuse, flagDuplicateDocument } from './fraudService.js';
import { notifyClaimStarted, notifyDocsRequired, notifyClaimRejected } from './notificationService.js';
import { provisionUserWallet } from './walletProvisioning.js';
import { logger } from '../core/logger.js';

const CLAIM_TTL_DAYS = 14;  // Increased from 7 to 14 days for public access
const TRANSFER_COOLING_DAYS = 2;
const DAY_MS = 24 * 60 * 60 * 1000;

export { ClaimError };

const isValidObjectId = (id) => /^[0-9a-fA-F]{24}$/.test(String(id || ''));

const getSalonPhone = (salon, fallbackUser) => {
    const raw = salon?.whatsapp_number || salon?.contact_number || fallbackUser?.whatsapp_number || '';
    return normalizePhone(raw).normalized || '';
};

const resolveSalon = async ({ salonId, contactNo }) => {
    if (salonId) {
        return Salon.findOne({ _id: salonId, is_deleted: { $ne: true } });
    }

    const phone = normalizePhone(contactNo);
    if (!phone.variants.length) return null;

    return Salon.findOne({
        is_deleted: { $ne: true },
        $or: [
            { contact_number: { $in: phone.variants } },
            { whatsapp_number: { $in: phone.variants } },
        ],
    }).sort({ is_claimed: 1, createdAt: 1 });
};

const releaseSalon = async (salonId) => {
    await Salon.updateOne(
        { _id: salonId, is_claimed: { $ne: true }, claim_status: 'PENDING' },
        { $set: { claim_status: 'UNCLAIMED', claim_locked_until: null } }
    );
};

const assertSendRate = async ({ phone, ip }) => {
    const since = new Date(Date.now() - 60 * 60 * 1000);

    const byPhone = await SalonClaim.countDocuments({
        whatsapp_number: phone,
        last_sent_at: { $gte: since },
    });

    if (byPhone >= OTP_POLICY.sendPerPhonePerHour) {
        throw new ClaimError(
            'OTP_RATE_LIMIT',
            'Too many OTP requests for this number. Please try again later.',
            429
        );
    }

    if (ip) {
        const byIp = await SalonClaim.countDocuments({
            ip,
            last_sent_at: { $gte: since },
        });

        if (byIp >= OTP_POLICY.sendPerIpPerHour) {
            throw new ClaimError(
                'OTP_RATE_LIMIT',
                'Too many OTP requests from this network. Please try again later.',
                429
            );
        }
    }
};

/**
 * Start (or resume) a claim and send the OTP to the phone stored on the
 * listing. The request never supplies the destination phone.
 */
export const startClaim = async ({
    salonId,
    contactNo,
    userId = null,
    claimToken = null,
    deviceId = null,
    req = null,
}) => {
    // A resend may only carry the claim token. Resolve the salon from the live
    // claim so the client does not have to remember the original identifier.
    let resolvedSalonId = salonId;
    if (!resolvedSalonId && !contactNo && claimToken) {
        const tokenClaim = await SalonClaim.findOne({
            claim_token: claimToken,
            active: true,
        })
            .select('salon_id')
            .lean();
        resolvedSalonId = tokenClaim?.salon_id || null;
    }

    const salon = await resolveSalon({ salonId: resolvedSalonId, contactNo });

    if (!salon) {
        throw new ClaimError('SALON_NOT_FOUND', 'Salon not found', 404);
    }

    // Listings closed / hidden / suppressed by an admin must not be claimable.
    // Legacy documents may not have listing_status yet, so only reject the
    // explicit terminal states.
    if (
        salon.is_deleted ||
        salon.is_suppressed ||
        ['CLOSED', 'HIDDEN'].includes(salon.listing_status)
    ) {
        throw new ClaimError(
            'LISTING_UNAVAILABLE',
            'This listing is not available for claiming right now.',
            409
        );
    }

    if (salon.is_claimed || salon.claim_status === 'VERIFIED') {
        throw new ClaimError(
            'ALREADY_CLAIMED',
            'This business has already been claimed.',
            409,
            { next: 'DISPUTE' }
        );
    }

    if (salon.claim_status === 'DISPUTED' || salon.claim_status === 'SUSPENDED') {
        throw new ClaimError(
            'LISTING_UNAVAILABLE',
            'This listing is not available for claiming right now.',
            409
        );
    }

    const ownerPlaceholder = await User.findById(salon.user_id).select(
        'whatsapp_number imported otp_verified'
    );
    const phone = getSalonPhone(salon, ownerPlaceholder);

    if (!phone) {
        throw new ClaimError(
            'NO_PHONE',
            'This listing has no phone number. Please contact support.',
            422
        );
    }

    // Suppression is also checked live so an opt-out added after import is
    // honoured even when the salon document itself was not updated.
    if (await isSuppressed(phone)) {
        throw new ClaimError(
            'LISTING_UNAVAILABLE',
            'This listing is not available for claiming right now.',
            409
        );
    }

    const ip = getClientIp(req);
    await assertSendRate({ phone, ip });

    const now = new Date();

    // Close any claim whose whole-claim lifetime has passed. The unique partial
    // index would otherwise block a new claim forever.
    await SalonClaim.updateMany(
        { salon_id: salon._id, active: true, expires_at: { $lt: now } },
        { $set: { active: false, status: 'EXPIRED' } }
    );

    let claim = await SalonClaim.findOne({ salon_id: salon._id, active: true });

    if (claim) {
        const sameClaimant =
            (userId && claim.claimant_id && String(claim.claimant_id) === String(userId)) ||
            (!claim.claimant_id && !userId) ||
            (claimToken && safeEqual(claim.claim_token, claimToken));

        if (!sameClaimant) {
            throw new ClaimError(
                'CLAIM_IN_PROGRESS',
                'A claim is already in progress for this business.',
                409
            );
        }

        // Once the phone is proven the claim is waiting on documents, review or
        // a transfer cooling period. Re-sending an OTP must never reset those
        // states (it would drop the claim out of the review queue).
        if (
            ['DOCS_REQUIRED', 'UNDER_REVIEW', 'MORE_INFO_NEEDED', 'COOLING'].includes(
                claim.status
            )
        ) {
            throw new ClaimError(
                'CLAIM_ALREADY_VERIFIED',
                claim.status === 'COOLING'
                    ? 'This transfer is already in its cooling period.'
                    : 'The phone for this claim is already verified. No new OTP is required.',
                409,
                { status: claim.status }
            );
        }

        if (claim.last_sent_at) {
            const elapsed = now.getTime() - new Date(claim.last_sent_at).getTime();
            if (elapsed < OTP_POLICY.resendCooldownMs) {
                throw new ClaimError(
                    'OTP_COOLDOWN',
                    'Please wait before requesting another OTP.',
                    429,
                    { retryAfter: Math.ceil((OTP_POLICY.resendCooldownMs - elapsed) / 1000) }
                );
            }
        }

        if ((claim.resend_count || 0) >= OTP_POLICY.maxResends) {
            throw new ClaimError(
                'RESEND_LIMIT',
                'Too many OTP requests. Please try again later.',
                429
            );
        }
    } else {
        claim = new SalonClaim({
            salon_id: salon._id,
            claimant_id: userId || null,
            whatsapp_number: phone,
            status: 'INITIATED',
            active: true,
            expires_at: new Date(now.getTime() + CLAIM_TTL_DAYS * 24 * 60 * 60 * 1000),
            ip,
            user_agent: req?.headers?.['user-agent'] || null,
            device_id: deviceId || null,
        });

        try {
            await claim.save();
        } catch (error) {
            if (error?.code === 11000) {
                throw new ClaimError(
                    'CLAIM_IN_PROGRESS',
                    'A claim is already in progress for this business.',
                    409
                );
            }
            throw error;
        }
    }

    await Salon.updateOne(
        { _id: salon._id, is_claimed: { $ne: true } },
        { $set: { claim_status: 'PENDING', claim_locked_until: claim.expires_at } }
    );

    const isNewClaim = claim.resend_count === 0 && claim.status === 'INITIATED';
    const otp = generateNumericOtp();
    const sendResult = await sendWhatsAppOtp(phone, otp, {
        req,
        userId,
        purpose: claim.resend_count > 0 ? 'claim_resend' : 'claim',
    });

    if (!sendResult?.success) {
        if (isNewClaim) {
            claim.status = 'FAILED';
            claim.active = false;
            await claim.save();
            await releaseSalon(salon._id);
        }
        if (sendResult?.blocked) {
            throw new ClaimError(
                'OTP_RATE_LIMITED',
                sendResult.message,
                429,
                {
                    blockedUntil: sendResult.blockedUntil,
                    retryAfter: sendResult.retryAfter,
                    scope: sendResult.scope,
                }
            );
        }
        throw new ClaimError(
            'OTP_SEND_FAILED',
            'Failed to send OTP via WhatsApp. Please try again.',
            502
        );
    }

    claim.otp_hash = hashOtp(otp);
    claim.otp_expires_at = otpExpiry();
    claim.otp_attempts = 0;
    claim.resend_count = (claim.resend_count || 0) + 1;
    claim.last_sent_at = new Date();
    claim.status = 'OTP_SENT';
    claim.whatsapp_uid = sendResult.uid || claim.whatsapp_uid;
    if (!claim.claim_token) claim.claim_token = generateClaimToken();
    await claim.save();

    await logAudit({
        actorType: userId ? 'USER' : 'SYSTEM',
        actorId: userId || null,
        action: claim.resend_count > 1 ? 'CLAIM_OTP_RESENT' : 'CLAIM_STARTED',
        entityType: 'SalonClaim',
        entityId: claim._id,
        metadata: {
            salonId: String(salon._id),
            resendCount: claim.resend_count,
            maskedPhone: maskPhone(phone),
        },
        ip,
    });

    if (userId) {
        await notifyClaimStarted(userId, salon);
    }

    await detectClaimAbuse({ userId, ip });

    return {
        claim,
        salon,
        phone,
        maskedPhone: maskPhone(phone),
    };
};

/**
 * Verify the OTP and, on success, transfer ownership atomically.
 */
export const verifyClaim = async ({
    claimId,
    claimToken,
    salonId,
    contactNo,
    otp,
    password,
    name,
    email,
    userId = null,
}) => {
    if (!otp || !/^\d{4,6}$/.test(String(otp))) {
        throw new ClaimError('INVALID_OTP_FORMAT', 'Invalid OTP format', 422);
    }

    let claim = null;

    if (claimId) {
        if (!isValidObjectId(claimId)) {
            throw new ClaimError('CLAIM_NOT_FOUND', 'Claim not found', 404);
        }
        claim = await SalonClaim.findById(claimId);
    } else {
        // Legacy clients only send the salon. Resolve the single active claim.
        const salon = await resolveSalon({ salonId, contactNo });
        if (salon) {
            claim = await SalonClaim.findOne({ salon_id: salon._id, active: true });
        }
    }

    if (!claim) {
        throw new ClaimError('CLAIM_NOT_FOUND', 'No active claim found. Please request a new OTP.', 404);
    }

    if (claimId && claim.claim_token) {
        if (!claimToken || !safeEqual(claim.claim_token, claimToken)) {
            throw new ClaimError('INVALID_CLAIM_TOKEN', 'This claim session is invalid. Please request a new OTP.', 403);
        }
    }

    if (!claim.active) {
        if (claim.status === 'APPROVED') {
            throw new ClaimError('ALREADY_CLAIMED', 'This business has already been claimed.', 409);
        }
        throw new ClaimError('CLAIM_NOT_ACTIVE', 'This claim is no longer active. Please start again.', 410);
    }

    if (claim.status !== 'OTP_SENT') {
        throw new ClaimError('INVALID_CLAIM_STATE', 'This claim is not waiting for an OTP.', 409);
    }

    const now = new Date();

    if (claim.expires_at && claim.expires_at < now) {
        claim.active = false;
        claim.status = 'EXPIRED';
        await claim.save();
        await releaseSalon(claim.salon_id);
        throw new ClaimError('CLAIM_EXPIRED', 'This claim has expired. Please start again.', 410);
    }

    if (!claim.otp_expires_at || claim.otp_expires_at < now) {
        throw new ClaimError('OTP_EXPIRED', 'OTP expired. Please request a new one.', 410);
    }

    // Increment attempts atomically so parallel guesses cannot exceed the cap.
    const updated = await SalonClaim.findOneAndUpdate(
        {
            _id: claim._id,
            active: true,
            status: 'OTP_SENT',
            otp_attempts: { $lt: OTP_POLICY.maxAttempts },
        },
        { $inc: { otp_attempts: 1 } },
        { new: true }
    );

    if (!updated) {
        await SalonClaim.updateOne(
            { _id: claim._id, active: true },
            { $set: { active: false, status: 'FAILED' } }
        );
        await releaseSalon(claim.salon_id);
        throw new ClaimError('TOO_MANY_ATTEMPTS', 'Too many invalid attempts. Please request a new OTP.', 429);
    }

    if (!otpMatches(otp, updated.otp_hash)) {
        if (updated.otp_attempts >= OTP_POLICY.maxAttempts) {
            updated.active = false;
            updated.status = 'FAILED';
            await updated.save();
            await releaseSalon(updated.salon_id);
            throw new ClaimError('TOO_MANY_ATTEMPTS', 'Too many invalid attempts. Please request a new OTP.', 429);
        }

        throw new ClaimError('INVALID_OTP', 'Invalid OTP. Please check and try again.', 400, {
            attempts: updated.otp_attempts,
            remaining: OTP_POLICY.maxAttempts - updated.otp_attempts,
        });
    }

    // A correct OTP must not burn attempts, otherwise a missing password or a
    // network retry could lock the claimant out of a valid code.
    updated.otp_attempts = 0;
    await updated.save();

    updated.status = 'OTP_VERIFIED';

    const salon = await Salon.findById(updated.salon_id);
    if (!salon) {
        throw new ClaimError('SALON_NOT_FOUND', 'Salon not found', 404);
    }

    if (salon.is_claimed && updated.claim_type !== 'TRANSFER') {
        updated.active = false;
        updated.status = 'FAILED';
        await updated.save();
        throw new ClaimError('ALREADY_CLAIMED', 'This business has already been claimed.', 409);
    }

    // Resolve the account that will own the listing.
    let user = updated.claimant_id ? await User.findById(updated.claimant_id) : null;
    let isNewUser = false;

    if (!user) {
        const phone = normalizePhone(updated.whatsapp_number);
        const placeholder = salon.user_id
            ? await User.findById(salon.user_id).select(
                'whatsapp_number imported otp_verified'
            )
            : null;

        // `salon.user_id` is a required placeholder on admin-created and
        // imported listings, so it may point at the admin who created the
        // listing rather than the business owner. It only counts as an
        // existing owner account when it is the authoritative owner pointer or
        // its phone matches the phone being claimed. Without this guard a
        // verified admin account blocks every claim on admin-created listings.
        const placeholderPhone = placeholder
            ? normalizePhone(placeholder.whatsapp_number)
            : { variants: [] };
        const placeholderIsRealOwner =
            Boolean(placeholder) &&
            (String(salon.owner_id || '') === String(placeholder._id) ||
                placeholderPhone.variants.some((variant) =>
                    phone.variants.includes(variant)
                ));

        if (
            updated.claim_type !== 'TRANSFER' &&
            placeholderIsRealOwner &&
            !placeholder.imported &&
            placeholder.otp_verified
        ) {
            throw new ClaimError(
                'LOGIN_REQUIRED',
                'An account already exists for this number. Please log in and claim from your account.',
                409
            );
        }

        user = await User.findOne({
            whatsapp_number: { $in: phone.variants },
            domain_type: 'salon',
        });

        if (
            updated.claim_type !== 'TRANSFER' &&
            user &&
            !user.imported &&
            user.otp_verified
        ) {
            throw new ClaimError(
                'LOGIN_REQUIRED',
                'An account already exists for this number. Please log in and claim from your account.',
                409
            );
        }

        if (!user) {
            user = new User({
                name: name && String(name).trim() ? String(name).trim() : (salon.salon_name || 'Salon Owner'),
                whatsapp_number: phone.normalized || updated.whatsapp_number,
                domain_type: 'salon',
                auth_provider: 'local',
                imported: false,
                otp_verified: true,
            });
            isNewUser = true;
        }
    }

    if (updated.claim_type === 'TRANSFER') {
        const mustActivate = isNewUser || user.imported || !user.otp_verified;

        if (mustActivate && (!password || String(password).length < 6)) {
            throw new ClaimError(
                'PASSWORD_REQUIRED',
                'A password of at least 6 characters is required to accept the transfer.',
                422
            );
        }

        if (mustActivate) user.password = password;
        user.imported = false;
        user.otp_verified = true;
        user.otp_attempts = 0;
        user.otp_expires_at = null;
        if (name && String(name).trim()) user.name = String(name).trim();
        if (email && String(email).trim()) user.email = String(email).trim();
        await user.save();

        updated.pending_owner_id = user._id;
        updated.status = 'COOLING';
        updated.cooling_until = new Date(Date.now() + TRANSFER_COOLING_DAYS * DAY_MS);
        updated.claim_token = null;
        await updated.save();

        await logAudit({
            actorType: 'USER',
            actorId: user._id,
            action: 'TRANSFER_COOLING_STARTED',
            entityType: 'SalonClaim',
            entityId: updated._id,
            metadata: {
                salonId: String(salon._id),
                from: String(updated.transfer_from_user_id || ''),
                to: String(user._id),
                coolingUntil: updated.cooling_until,
            },
            ip: updated.ip,
        });

        return {
            cooling: true,
            coolingUntil: updated.cooling_until,
            claim: updated,
            user,
        };
    }

    const mustSetPassword = isNewUser || user.imported || !user.otp_verified;

    if (mustSetPassword && (!password || String(password).length < 6)) {
        throw new ClaimError(
            'PASSWORD_REQUIRED',
            'A password of at least 6 characters is required to claim the business.',
            422
        );
    }

    if (mustSetPassword) user.password = password;
    user.imported = false;
    user.otp_verified = true;
    user.otp_attempts = 0;
    user.otp_expires_at = null;
    if (name && String(name).trim()) user.name = String(name).trim();
    if (email && String(email).trim()) user.email = String(email).trim();

    // Persist the activated account before ownership or document review. A
    // later reviewer needs a real user document to grant ownership to.
    await user.save();

    // Provision a wallet for accounts created through the claim flow. Never
    // block the claim if provisioning fails; it is retried lazily on read.
    try {
        await provisionUserWallet({
            userId: user._id,
            name: user.name,
            email: user.email,
            phone: user.whatsapp_number,
            applySignupBonus: isNewUser,
        });
    } catch (walletError) {
        logger.error({ err: walletError, userId: user._id }, 'Wallet provisioning failed during claim');
    }

    updated.claimant_id = user._id;

    const trust = await computeTrustScore({ salon, claimant: user });
    updated.trust_score = trust.score;
    updated.trust_breakdown = trust.breakdown;

    if (trust.path !== 'AUTO') {
        updated.status = 'DOCS_REQUIRED';
        updated.required_docs = trust.requiredDocs;
        await updated.save();

        await logAudit({
            actorType: 'SYSTEM',
            action: 'CLAIM_DOCS_REQUIRED',
            entityType: 'SalonClaim',
            entityId: updated._id,
            metadata: {
                salonId: String(salon._id),
                trustScore: trust.score,
                requiredDocs: trust.requiredDocs,
            },
            ip: updated.ip,
        });

        if (updated.claimant_id) {
            await notifyDocsRequired(updated.claimant_id, salon, trust.requiredDocs);
        }

        return { requiresDocuments: true, claim: updated, trust };
    }

    let claimedSalon;
    try {
        claimedSalon = await grantOwnership({
            salonId: salon._id,
            newOwnerId: user._id,
            reason: 'CLAIM_APPROVED',
            claimId: updated._id,
            actorId: user._id,
            actorType: 'USER',
            ip: updated.ip,
            freezeDays: 3,
        });
    } catch (error) {
        updated.active = false;
        updated.status = 'FAILED';
        await updated.save();
        throw error;
    }

    const { accessToken, refreshToken } = user.generateTokens();
    user.access_token = accessToken;
    user.refresh_token = refreshToken;
    await user.save();

    updated.status = 'APPROVED';
    updated.active = false;
    updated.decision_rule = 'WHATSAPP_OTP';
    updated.reviewed_at = new Date();
    updated.claim_token = null;
    await updated.save();

    return { user, salon: claimedSalon, accessToken, refreshToken };
};

export const cancelClaim = async ({ claimId, claimToken, userId = null }) => {
    if (!isValidObjectId(claimId)) {
        throw new ClaimError('CLAIM_NOT_FOUND', 'Claim not found', 404);
    }

    const claim = await SalonClaim.findById(claimId);

    if (!claim) {
        throw new ClaimError('CLAIM_NOT_FOUND', 'Claim not found', 404);
    }

    if (!claim.active) {
        throw new ClaimError('CLAIM_NOT_ACTIVE', 'This claim is already closed.', 409);
    }

    if (claim.claim_token && (!claimToken || !safeEqual(claim.claim_token, claimToken))) {
        throw new ClaimError('INVALID_CLAIM_TOKEN', 'This claim session is invalid.', 403);
    }

    if (claim.claimant_id && userId && String(claim.claimant_id) !== String(userId)) {
        throw new ClaimError('FORBIDDEN', 'You cannot cancel this claim.', 403);
    }

    claim.active = false;
    claim.status = 'CANCELLED';
    claim.claim_token = null;
    await claim.save();

    await releaseSalon(claim.salon_id);

    return claim;
};

export const expireClaims = async () => {
    const now = new Date();
    const expired = await SalonClaim.find({ active: true, expires_at: { $lt: now } })
        .select('_id salon_id')
        .lean();

    if (!expired.length) return { expired: 0 };

    await SalonClaim.updateMany(
        { _id: { $in: expired.map((item) => item._id) } },
        { $set: { active: false, status: 'EXPIRED' } }
    );

    await Salon.updateMany(
        {
            _id: { $in: expired.map((item) => item.salon_id) },
            is_claimed: { $ne: true },
            claim_status: 'PENDING',
        },
        { $set: { claim_status: 'UNCLAIMED', claim_locked_until: null } }
    );

    return { expired: expired.length };
};

export const getClaimStatus = async ({ salonId, contactNo, userId = null }) => {
    const salon = await resolveSalon({ salonId, contactNo });

    if (!salon) {
        throw new ClaimError('SALON_NOT_FOUND', 'Salon not found', 404);
    }

    const ownerPlaceholder = await User.findById(salon.user_id).select('whatsapp_number');
    const phone = getSalonPhone(salon, ownerPlaceholder);
    const activeClaim = await SalonClaim.findOne({ salon_id: salon._id, active: true })
        .select('_id status expires_at claimant_id')
        .lean();

    const claimableStatus = !['DISPUTED', 'SUSPENDED'].includes(
        salon.claim_status || 'UNCLAIMED'
    );

    return {
        salonId: salon._id,
        salon_name: salon.salon_name || '',
        is_claimed: Boolean(salon.is_claimed),
        claimed_at: salon.claimed_at || null,
        claim_status: salon.is_claimed
            ? 'VERIFIED'
            : (salon.claim_status || 'UNCLAIMED'),
        can_claim:
            !salon.is_claimed &&
            Boolean(phone) &&
            !activeClaim &&
            claimableStatus &&
            !salon.is_suppressed &&
            !salon.is_deleted,
        has_active_claim: Boolean(activeClaim),
        active_claim: activeClaim
            ? {
                id: activeClaim._id,
                status: activeClaim.status,
                expires_at: activeClaim.expires_at,
                mine: Boolean(
                    userId && activeClaim.claimant_id &&
                    String(activeClaim.claimant_id) === String(userId)
                ),
            }
            : null,
        whatsapp_number: phone ? maskPhone(phone) : '',
    };
};

export const hashDocument = (buffer) =>
    crypto.createHash('sha256').update(buffer).digest('hex');

const assertClaimAccess = (claim, { claimToken, userId }) => {
    if (claim.claim_token && (!claimToken || !safeEqual(claim.claim_token, claimToken))) {
        throw new ClaimError('INVALID_CLAIM_TOKEN', 'This claim session is invalid.', 403);
    }

    if (claim.claimant_id && userId && String(claim.claimant_id) !== String(userId)) {
        throw new ClaimError('FORBIDDEN', 'You cannot modify this claim.', 403);
    }
};

/**
 * Attach reviewer-facing documents to a claim that is waiting for them.
 * Files are uploaded by the controller; this only persists metadata.
 */
export const submitClaimDocuments = async ({
    claimId,
    claimToken,
    userId = null,
    documents = [],
    note = null,
    ip = null,
}) => {
    if (!isValidObjectId(claimId)) {
        throw new ClaimError('CLAIM_NOT_FOUND', 'Claim not found', 404);
    }

    const claim = await SalonClaim.findById(claimId);
    if (!claim) {
        throw new ClaimError('CLAIM_NOT_FOUND', 'Claim not found', 404);
    }

    if (!claim.active) {
        throw new ClaimError('CLAIM_NOT_ACTIVE', 'This claim is already closed.', 410);
    }

    assertClaimAccess(claim, { claimToken, userId });

    if (!['DOCS_REQUIRED', 'MORE_INFO_NEEDED'].includes(claim.status)) {
        throw new ClaimError(
            'INVALID_CLAIM_STATE',
            'This claim is not waiting for documents.',
            409
        );
    }

    const clean = (Array.isArray(documents) ? documents : [])
        .filter((doc) => doc && doc.file_url)
        .map((doc) => ({
            doc_type: doc.doc_type || 'OTHER',
            file_url: doc.file_url,
            file_hash: doc.file_hash || null,
            status: 'PENDING',
            reviewer_note: null,
            uploaded_at: new Date(),
        }));

    if (!clean.length) {
        throw new ClaimError('DOCUMENTS_REQUIRED', 'Upload at least one document.', 422);
    }

    const required = claim.required_docs || 1;
    if (claim.documents.length + clean.length < required) {
        throw new ClaimError(
            'DOCUMENTS_REQUIRED',
            `This claim needs ${required} document(s).`,
            422,
            { required, received: claim.documents.length + clean.length }
        );
    }

    for (const doc of clean) {
        if (doc.file_hash) {
            await flagDuplicateDocument({
                fileHash: doc.file_hash,
                claimId: claim._id,
                userId: claim.claimant_id,
            });
        }
    }

    claim.documents.push(...clean);
    claim.status = 'UNDER_REVIEW';
    claim.submitted_at = new Date();
    if (note) claim.claimant_statement = note;
    await claim.save();

    await logAudit({
        actorType: claim.claimant_id ? 'USER' : 'SYSTEM',
        actorId: claim.claimant_id,
        action: 'CLAIM_DOCUMENTS_SUBMITTED',
        entityType: 'SalonClaim',
        entityId: claim._id,
        metadata: {
            salonId: String(claim.salon_id),
            documents: clean.length,
            trustScore: claim.trust_score,
        },
        ip,
    });

    return claim;
};

export const listClaimsForReview = async ({
    status = 'UNDER_REVIEW',
    salonId = null,
    page = 1,
    limit = 20,
}) => {
    const query = {};
    if (status && status !== 'ALL') query.status = status;
    if (salonId) query.salon_id = salonId;

    const safeLimit = Math.min(Math.max(Number(limit) || 20, 1), 100);
    const safePage = Math.max(Number(page) || 1, 1);

    const [items, total] = await Promise.all([
        SalonClaim.find(query)
            .populate('salon_id', 'salon_name brand_name whatsapp_number claim_status is_claimed')
            .populate('claimant_id', 'name whatsapp_number email')
            .sort({ submitted_at: -1, createdAt: -1 })
            .skip((safePage - 1) * safeLimit)
            .limit(safeLimit)
            .lean(),
        SalonClaim.countDocuments(query),
    ]);

    return {
        items,
        total,
        page: safePage,
        limit: safeLimit,
        pages: Math.ceil(total / safeLimit) || 1,
    };
};

export const getClaimDetail = async (claimId) => {
    if (!isValidObjectId(claimId)) {
        throw new ClaimError('CLAIM_NOT_FOUND', 'Claim not found', 404);
    }

    const claim = await SalonClaim.findById(claimId)
        .populate('salon_id')
        .populate('claimant_id', 'name whatsapp_number email createdAt')
        .populate('reviewed_by', 'name email')
        .lean();

    if (!claim) {
        throw new ClaimError('CLAIM_NOT_FOUND', 'Claim not found', 404);
    }

    return claim;
};

export const getClaimsForUser = async ({ userId, page = 1, limit = 20 }) => {
    if (!userId) {
        throw new ClaimError('LOGIN_REQUIRED', 'Log in to view your claims.', 401);
    }

    const safeLimit = Math.min(Math.max(Number(limit) || 20, 1), 100);
    const safePage = Math.max(Number(page) || 1, 1);

    const [items, total] = await Promise.all([
        SalonClaim.find({ claimant_id: userId })
            .populate('salon_id', 'salon_name brand_name claim_status is_claimed')
            .sort({ createdAt: -1 })
            .skip((safePage - 1) * safeLimit)
            .limit(safeLimit)
            .lean(),
        SalonClaim.countDocuments({ claimant_id: userId }),
    ]);

    return {
        items,
        total,
        page: safePage,
        limit: safeLimit,
        pages: Math.ceil(total / safeLimit) || 1,
    };
};

/**
 * Admin decision for a claim that went through document review.
 * APPROVE -> ownership granted; REJECT -> claim closed; MORE_INFO -> claimant
 * can upload additional documents.
 */
export const reviewClaim = async ({
    claimId,
    adminId,
    decision,
    reason = null,
    ip = null,
}) => {
    if (!isValidObjectId(claimId)) {
        throw new ClaimError('CLAIM_NOT_FOUND', 'Claim not found', 404);
    }

    const claim = await SalonClaim.findById(claimId);
    if (!claim) {
        throw new ClaimError('CLAIM_NOT_FOUND', 'Claim not found', 404);
    }

    if (!claim.active) {
        throw new ClaimError('CLAIM_NOT_ACTIVE', 'This claim is already closed.', 410);
    }

    if (!['UNDER_REVIEW', 'DOCS_REQUIRED', 'MORE_INFO_NEEDED'].includes(claim.status)) {
        throw new ClaimError(
            'INVALID_CLAIM_STATE',
            'This claim is not waiting for review.',
            409
        );
    }

    if (decision === 'MORE_INFO') {
        claim.status = 'MORE_INFO_NEEDED';
        claim.reviewed_by = adminId;
        claim.reviewed_at = new Date();
        claim.reviewer_note = reason || 'More information is required.';
        // Make sure the follow-up upload passes the document count check even
        // for claims that were originally auto-approved without documents.
        claim.required_docs = claim.required_docs || 1;
        for (const doc of claim.documents || []) {
            if (!doc.reviewer_note) doc.reviewer_note = claim.reviewer_note;
        }
        await claim.save();

        await logAudit({
            actorType: 'ADMIN',
            actorId: adminId,
            action: 'CLAIM_MORE_INFO_REQUESTED',
            entityType: 'SalonClaim',
            entityId: claim._id,
            metadata: { salonId: String(claim.salon_id), note: claim.reviewer_note },
            ip,
        });

        if (claim.claimant_id) {
            await notifyDocsRequired(
                claim.claimant_id,
                { salon_name: '' },
                claim.required_docs
            );
        }

        return claim;
    }

    if (decision === 'REJECT') {
        claim.status = 'REJECTED';
        claim.active = false;
        claim.rejection_reason = reason || 'Claim rejected after review.';
        claim.reviewed_by = adminId;
        claim.reviewed_at = new Date();
        claim.claim_token = null;
        for (const doc of claim.documents || []) {
            if (doc.status !== 'REJECTED') {
                doc.status = 'REJECTED';
                doc.reviewer_note = doc.reviewer_note || claim.rejection_reason;
            }
        }
        await claim.save();

        await releaseSalon(claim.salon_id);

        await logAudit({
            actorType: 'ADMIN',
            actorId: adminId,
            action: 'CLAIM_REJECTED',
            entityType: 'SalonClaim',
            entityId: claim._id,
            metadata: { salonId: String(claim.salon_id), reason: claim.rejection_reason },
            ip,
        });

        if (claim.claimant_id) {
            await notifyClaimRejected(claim.claimant_id, { salon_name: '' }, claim.rejection_reason);
        }

        return claim;
    }

    if (decision !== 'APPROVE') {
        throw new ClaimError('INVALID_DECISION', 'Decision must be APPROVE, REJECT or MORE_INFO.', 422);
    }

    if (!claim.claimant_id) {
        throw new ClaimError(
            'CLAIMANT_MISSING',
            'This claim has no claimant account. Ask the claimant to restart the claim while logged in.',
            409
        );
    }

    let salon;
    try {
        salon = await grantOwnership({
            salonId: claim.salon_id,
            newOwnerId: claim.claimant_id,
            reason: 'CLAIM_APPROVED',
            claimId: claim._id,
            actorId: adminId,
            actorType: 'ADMIN',
            ip,
            freezeDays: 3,
            allowClaimed: claim.claim_type === 'TRANSFER',
        });
    } catch (error) {
        if (error instanceof ClaimError && error.code === 'ALREADY_CLAIMED') {
            claim.status = 'REJECTED';
            claim.active = false;
            claim.rejection_reason = 'The listing was claimed by someone else during review.';
            claim.reviewed_by = adminId;
            claim.reviewed_at = new Date();
            await claim.save();
        }
        throw error;
    }

    claim.status = 'APPROVED';
    claim.active = false;
    claim.decision_rule = 'ADMIN_REVIEW';
    claim.reviewed_by = adminId;
    claim.reviewed_at = new Date();
    claim.claim_token = null;
    for (const doc of claim.documents || []) {
        if (doc.status === 'PENDING') doc.status = 'APPROVED';
    }
    await claim.save();

    await logAudit({
        actorType: 'ADMIN',
        actorId: adminId,
        action: 'CLAIM_APPROVED',
        entityType: 'SalonClaim',
        entityId: claim._id,
        metadata: {
            salonId: String(claim.salon_id),
            claimantId: String(claim.claimant_id),
            trustScore: claim.trust_score,
        },
        ip,
    });

    return { claim, salon };
};

