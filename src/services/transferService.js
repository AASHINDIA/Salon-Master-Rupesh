import Salon from '../Modal/Salon/Salon.js';
import SalonClaim from '../Modal/Salon/SalonClaim.js';
import { sendWhatsAppOtp } from '../Utils/whatsapp.js';
import { normalizePhone } from './jobPostingImport.service.js';
import {
    OTP_POLICY,
    generateNumericOtp,
    hashOtp,
    otpExpiry,
    generateClaimToken,
    getClientIp,
    maskPhone,
    safeEqual,
} from './otpService.js';
import { ClaimError } from './claimError.js';
import { grantOwnership } from './ownershipService.js';
import { logAudit } from './auditService.js';
import { notifyUser } from './notificationService.js';

const CLAIM_TTL_DAYS = 7;
const DAY_MS = 24 * 60 * 60 * 1000;

const ownerOf = async (salonId, userId) => {
    const salon = await Salon.findById(salonId);
    if (!salon) {
        throw new ClaimError('SALON_NOT_FOUND', 'Salon not found', 404);
    }

    if (!userId || !salon.owner_id || String(salon.owner_id) !== String(userId)) {
        throw new ClaimError('FORBIDDEN', 'Only the current owner can transfer this business.', 403);
    }

    return salon;
};

/**
 * Voluntary transfer: the current owner sends an OTP to the new owner's phone.
 * The claim is a normal SalonClaim with claim_type TRANSFER so verification,
 * attempts and expiry reuse the same hardened path.
 */
export const startTransfer = async ({
    salonId,
    ownerId,
    newPhone,
    name = null,
    email = null,
    req = null,
}) => {
    const salon = await ownerOf(salonId, ownerId);

    const phone = normalizePhone(newPhone);
    if (!phone.normalized) {
        throw new ClaimError('INVALID_PHONE', 'Enter a valid WhatsApp number.', 422);
    }

    if (
        salon.whatsapp_number &&
        phone.variants.includes(String(salon.whatsapp_number))
    ) {
        throw new ClaimError(
            'SAME_OWNER_PHONE',
            'The new owner must use a different phone number.',
            422
        );
    }

    const active = await SalonClaim.findOne({ salon_id: salon._id, active: true });
    if (active) {
        throw new ClaimError(
            'CLAIM_IN_PROGRESS',
            'Another claim or transfer is already in progress for this business.',
            409
        );
    }

    const ip = getClientIp(req);
    const claim = new SalonClaim({
        salon_id: salon._id,
        claimant_id: null,
        whatsapp_number: phone.normalized,
        claim_type: 'TRANSFER',
        transfer_from_user_id: ownerId,
        method: 'WHATSAPP_OTP',
        status: 'INITIATED',
        active: true,
        expires_at: new Date(Date.now() + CLAIM_TTL_DAYS * DAY_MS),
        ip,
        user_agent: req?.headers?.['user-agent'] || null,
    });

    try {
        await claim.save();
    } catch (error) {
        if (error?.code === 11000) {
            throw new ClaimError(
                'CLAIM_IN_PROGRESS',
                'Another claim or transfer is already in progress for this business.',
                409
            );
        }
        throw error;
    }

    const otp = generateNumericOtp();
    const sendResult = await sendWhatsAppOtp(phone.normalized, otp, {
        req,
        userId: ownerId,
        purpose: 'transfer',
    });

    if (!sendResult?.success) {
        claim.status = 'FAILED';
        claim.active = false;
        await claim.save();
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
            'Failed to send the transfer OTP via WhatsApp. Please try again.',
            502
        );
    }

    claim.otp_hash = hashOtp(otp);
    claim.otp_expires_at = otpExpiry();
    claim.otp_attempts = 0;
    claim.resend_count = 1;
    claim.last_sent_at = new Date();
    claim.status = 'OTP_SENT';
    claim.whatsapp_uid = sendResult.uid || null;
    claim.claim_token = generateClaimToken();
    await claim.save();

    await logAudit({
        actorType: 'USER',
        actorId: ownerId,
        action: 'TRANSFER_OTP_SENT',
        entityType: 'SalonClaim',
        entityId: claim._id,
        metadata: {
            salonId: String(salon._id),
            maskedPhone: maskPhone(phone.normalized),
            name,
            email,
        },
        ip,
    });

    return {
        claim,
        salon,
        maskedPhone: maskPhone(phone.normalized),
    };
};

/**
 * Resend the transfer OTP with the same cooldown/resend caps as a claim.
 */
