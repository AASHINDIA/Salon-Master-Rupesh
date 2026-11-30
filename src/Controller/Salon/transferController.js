import {
    startTransfer,
    resendTransfer,
    cancelTransfer,
    listTransfers,
} from '../../services/transferService.js';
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
 * POST /salon/transfer
 * Body: { salonId, newPhone, name?, email? }
 */
export const initiateTransfer = async (req, res) => {
    try {
        const { salonId, newPhone, name, email } = req.body;

        const result = await startTransfer({
            salonId,
            ownerId: req.user._id,
            newPhone,
            name,
            email,
            req,
        });

        return res.status(200).json({
            success: true,
            message: 'Transfer OTP sent to the new owner',
            data: {
                claimId: result.claim._id,
                claimToken: result.claim.claim_token,
                whatsapp_number: result.maskedPhone,
                expiresIn: 600,
                coolingDays: 2,
            },
        });
    } catch (error) {
        return respond(res, error, 'Unable to start ownership transfer');
    }
};

/**
 * POST /salon/transfer/resend
 * Body: { claimId, claimToken }
 */
export const resendTransferOtp = async (req, res) => {
    try {
        const { claimId, claimToken } = req.body;

        const claim = await resendTransfer({
            claimId,
            claimToken,
            ownerId: req.user._id,
            req,
        });

        return res.status(200).json({
            success: true,
            message: 'Transfer OTP resent',
            data: {
                claimId: claim._id,
                expiresIn: 600,
                resendCount: claim.resend_count,
            },
        });
    } catch (error) {
        return respond(res, error, 'Unable to resend transfer OTP');
    }
};

/**
 * POST /salon/transfer/cancel
 * Body: { claimId }
 */
export const cancelOwnershipTransfer = async (req, res) => {
    try {
        const claim = await cancelTransfer({
            claimId: req.body.claimId,
            ownerId: req.user._id,
            ip: req.ip,
        });

        return res.status(200).json({
            success: true,
            message: 'Transfer cancelled',
            data: { claimId: claim._id, status: claim.status },
        });
    } catch (error) {
        return respond(res, error, 'Unable to cancel transfer');
    }
};

/**
 * GET /salon/transfer?salonId=...
 */
export const getTransfers = async (req, res) => {
    try {
        const salonId = req.query.salonId;
        const transfers = await listTransfers(salonId);

        return res.status(200).json({ success: true, data: transfers });
    } catch (error) {
        return respond(res, error, 'Unable to load transfers');
    }
};
