import Salon from '../Modal/Salon/Salon.js';
import User from '../Modal/Users/User.js';
import SalonMember from '../Modal/Salon/SalonMember.js';
import OwnershipHistory from '../Modal/Salon/OwnershipHistory.js';
import { logAudit } from './auditService.js';
import {
    notifyClaimApproved,
    notifyOwnershipTransferred,
} from './notificationService.js';
import { ClaimError } from './claimError.js';

const DAY_MS = 24 * 60 * 60 * 1000;

export const invalidateSessions = async (userId) => {
    if (!userId) return;
    await User.updateOne(
        { _id: userId },
        { $unset: { access_token: 1, refresh_token: 1 } }
    );
};

export const upsertMember = async ({
    salonId,
    userId,
    role,
    isPrimary = false,
    status = 'ACTIVE',
    addedBy = null,
}) => {
    const existing = await SalonMember.findOne({
        salon_id: salonId,
        user_id: userId,
        active: true,
    });

    if (existing) {
        existing.role = role;
        existing.is_primary = isPrimary;
        existing.status = status;
        if (addedBy) existing.added_by = addedBy;
        return existing.save();
    }

    return SalonMember.create({
        salon_id: salonId,
        user_id: userId,
        role,
        is_primary: isPrimary,
        status,
        active: true,
        added_by: addedBy,
    });
};

export const revokePrimaryOwners = async (salonId, exceptUserId = null) => {
    const filter = {
        salon_id: salonId,
        role: 'OWNER',
        is_primary: true,
        active: true,
    };

    if (exceptUserId) {
        filter.user_id = { $ne: exceptUserId };
    }

    await SalonMember.updateMany(filter, {
        $set: { active: false, status: 'REVOKED', revoked_at: new Date() },
    });
};

export const revokeMember = async ({ salonId, userId, actorId = null }) => {
    const member = await SalonMember.findOne({
        salon_id: salonId,
        user_id: userId,
        active: true,
    });

    if (!member) {
        throw new ClaimError('MEMBER_NOT_FOUND', 'Team member not found.', 404);
    }

    if (member.role === 'OWNER' && member.is_primary) {
        throw new ClaimError(
            'CANNOT_REVOKE_PRIMARY_OWNER',
            'The primary owner cannot be removed. Transfer ownership first.',
            409
        );
    }

    member.active = false;
    member.status = 'REVOKED';
    member.revoked_at = new Date();
    await member.save();

    await logAudit({
        actorType: actorId ? 'USER' : 'SYSTEM',
        actorId,
        action: 'MEMBER_REVOKED',
        entityType: 'SalonMember',
        entityId: member._id,
        metadata: { salonId: String(salonId), userId: String(userId), role: member.role },
    });

    return member;
};

/**
 * Single ownership transition. Used by the OTP claim, admin approval, dispute
 * transfer and voluntary transfer so every path behaves the same way.
 */
export const grantOwnership = async ({
    salonId,
    newOwnerId,
    reason,
    claimId = null,
    disputeId = null,
    actorId = null,
    actorType = 'SYSTEM',
    ip = null,
    previousOwnerId = undefined,
    allowClaimed = false,
    freezeDays = 3,
}) => {
    const before = await Salon.findById(salonId).select('owner_id is_claimed').lean();
    if (!before) {
        throw new ClaimError('SALON_NOT_FOUND', 'Salon not found', 404);
    }

    const previous = previousOwnerId === undefined ? before.owner_id : previousOwnerId;
    const filter = allowClaimed
        ? { _id: salonId }
        : { _id: salonId, is_claimed: { $ne: true } };

    const salon = await Salon.findOneAndUpdate(
        filter,
        {
            $set: {
                is_claimed: true,
                claimed_at: new Date(),
                owner_id: newOwnerId,
                user_id: newOwnerId,
                claim_status: 'VERIFIED',
                // A listing that has a verified owner should be visible.
                listing_status: 'PUBLISHED',
                claim_locked_until: null,
                dispute_frozen: false,
                sensitive_frozen_until: new Date(Date.now() + freezeDays * DAY_MS),
            },
        },
        { new: true }
    );

    if (!salon) {
        throw new ClaimError('ALREADY_CLAIMED', 'This business has already been claimed.', 409);
    }

    await revokePrimaryOwners(salonId, newOwnerId);

    await upsertMember({
        salonId,
        userId: newOwnerId,
        role: 'OWNER',
        isPrimary: true,
        addedBy: actorId,
    });

    await OwnershipHistory.create({
        salon_id: salonId,
        from_user_id: previous || null,
        to_user_id: newOwnerId,
        reason,
        claim_id: claimId,
        dispute_id: disputeId,
        decided_by: actorId,
    });

    await logAudit({
        actorType,
        actorId,
        action: 'OWNERSHIP_GRANTED',
        entityType: 'Salon',
        entityId: salonId,
        metadata: {
            reason,
            from: previous ? String(previous) : null,
            to: String(newOwnerId),
            claimId: claimId ? String(claimId) : null,
            disputeId: disputeId ? String(disputeId) : null,
        },
        ip,
    });

    await notifyClaimApproved(newOwnerId, salon);

    if (previous && String(previous) !== String(newOwnerId)) {
        await invalidateSessions(previous);
        await notifyOwnershipTransferred(previous, salon);
    }

    return salon;
};

export const releaseSalon = async ({
    salonId,
    actorId = null,
    actorType = 'SYSTEM',
    reason = 'RELEASE',
    ip = null,
}) => {
    const salon = await Salon.findById(salonId).select('owner_id');
    if (!salon) {
        throw new ClaimError('SALON_NOT_FOUND', 'Salon not found', 404);
    }

    const previousOwner = salon.owner_id;

    await Salon.updateOne(
        { _id: salonId },
        {
            $set: {
                is_claimed: false,
                owner_id: null,
                claim_status: 'UNCLAIMED',
                claim_locked_until: null,
                sensitive_frozen_until: null,
                dispute_frozen: false,
            },
            $unset: { claimed_at: 1 },
        }
    );

    await SalonMember.updateMany(
        { salon_id: salonId, active: true },
        { $set: { active: false, status: 'REVOKED', revoked_at: new Date() } }
    );

    await OwnershipHistory.create({
        salon_id: salonId,
        from_user_id: previousOwner || null,
        to_user_id: null,
        reason: 'RELEASE',
        decided_by: actorId,
    });

    await logAudit({
        actorType,
        actorId,
        action: 'LISTING_RELEASED',
        entityType: 'Salon',
        entityId: salonId,
        metadata: { previousOwner: previousOwner ? String(previousOwner) : null, reason },
        ip,
    });

    if (previousOwner) {
        await invalidateSessions(previousOwner);
    }

    return { salonId, previousOwner };
};

/**
 * Make sure a claimed salon has a primary OWNER membership. Safe to call more
 * than once; used by signup, admin creation and profile creation.
 */
export const ensureOwnerMember = async (salon) => {
    if (!salon?._id || !salon.owner_id) return null;

    try {
        return await upsertMember({
            salonId: salon._id,
            userId: salon.owner_id,
            role: 'OWNER',
            isPrimary: true,
            status: 'ACTIVE',
        });
    } catch (error) {
        console.error('Owner membership backfill failed:', error.message);
        return null;
    }
};

export const getMembers = async (salonId) =>
    SalonMember.find({ salon_id: salonId, active: true })
        .populate('user_id', 'name whatsapp_number email')
        .sort({ role: 1, createdAt: 1 })
        .lean();
