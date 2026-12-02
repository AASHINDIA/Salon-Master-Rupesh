import Salon from '../Modal/Salon/Salon.js';
import User from '../Modal/Users/User.js';
import SalonMember from '../Modal/Salon/SalonMember.js';
import SalonClaim from '../Modal/Salon/SalonClaim.js';
import JobPosting from '../Modal/JOB/JobPosting.js';
import FieldVerification from '../Modal/Salon/FieldVerification.js';
import FraudFlag from '../Modal/Fraud/FraudFlag.js';
import { ClaimError } from './claimError.js';
import { logAudit } from './auditService.js';
import { notifyUser } from './notificationService.js';

const isValidObjectId = (id) => /^[0-9a-fA-F]{24}$/.test(String(id || ''));

const assertSalon = async (salonId) => {
    if (!isValidObjectId(salonId)) {
        throw new ClaimError('SALON_NOT_FOUND', 'Salon not found', 404);
    }

    const salon = await Salon.findById(salonId);
    if (!salon) {
        throw new ClaimError('SALON_NOT_FOUND', 'Salon not found', 404);
    }
    return salon;
};

export const setHighValue = async ({ salonId, adminId, isHighValue, ip = null }) => {
    const salon = await assertSalon(salonId);

    salon.is_high_value = Boolean(isHighValue);
    await salon.save();

    await logAudit({
        actorType: 'ADMIN',
        actorId: adminId,
        action: 'SALON_HIGH_VALUE_UPDATED',
        entityType: 'Salon',
        entityId: salon._id,
        metadata: { isHighValue: salon.is_high_value },
        ip,
    });

    return salon;
};

export const assignFieldVerification = async ({
    salonId,
    adminId,
    agentId,
    claimId = null,
    dueAt = null,
    ip = null,
}) => {
    const salon = await assertSalon(salonId);

    if (!agentId) {
        throw new ClaimError('AGENT_REQUIRED', 'Select a field agent.', 422);
    }

    const agent = await User.findById(agentId).select('_id name domain_type isSuspended');
    if (!agent || agent.isSuspended) {
        throw new ClaimError('AGENT_NOT_FOUND', 'Field agent not found or suspended.', 404);
    }

    // The claim must belong to the listing being verified; otherwise a typo
    // would move an unrelated claim into the field-agent flow.
    if (claimId) {
        if (!isValidObjectId(claimId)) {
            throw new ClaimError('CLAIM_NOT_FOUND', 'Claim not found', 404);
        }

        const claim = await SalonClaim.findOne({ _id: claimId, salon_id: salon._id })
            .select('_id active')
            .lean();
        if (!claim) {
            throw new ClaimError(
                'CLAIM_NOT_FOUND',
                'That claim does not belong to this listing.',
                404
            );
        }
        if (!claim.active) {
            throw new ClaimError('CLAIM_NOT_ACTIVE', 'This claim is already closed.', 410);
        }
    }

    const existing = await FieldVerification.findOne({
        salon_id: salon._id,
        status: { $in: ['ASSIGNED', 'IN_PROGRESS'] },
    });

    if (existing) {
        throw new ClaimError(
            'VERIFICATION_EXISTS',
            'A field verification is already open for this listing.',
            409
        );
    }

    const verification = await FieldVerification.create({
        salon_id: salon._id,
        claim_id: claimId,
        agent_id: agentId,
        assigned_by: adminId,
        due_at: dueAt ? new Date(dueAt) : new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
    });

    if (claimId) {
        await SalonClaim.updateOne(
            { _id: claimId, active: true },
            { $set: { method: 'FIELD_AGENT' } }
        );
    }

    await logAudit({
        actorType: 'ADMIN',
        actorId: adminId,
        action: 'FIELD_VERIFICATION_ASSIGNED',
        entityType: 'FieldVerification',
        entityId: verification._id,
        metadata: { salonId: String(salon._id), agentId: String(agentId), claimId },
        ip,
    });

    await notifyUser({
        userId: agentId,
        title: 'New field verification',
        message: `Verify ${salon.salon_name || 'a salon listing'}.`,
        type: 'info',
        data: {
            verificationId: String(verification._id),
            salonId: String(salon._id),
            screen: 'field-verification',
        },
    });

    return verification;
};

