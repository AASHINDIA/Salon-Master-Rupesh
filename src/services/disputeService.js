import Salon from '../Modal/Salon/Salon.js';
import Dispute from '../Modal/Salon/Dispute.js';
import SalonClaim from '../Modal/Salon/SalonClaim.js';
import { ClaimError } from './claimError.js';
import { grantOwnership, upsertMember, getMembers } from './ownershipService.js';
import { logAudit } from './auditService.js';
import { flagEntity } from './fraudService.js';
import {
    notifyDisputeOpened,
    notifyDisputeResolved,
    notifyUser,
} from './notificationService.js';

const OWNER_RESPONSE_DAYS = 3;
const DAY_MS = 24 * 60 * 60 * 1000;

const assertSalon = async (salonId) => {
    const salon = await Salon.findById(salonId);
    if (!salon) {
        throw new ClaimError('SALON_NOT_FOUND', 'Salon not found', 404);
    }
    return salon;
};

const isOwner = (salon, userId) =>
    Boolean(userId && salon.owner_id && String(salon.owner_id) === String(userId));

/**
 * Open an ownership dispute against a verified listing. Opening a dispute does
 * not change ownership; it freezes sensitive edits and starts the response
 * clock for the current owner.
 */
export const openDispute = async ({
    salonId,
    claimantId,
    reasonCode = 'I_AM_OWNER',
    statement = null,
    evidence = [],
    ip = null,
}) => {
    if (!claimantId) {
        throw new ClaimError('LOGIN_REQUIRED', 'Log in to open a dispute.', 401);
    }

    const salon = await assertSalon(salonId);

    if (!salon.is_claimed) {
        throw new ClaimError(
            'NOT_CLAIMED',
            'This listing is not claimed yet. Use the normal claim flow.',
            409
        );
    }

    if (isOwner(salon, claimantId)) {
        throw new ClaimError('ALREADY_OWNER', 'You already own this business.', 409);
    }

    const currentOwnerId = salon.owner_id || salon.user_id;
    if (!currentOwnerId) {
        throw new ClaimError(
            'NO_OWNER',
            'This listing has no owner on record. Please contact support.',
            409
        );
    }

    const existing = await Dispute.findOne({ salon_id: salon._id, open: true });
    if (existing) {
        throw new ClaimError(
            'DISPUTE_EXISTS',
            'There is already an open dispute for this business.',
            409
        );
    }

    const dispute = await Dispute.create({
        salon_id: salon._id,
        current_owner_id: currentOwnerId,
        claimant_id: claimantId,
        reason_code: reasonCode,
        claimant_statement: statement,
        owner_response_due: new Date(Date.now() + OWNER_RESPONSE_DAYS * DAY_MS),
        status: 'OPEN',
        open: true,
        evidence: (Array.isArray(evidence) ? evidence : [])
            .filter((item) => item && item.file_url)
            .map((item) => ({
                submitted_by: claimantId,
                party: 'CLAIMANT',
                doc_type: item.doc_type || 'OTHER',
                file_url: item.file_url,
                file_hash: item.file_hash || null,
                note: item.note || null,
            })),
    });

    await Salon.updateOne(
        { _id: salon._id },
        { $set: { dispute_frozen: true, claim_status: 'DISPUTED' } }
    );

    await logAudit({
        actorType: 'USER',
        actorId: claimantId,
        action: 'DISPUTE_OPENED',
        entityType: 'Dispute',
        entityId: dispute._id,
        metadata: {
            salonId: String(salon._id),
            ownerId: String(currentOwnerId),
            reasonCode,
        },
        ip,
    });

    await notifyDisputeOpened(currentOwnerId, salon);

    return dispute;
};

export const listDisputesForSalon = async ({ salonId, userId }) => {
    const salon = await assertSalon(salonId);

    if (!isOwner(salon, userId)) {
        const mine = await Dispute.findOne({
            salon_id: salon._id,
            claimant_id: userId,
        }).lean();

        if (!mine) {
            throw new ClaimError('FORBIDDEN', 'You cannot view disputes for this business.', 403);
        }
    }

    return Dispute.find({ salon_id: salon._id })
        .populate('claimant_id', 'name whatsapp_number')
        .populate('current_owner_id', 'name whatsapp_number')
        .sort({ createdAt: -1 })
        .lean();
};

