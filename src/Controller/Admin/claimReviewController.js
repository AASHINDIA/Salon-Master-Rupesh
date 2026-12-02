import {
    listClaimsForReview,
    getClaimDetail,
    reviewClaim,
} from '../../services/claimService.js';
import {
    listDisputesForAdmin,
    getDisputeDetail,
    resolveDispute,
} from '../../services/disputeService.js';
import {
    setHighValue,
    assignFieldVerification,
    completeFieldVerification,
    listFieldVerifications,
    listFieldAgents,
    mergeSalons,
    listFraudFlags,
    createFraudFlag,
    resolveFraudFlag,
} from '../../services/verificationService.js';
import { ClaimError } from '../../services/claimError.js';

const respond = (res, error, fallback) => {
    if (error instanceof ClaimError) {
        return res.status(error.status).json({
            success: false,
            code: error.code,
            message: error.message,
            ...(error.data ? { data: error.data } : {}),
        });
    }

    console.error(fallback, error);
    return res.status(500).json({
        success: false,
        message: fallback,
        error: process.env.NODE_ENV === 'development' ? error.message : undefined,
    });
};

export const listClaims = async (req, res) => {
    try {
        const data = await listClaimsForReview({
            status: req.query.status || 'UNDER_REVIEW',
            salonId: req.query.salonId || null,
            page: req.query.page,
            limit: req.query.limit,
        });

        return res.status(200).json({ success: true, data });
    } catch (error) {
        return respond(res, error, 'Unable to list claims');
    }
};

export const getClaim = async (req, res) => {
    try {
        const data = await getClaimDetail(req.params.claimId);
        return res.status(200).json({ success: true, data });
    } catch (error) {
        return respond(res, error, 'Unable to load claim');
    }
};

/**
 * POST /admin/claims/:claimId/review
 * Body: { decision: 'APPROVE' | 'REJECT' | 'MORE_INFO', reason? }
 */
export const reviewClaimHandler = async (req, res) => {
    try {
        const result = await reviewClaim({
            claimId: req.params.claimId,
            adminId: req.user._id,
            decision: req.body.decision,
            reason: req.body.reason,
            ip: req.ip,
        });

        const claim = result.claim || result;

        return res.status(200).json({
            success: true,
            message: `Claim ${claim.status.toLowerCase()}`,
            data: {
                claimId: claim._id,
                status: claim.status,
                salonId: claim.salon_id,
            },
        });
    } catch (error) {
        return respond(res, error, 'Unable to review claim');
    }
};

export const listDisputes = async (req, res) => {
    try {
        const data = await listDisputesForAdmin({
            status: req.query.status || 'OPEN',
            page: req.query.page,
            limit: req.query.limit,
        });

        return res.status(200).json({ success: true, data });
    } catch (error) {
        return respond(res, error, 'Unable to list disputes');
    }
};

export const getDispute = async (req, res) => {
    try {
        const data = await getDisputeDetail(req.params.disputeId);
        return res.status(200).json({ success: true, data });
    } catch (error) {
        return respond(res, error, 'Unable to load dispute');
    }
};

/**
 * POST /admin/disputes/:disputeId/resolve
 * Body: { resolution, note? }
 */
export const resolveDisputeHandler = async (req, res) => {
    try {
        const dispute = await resolveDispute({
            disputeId: req.params.disputeId,
            adminId: req.user._id,
            resolution: req.body.resolution,
            note: req.body.note,
            ip: req.ip,
        });

        return res.status(200).json({
            success: true,
            message: 'Dispute resolved',
            data: {
                disputeId: dispute._id,
                status: dispute.status,
                resolution: dispute.resolution,
            },
        });
    } catch (error) {
        return respond(res, error, 'Unable to resolve dispute');
    }
};

