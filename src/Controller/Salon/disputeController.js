import {
    openDispute,
    respondToDispute,
    withdrawDispute,
    listDisputesForSalon,
    getDisputeDetail,
} from '../../services/disputeService.js';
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

/**
 * POST /salon/disputes
 * Body: { salonId, reasonCode, statement?, evidence? }
 */
export const createDispute = async (req, res) => {
    try {
        const { salonId, reasonCode, statement, evidence } = req.body;

        const dispute = await openDispute({
            salonId,
            claimantId: req.user._id,
            reasonCode,
            statement,
            evidence,
            ip: req.ip,
        });

        return res.status(201).json({
            success: true,
            message: 'Dispute opened. The current owner has been notified.',
            data: {
                disputeId: dispute._id,
                status: dispute.status,
                ownerResponseDue: dispute.owner_response_due,
            },
        });
    } catch (error) {
        return respond(res, error, 'Unable to open dispute');
    }
};

/**
 * GET /salon/disputes?salonId=...
 */
export const listSalonDisputes = async (req, res) => {
    try {
        const disputes = await listDisputesForSalon({
            salonId: req.query.salonId,
            userId: req.user._id,
        });

        return res.status(200).json({ success: true, data: disputes });
    } catch (error) {
        return respond(res, error, 'Unable to load disputes');
    }
};

/**
 * GET /salon/disputes/:disputeId
 */
export const getDispute = async (req, res) => {
    try {
        const dispute = await getDisputeDetail(req.params.disputeId);

        if (
            String(dispute.claimant_id?._id || dispute.claimant_id) !== String(req.user._id) &&
            String(dispute.current_owner_id?._id || dispute.current_owner_id) !== String(req.user._id) &&
            !['admin', 'superadmin'].includes(req.user.domain_type)
        ) {
            return res.status(403).json({
                success: false,
                code: 'FORBIDDEN',
                message: 'You cannot view this dispute.',
            });
        }

        return res.status(200).json({ success: true, data: dispute });
    } catch (error) {
        return respond(res, error, 'Unable to load dispute');
    }
};

/**
 * POST /salon/disputes/:disputeId/respond
 * Body: { response: 'CONTEST' | 'ACCEPT' | 'CO_OWNER', statement? }
 */
export const respondToOwnershipDispute = async (req, res) => {
    try {
        const dispute = await respondToDispute({
            disputeId: req.params.disputeId,
            userId: req.user._id,
            response: req.body.response,
            statement: req.body.statement,
            ip: req.ip,
        });

        return res.status(200).json({
            success: true,
            message: 'Response recorded',
            data: {
                disputeId: dispute._id,
                status: dispute.status,
                resolution: dispute.resolution,
            },
        });
    } catch (error) {
        return respond(res, error, 'Unable to respond to dispute');
    }
};

/**
 * POST /salon/disputes/:disputeId/withdraw
 */
export const withdrawOwnershipDispute = async (req, res) => {
    try {
        const dispute = await withdrawDispute({
            disputeId: req.params.disputeId,
            userId: req.user._id,
            ip: req.ip,
        });

        return res.status(200).json({
            success: true,
            message: 'Dispute withdrawn',
            data: { disputeId: dispute._id, status: dispute.status },
        });
    } catch (error) {
        return respond(res, error, 'Unable to withdraw dispute');
    }
};