export const listDisputesForAdmin = async ({ status = 'OPEN', page = 1, limit = 20 }) => {
    const query = {};
    if (status && status !== 'ALL') query.status = status;

    const safeLimit = Math.min(Math.max(Number(limit) || 20, 1), 100);
    const safePage = Math.max(Number(page) || 1, 1);

    const [items, total] = await Promise.all([
        Dispute.find(query)
            .populate('salon_id', 'salon_name brand_name is_claimed claim_status')
            .populate('claimant_id', 'name whatsapp_number')
            .populate('current_owner_id', 'name whatsapp_number')
            .sort({ createdAt: -1 })
            .skip((safePage - 1) * safeLimit)
            .limit(safeLimit)
            .lean(),
        Dispute.countDocuments(query),
    ]);

    return {
        items,
        total,
        page: safePage,
        limit: safeLimit,
        pages: Math.ceil(total / safeLimit) || 1,
    };
};

export const getDisputeDetail = async (disputeId) => {
    const dispute = await Dispute.findById(disputeId)
        .populate('salon_id')
        .populate('claimant_id', 'name whatsapp_number email createdAt')
        .populate('current_owner_id', 'name whatsapp_number email')
        .populate('resolved_by', 'name email')
        .lean();

    if (!dispute) {
        throw new ClaimError('DISPUTE_NOT_FOUND', 'Dispute not found', 404);
    }

    return dispute;
};

const closeDispute = async (dispute, { resolution, note, adminId, ip }) => {
    dispute.status = 'RESOLVED';
    dispute.open = false;
    dispute.resolution = resolution;
    dispute.resolution_note = note || null;
    dispute.resolved_by = adminId || null;
    dispute.resolved_at = new Date();
    await dispute.save();

    await Salon.updateOne(
        { _id: dispute.salon_id },
        { $set: { dispute_frozen: false, claim_status: 'VERIFIED' } }
    );

    await logAudit({
        actorType: adminId ? 'ADMIN' : 'SYSTEM',
        actorId: adminId || null,
        action: 'DISPUTE_RESOLVED',
        entityType: 'Dispute',
        entityId: dispute._id,
        metadata: {
            salonId: String(dispute.salon_id),
            resolution,
            note: note || null,
        },
        ip,
    });

    await notifyDisputeResolved(dispute.claimant_id, { salon_name: '' }, resolution);
    if (dispute.current_owner_id) {
        await notifyDisputeResolved(dispute.current_owner_id, { salon_name: '' }, resolution);
    }

    return dispute;
};

/**
 * The current owner responds to a dispute. ACCEPT and CO_OWNER take effect
 * immediately; CONTEST moves the dispute into review.
 */
export const respondToDispute = async ({
    disputeId,
    userId,
    response,
    statement = null,
    ip = null,
}) => {
    const dispute = await Dispute.findById(disputeId);
    if (!dispute) {
        throw new ClaimError('DISPUTE_NOT_FOUND', 'Dispute not found', 404);
    }

    if (!dispute.open) {
        throw new ClaimError('DISPUTE_CLOSED', 'This dispute is already resolved.', 410);
    }

    if (String(dispute.current_owner_id) !== String(userId)) {
        throw new ClaimError('FORBIDDEN', 'Only the current owner can respond.', 403);
    }

    if (!['CONTEST', 'ACCEPT', 'CO_OWNER'].includes(response)) {
        throw new ClaimError(
            'INVALID_RESPONSE',
            'Response must be CONTEST, ACCEPT or CO_OWNER.',
            422
        );
    }

    dispute.owner_response = response;
    dispute.owner_statement = statement || dispute.owner_statement;
    dispute.status = response === 'CONTEST' ? 'UNDER_REVIEW' : 'AWAITING_RESPONSES';
    await dispute.save();

    if (response === 'CONTEST') {
        await logAudit({
            actorType: 'USER',
            actorId: userId,
            action: 'DISPUTE_CONTESTED',
            entityType: 'Dispute',
            entityId: dispute._id,
            metadata: { salonId: String(dispute.salon_id) },
            ip,
        });
        return dispute;
    }

    if (response === 'CO_OWNER') {
        await upsertMember({
            salonId: dispute.salon_id,
            userId: dispute.claimant_id,
            role: 'OWNER',
            isPrimary: false,
            addedBy: userId,
        });

        await closeDispute(dispute, {
            resolution: 'CO_OWNERSHIP',
            note: statement || 'Owner accepted a co-ownership arrangement.',
            adminId: null,
            ip,
        });

        return dispute;
    }

    // ACCEPT: transfer ownership to the claimant.
    await grantOwnership({
        salonId: dispute.salon_id,
        newOwnerId: dispute.claimant_id,
        reason: 'DISPUTE_TRANSFER',
        disputeId: dispute._id,
        actorId: userId,
        actorType: 'USER',
        ip,
        allowClaimed: true,
        previousOwnerId: dispute.current_owner_id,
        freezeDays: 3,
    });

    await closeDispute(dispute, {
        resolution: 'OWNERSHIP_TRANSFERRED',
        note: statement || 'Owner accepted the ownership request.',
        adminId: null,
        ip,
    });

    return dispute;
};