export const completeFieldVerification = async ({
    verificationId,
    agentId,
    result,
    notes = null,
    photos = [],
    location = null,
    ip = null,
    actorIsAdmin = false,
}) => {
    if (!isValidObjectId(verificationId)) {
        throw new ClaimError('VERIFICATION_NOT_FOUND', 'Verification not found', 404);
    }

    const verification = await FieldVerification.findById(verificationId);
    if (!verification) {
        throw new ClaimError('VERIFICATION_NOT_FOUND', 'Verification not found', 404);
    }

    // Admins can close a verification on behalf of the assigned agent (for
    // example when the agent reports back outside the app). Agents can only
    // close their own assignment.
    if (!actorIsAdmin && String(verification.agent_id) !== String(agentId)) {
        throw new ClaimError('FORBIDDEN', 'This verification is assigned to another agent.', 403);
    }

    if (['COMPLETED', 'CANCELLED'].includes(verification.status)) {
        throw new ClaimError('VERIFICATION_CLOSED', 'This verification is already closed.', 410);
    }

    if (!['VERIFIED', 'NOT_FOUND', 'MISMATCH', 'REFUSED'].includes(result)) {
        throw new ClaimError('INVALID_RESULT', 'Unknown verification result.', 422);
    }

    verification.status = 'COMPLETED';
    verification.result = result;
    verification.notes = notes;
    verification.visited_at = new Date();
    verification.photos = (Array.isArray(photos) ? photos : [])
        .filter((photo) => photo && photo.file_url)
        .map((photo) => ({
            file_url: photo.file_url,
            file_hash: photo.file_hash || null,
            uploaded_at: new Date(),
        }));

    if (location && location.lat != null && location.lng != null) {
        verification.location = { lat: Number(location.lat), lng: Number(location.lng) };
    }

    await verification.save();

    if (verification.claim_id) {
        if (result === 'VERIFIED') {
            await SalonClaim.updateOne(
                { _id: verification.claim_id, active: true },
                { $set: { status: 'UNDER_REVIEW', method: 'FIELD_AGENT' } }
            );
        } else {
            await SalonClaim.updateOne(
                { _id: verification.claim_id, active: true },
                {
                    $set: {
                        status: 'MORE_INFO_NEEDED',
                        method: 'FIELD_AGENT',
                        reviewer_note: `Field agent result: ${result}. ${notes || ''}`.trim(),
                    },
                }
            );
        }
    }

    await logAudit({
        actorType: actorIsAdmin ? 'ADMIN' : 'USER',
        actorId: agentId,
        action: 'FIELD_VERIFICATION_COMPLETED',
        entityType: 'FieldVerification',
        entityId: verification._id,
        metadata: {
            salonId: String(verification.salon_id),
            claimId: verification.claim_id ? String(verification.claim_id) : null,
            result,
            completedOnBehalf: actorIsAdmin,
        },
        ip,
    });

    return verification;
};