export const setSalonHighValue = async (req, res) => {
    try {
        const salon = await setHighValue({
            salonId: req.params.salonId,
            adminId: req.user._id,
            isHighValue: req.body.isHighValue,
            ip: req.ip,
        });

        return res.status(200).json({
            success: true,
            data: { salonId: salon._id, is_high_value: salon.is_high_value },
        });
    } catch (error) {
        return respond(res, error, 'Unable to update listing');
    }
};

export const assignVerification = async (req, res) => {
    try {
        const verification = await assignFieldVerification({
            salonId: req.body.salonId,
            adminId: req.user._id,
            agentId: req.body.agentId,
            claimId: req.body.claimId || null,
            dueAt: req.body.dueAt || null,
            ip: req.ip,
        });

        return res.status(201).json({ success: true, data: verification });
    } catch (error) {
        return respond(res, error, 'Unable to assign field verification');
    }
};

export const listVerifications = async (req, res) => {
    try {
        // This router is admin/superadmin only, so an admin may filter by any
        // agent. A null agentId lists the whole queue.
        const data = await listFieldVerifications({
            agentId: req.query.agentId || null,
            status: req.query.status || 'ASSIGNED',
            page: req.query.page,
            limit: req.query.limit,
        });

        return res.status(200).json({ success: true, data });
    } catch (error) {
        return respond(res, error, 'Unable to list field verifications');
    }
};

export const listAgents = async (req, res) => {
    try {
        const agents = await listFieldAgents({ search: req.query.search || '' });
        return res.status(200).json({ success: true, data: agents });
    } catch (error) {
        return respond(res, error, 'Unable to list field agents');
    }
};

/**
 * POST /admin/verifications/:verificationId/complete
 * Body: { result, notes?, photos?, location? }
 */
export const completeVerification = async (req, res) => {
    try {
        const verification = await completeFieldVerification({
            verificationId: req.params.verificationId,
            agentId: req.user._id,
            result: req.body.result,
            notes: req.body.notes,
            photos: req.body.photos,
            location: req.body.location,
            ip: req.ip,
            actorIsAdmin: true,
        });

        return res.status(200).json({ success: true, data: verification });
    } catch (error) {
        return respond(res, error, 'Unable to complete field verification');
    }
};

/**
 * POST /admin/salons/merge
 * Body: { primaryId, duplicateId }
 */
export const mergeListings = async (req, res) => {
    try {
        const result = await mergeSalons({
            primaryId: req.body.primaryId,
            duplicateId: req.body.duplicateId,
            adminId: req.user._id,
            ip: req.ip,
        });

        return res.status(200).json({
            success: true,
            message: 'Listings merged',
            data: {
                primaryId: result.primary._id,
                duplicateId: result.duplicate._id,
            },
        });
    } catch (error) {
        return respond(res, error, 'Unable to merge listings');
    }
};

export const listFlags = async (req, res) => {
    try {
        const data = await listFraudFlags({
            active: req.query.active === undefined ? true : req.query.active,
            page: req.query.page,
            limit: req.query.limit,
        });

        return res.status(200).json({ success: true, data });
    } catch (error) {
        return respond(res, error, 'Unable to list fraud flags');
    }
};

export const addFraudFlag = async (req, res) => {
    try {
        const flag = await createFraudFlag({
            entityType: req.body.entityType,
            entityValue: req.body.entityValue,
            reason: req.body.reason,
            severity: req.body.severity,
            adminId: req.user._id,
            expiresAt: req.body.expiresAt,
            ip: req.ip,
        });

        return res.status(201).json({ success: true, data: flag });
    } catch (error) {
        return respond(res, error, 'Unable to create fraud flag');
    }
};

export const clearFraudFlag = async (req, res) => {
    try {
        const flag = await resolveFraudFlag({
            flagId: req.params.flagId,
            adminId: req.user._id,
            ip: req.ip,
        });

        return res.status(200).json({ success: true, data: flag });
    } catch (error) {
        return respond(res, error, 'Unable to clear fraud flag');
    }
};