/**
 * Admin decision. This is the only path that can override an owner who
 * contests a dispute.
 */
export const resolveDispute = async ({
    disputeId,
    adminId,
    resolution,
    note = null,
    ip = null,
}) => {
    const dispute = await Dispute.findById(disputeId);
    if (!dispute) {
        throw new ClaimError('DISPUTE_NOT_FOUND', 'Dispute not found', 404);
    }

    if (!dispute.open) {
        throw new ClaimError('DISPUTE_CLOSED', 'This dispute is already resolved.', 410);
    }

    if (!['OWNER_RETAINED', 'OWNERSHIP_TRANSFERRED', 'CO_OWNERSHIP', 'REJECTED_AS_ABUSE'].includes(resolution)) {
        throw new ClaimError('INVALID_RESOLUTION', 'Unknown dispute resolution.', 422);
    }

    if (resolution === 'OWNERSHIP_TRANSFERRED') {
        await grantOwnership({
            salonId: dispute.salon_id,
            newOwnerId: dispute.claimant_id,
            reason: 'DISPUTE_TRANSFER',
            disputeId: dispute._id,
            actorId: adminId,
            actorType: 'ADMIN',
            ip,
            allowClaimed: true,
            previousOwnerId: dispute.current_owner_id,
            freezeDays: 3,
        });
    }

    if (resolution === 'CO_OWNERSHIP') {
        await upsertMember({
            salonId: dispute.salon_id,
            userId: dispute.claimant_id,
            role: 'OWNER',
            isPrimary: false,
            addedBy: adminId,
        });
    }

    if (resolution === 'REJECTED_AS_ABUSE') {
        await flagEntity({
            entityType: 'USER',
            entityValue: String(dispute.claimant_id),
            reason: `Abusive ownership dispute ${dispute._id}`,
            severity: 'HIGH',
            createdBy: adminId,
        });

        await notifyUser({
            userId: dispute.claimant_id,
            title: 'Dispute rejected',
            message: 'Your ownership request was rejected as abusive.',
            type: 'error',
            data: { disputeId: String(dispute._id), screen: 'support' },
        });
    }

    return closeDispute(dispute, { resolution, note, adminId, ip });
};

export const withdrawDispute = async ({ disputeId, userId, ip = null }) => {
    const dispute = await Dispute.findById(disputeId);
    if (!dispute) {
        throw new ClaimError('DISPUTE_NOT_FOUND', 'Dispute not found', 404);
    }

    if (!dispute.open) {
        throw new ClaimError('DISPUTE_CLOSED', 'This dispute is already resolved.', 410);
    }

    if (String(dispute.claimant_id) !== String(userId)) {
        throw new ClaimError('FORBIDDEN', 'Only the claimant can withdraw this dispute.', 403);
    }

    dispute.status = 'WITHDRAWN';
    dispute.open = false;
    dispute.resolved_at = new Date();
    await dispute.save();

    await Salon.updateOne(
        { _id: dispute.salon_id },
        { $set: { dispute_frozen: false, claim_status: 'VERIFIED' } }
    );

    await logAudit({
        actorType: 'USER',
        actorId: userId,
        action: 'DISPUTE_WITHDRAWN',
        entityType: 'Dispute',
        entityId: dispute._id,
        metadata: { salonId: String(dispute.salon_id) },
        ip,
    });

    return dispute;
};

/**
 * Cron: escalate disputes the owner never answered, and expire stale ones.
 */
export const sweepDisputes = async () => {
    const now = new Date();

    const unanswered = await Dispute.find({
        open: true,
        owner_response: 'PENDING',
        owner_response_due: { $lt: now },
    });

    for (const dispute of unanswered) {
        dispute.owner_response = 'NO_RESPONSE';
        dispute.status = 'UNDER_REVIEW';
        await dispute.save();

        await logAudit({
            actorType: 'SYSTEM',
            action: 'DISPUTE_OWNER_NO_RESPONSE',
            entityType: 'Dispute',
            entityId: dispute._id,
            metadata: { salonId: String(dispute.salon_id) },
        });
    }

    return { escalated: unanswered.length };
};

export const getSalonTeam = getMembers;
export const findActiveClaimForSalon = (salonId) =>
    SalonClaim.findOne({ salon_id: salonId, active: true }).lean();