export const listFieldVerifications = async ({ agentId = null, status = 'ASSIGNED', page = 1, limit = 20 }) => {
    const query = {};
    if (agentId) query.agent_id = agentId;
    if (status && status !== 'ALL') query.status = status;

    const safeLimit = Math.min(Math.max(Number(limit) || 20, 1), 100);
    const safePage = Math.max(Number(page) || 1, 1);

    const [items, total] = await Promise.all([
        FieldVerification.find(query)
            .populate('salon_id', 'salon_name brand_name address contact_number')
            .populate('agent_id', 'name whatsapp_number')
            .sort({ due_at: 1, createdAt: -1 })
            .skip((safePage - 1) * safeLimit)
            .limit(safeLimit)
            .lean(),
        FieldVerification.countDocuments(query),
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
 * Merge a duplicate listing into a primary one. The duplicate keeps its row for
 * historical links but is hidden and released; members and jobs move over.
 */
export const mergeSalons = async ({ primaryId, duplicateId, adminId, ip = null }) => {
    if (String(primaryId) === String(duplicateId)) {
        throw new ClaimError('INVALID_MERGE', 'Choose two different listings.', 422);
    }

    const [primary, duplicate] = await Promise.all([
        assertSalon(primaryId),
        assertSalon(duplicateId),
    ]);

    if (duplicate.merged_into) {
        throw new ClaimError('ALREADY_MERGED', 'This listing was already merged.', 409);
    }

    if (duplicate.owner_id) {
        throw new ClaimError(
            'MERGE_OWNED_LISTING',
            'Release or transfer the duplicate listing before merging it.',
            409
        );
    }

    const members = await SalonMember.find({ salon_id: duplicate._id, active: true });

    for (const member of members) {
        const exists = await SalonMember.findOne({
            salon_id: primary._id,
            user_id: member.user_id,
            active: true,
        });

        if (!exists) {
            member.salon_id = primary._id;
            await member.save();
        } else {
            member.active = false;
            member.status = 'REVOKED';
            member.revoked_at = new Date();
            await member.save();
        }
    }

    await JobPosting.updateMany(
        { salon_id: duplicate._id },
        { $set: { salon_id: primary._id } }
    );

    duplicate.merged_into = primary._id;
    duplicate.is_deleted = true;
    duplicate.is_claimed = false;
    duplicate.owner_id = null;
    duplicate.claim_status = 'UNCLAIMED';
    await duplicate.save();

    await logAudit({
        actorType: 'ADMIN',
        actorId: adminId,
        action: 'SALON_MERGED',
        entityType: 'Salon',
        entityId: primary._id,
        metadata: { primaryId: String(primary._id), duplicateId: String(duplicate._id) },
        ip,
    });

    return { primary, duplicate };
};

export const FRAUD_ENTITY_TYPES = ['USER', 'SALON', 'PHONE', 'EMAIL', 'IP', 'DEVICE', 'DOC_HASH'];
export const FRAUD_SEVERITIES = ['LOW', 'MEDIUM', 'HIGH', 'CRITICAL'];

export const createFraudFlag = async ({
    entityType,
    entityValue,
    reason,
    severity = 'MEDIUM',
    adminId = null,
    expiresAt = null,
    ip = null,
}) => {
    const value = String(entityValue || '').trim();
    const flagReason = String(reason || '').trim();

    if (!entityType || !value || !flagReason) {
        throw new ClaimError('INVALID_FLAG', 'entityType, entityValue and reason are required.', 422);
    }

    const type = String(entityType).toUpperCase();
    const level = String(severity || 'MEDIUM').toUpperCase();

    if (!FRAUD_ENTITY_TYPES.includes(type)) {
        throw new ClaimError(
            'INVALID_ENTITY_TYPE',
            `entityType must be one of ${FRAUD_ENTITY_TYPES.join(', ')}.`,
            422
        );
    }

    if (!FRAUD_SEVERITIES.includes(level)) {
        throw new ClaimError(
            'INVALID_SEVERITY',
            `severity must be one of ${FRAUD_SEVERITIES.join(', ')}.`,
            422
        );
    }

    let expires = null;
    if (expiresAt) {
        expires = new Date(expiresAt);
        if (Number.isNaN(expires.getTime())) {
            throw new ClaimError('INVALID_EXPIRY', 'expiresAt must be a valid date.', 422);
        }
    }

    const flag = await FraudFlag.create({
        entity_type: type,
        entity_value: value,
        reason: flagReason,
        severity: level,
        created_by: adminId,
        expires_at: expires,
    });

    await logAudit({
        actorType: 'ADMIN',
        actorId: adminId,
        action: 'FRAUD_FLAG_CREATED',
        entityType: 'FraudFlag',
        entityId: flag._id,
        metadata: {
            entityType: type,
            entityValue: value,
            reason: flagReason,
            severity: level,
        },
        ip,
    });

    return flag;
};

/**
 * Users that can be assigned a physical verification. The field-agent app is
 * not part of this repo, so admins pick any active admin/sales/worker account.
 */
export const listFieldAgents = async ({ search = '' } = {}) => {
    const query = {
        domain_type: { $in: ['admin', 'sales', 'worker'] },
        isSuspended: { $ne: true },
    };

    if (search) {
        query.$or = [
            { name: { $regex: search, $options: 'i' } },
            { whatsapp_number: { $regex: search, $options: 'i' } },
            { email: { $regex: search, $options: 'i' } },
        ];
    }

    return User.find(query)
        .select('_id name email whatsapp_number domain_type')
        .sort({ name: 1 })
        .limit(200)
        .lean();
};

export const listFraudFlags = async ({ active = true, page = 1, limit = 20 }) => {
    const query = {};
    const normalized =
        typeof active === 'string' ? active.toUpperCase() : active;

    if (normalized !== 'ALL') {
        query.active = normalized === true || normalized === 'TRUE';
    }

    const safeLimit = Math.min(Math.max(Number(limit) || 20, 1), 100);
    const safePage = Math.max(Number(page) || 1, 1);

    const [items, total] = await Promise.all([
        FraudFlag.find(query)
            .sort({ createdAt: -1 })
            .skip((safePage - 1) * safeLimit)
            .limit(safeLimit)
            .lean(),
        FraudFlag.countDocuments(query),
    ]);

    return {
        items,
        total,
        page: safePage,
        limit: safeLimit,
        pages: Math.ceil(total / safeLimit) || 1,
    };
};

export const resolveFraudFlag = async ({ flagId, adminId, ip = null }) => {
    if (!isValidObjectId(flagId)) {
        throw new ClaimError('FLAG_NOT_FOUND', 'Fraud flag not found', 404);
    }

    const flag = await FraudFlag.findById(flagId);
    if (!flag) {
        throw new ClaimError('FLAG_NOT_FOUND', 'Fraud flag not found', 404);
    }

    if (!flag.active) {
        return flag;
    }

    flag.active = false;
    await flag.save();

    await logAudit({
        actorType: 'ADMIN',
        actorId: adminId,
        action: 'FRAUD_FLAG_CLEARED',
        entityType: 'FraudFlag',
        entityId: flag._id,
        metadata: { entityType: flag.entity_type, entityValue: flag.entity_value },
        ip,
    });

    return flag;
};