export const resendTransfer = async ({ claimId, claimToken, ownerId, req = null }) => {
    const claim = await SalonClaim.findById(claimId);
    if (!claim || claim.claim_type !== 'TRANSFER') {
        throw new ClaimError('CLAIM_NOT_FOUND', 'Transfer not found', 404);
    }

    if (!claim.active) {
        throw new ClaimError('CLAIM_NOT_ACTIVE', 'This transfer is already closed.', 410);
    }

    if (String(claim.transfer_from_user_id) !== String(ownerId)) {
        throw new ClaimError('FORBIDDEN', 'Only the current owner can resend this OTP.', 403);
    }

    if (!['INITIATED', 'OTP_SENT'].includes(claim.status)) {
        throw new ClaimError(
            'INVALID_CLAIM_STATE',
            'This transfer has already been accepted.',
            409
        );
    }

    if (claim.claim_token && (!claimToken || !safeEqual(claim.claim_token, claimToken))) {
        throw new ClaimError('INVALID_CLAIM_TOKEN', 'This transfer session is invalid.', 403);
    }

    if (claim.last_sent_at) {
        const elapsed = Date.now() - new Date(claim.last_sent_at).getTime();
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
        throw new ClaimError('RESEND_LIMIT', 'Too many OTP requests.', 429);
    }

    const otp = generateNumericOtp();
    const sendResult = await sendWhatsAppOtp(claim.whatsapp_number, otp, {
        req,
        userId: ownerId,
        purpose: 'transfer_resend',
    });
    if (!sendResult?.success) {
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
        throw new ClaimError('OTP_SEND_FAILED', 'Failed to send OTP via WhatsApp.', 502);
    }

    claim.otp_hash = hashOtp(otp);
    claim.otp_expires_at = otpExpiry();
    claim.otp_attempts = 0;
    claim.resend_count = (claim.resend_count || 0) + 1;
    claim.last_sent_at = new Date();
    claim.status = 'OTP_SENT';
    claim.whatsapp_uid = sendResult.uid || claim.whatsapp_uid;
    await claim.save();

    await logAudit({
        actorType: 'USER',
        actorId: ownerId,
        action: 'TRANSFER_OTP_RESENT',
        entityType: 'SalonClaim',
        entityId: claim._id,
        metadata: { salonId: String(claim.salon_id), resendCount: claim.resend_count },
        ip: getClientIp(req),
    });

    return claim;
};

/**
 * Cron: complete transfers whose cooling period has ended.
 */
export const completeCoolingTransfers = async () => {
    const now = new Date();

    const claims = await SalonClaim.find({
        active: true,
        claim_type: 'TRANSFER',
        status: 'COOLING',
        cooling_until: { $lte: now },
        pending_owner_id: { $ne: null },
    });

    let completed = 0;
    let failed = 0;

    for (const claim of claims) {
        try {
            await grantOwnership({
                salonId: claim.salon_id,
                newOwnerId: claim.pending_owner_id,
                reason: 'VOLUNTARY_TRANSFER',
                claimId: claim._id,
                actorId: claim.transfer_from_user_id,
                actorType: 'USER',
                ip: claim.ip,
                allowClaimed: true,
                previousOwnerId: claim.transfer_from_user_id,
                freezeDays: 3,
            });

            claim.status = 'APPROVED';
            claim.active = false;
            claim.decision_rule = 'TRANSFER_COOLING';
            claim.reviewed_at = new Date();
            await claim.save();

            completed += 1;
        } catch (error) {
            console.error('Transfer completion failed:', claim._id, error.message);
            claim.status = 'FAILED';
            claim.active = false;
            claim.rejection_reason = error.message;
            await claim.save();

            if (claim.transfer_from_user_id) {
                await notifyUser({
                    userId: claim.transfer_from_user_id,
                    title: 'Transfer failed',
                    message: 'The ownership transfer could not be completed.',
                    type: 'error',
                    data: { salonId: String(claim.salon_id), screen: 'team' },
                });
            }

            failed += 1;
        }
    }

    return { completed, failed };
};

/**
 * Owner cancels a pending transfer before the cooling period ends.
 */
export const cancelTransfer = async ({ claimId, ownerId, ip = null }) => {
    const claim = await SalonClaim.findById(claimId);
    if (!claim || claim.claim_type !== 'TRANSFER') {
        throw new ClaimError('CLAIM_NOT_FOUND', 'Transfer not found', 404);
    }

    if (!claim.active) {
        throw new ClaimError('CLAIM_NOT_ACTIVE', 'This transfer is already closed.', 410);
    }

    if (String(claim.transfer_from_user_id) !== String(ownerId)) {
        throw new ClaimError('FORBIDDEN', 'Only the current owner can cancel this transfer.', 403);
    }

    claim.status = 'CANCELLED';
    claim.active = false;
    claim.claim_token = null;
    await claim.save();

    await logAudit({
        actorType: 'USER',
        actorId: ownerId,
        action: 'TRANSFER_CANCELLED',
        entityType: 'SalonClaim',
        entityId: claim._id,
        metadata: { salonId: String(claim.salon_id) },
        ip,
    });

    return claim;
};

export const listTransfers = async (salonId) =>
    SalonClaim.find({ salon_id: salonId, claim_type: 'TRANSFER' })
        .sort({ createdAt: -1 })
        .lean();
