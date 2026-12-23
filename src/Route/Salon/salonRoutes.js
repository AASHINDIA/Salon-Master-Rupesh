import express from 'express';
import rateLimit from 'express-rate-limit';
import multer from 'multer';
import { clientIpKey } from '../../Utils/clientIp.js';

import { getSalonProfile, saveSalonProfile, getAllSalon, getSalonById, unlockSalonContact } from '../../Controller/Salon/salonController.js';
import {
    sendClaimOtp,
    resendClaimOtp,
    verifyClaimOtp,
    uploadClaimDocuments,
    getMyClaims,
    getClaimStatus,
    cancelClaimRequest,
} from '../../Controller/Salon/claimController.js';
import { startClaim, ClaimError } from '../../services/claimService.js';
import {
    listTeam,
    addTeamMember,
    updateTeamMemberRole,
    removeTeamMember,
} from '../../Controller/Salon/teamController.js';
import {
    initiateTransfer,
    resendTransferOtp,
    cancelOwnershipTransfer,
    getTransfers,
} from '../../Controller/Salon/transferController.js';
import {
    createDispute,
    listSalonDisputes,
    getDispute,
    respondToOwnershipDispute,
    withdrawOwnershipDispute,
} from '../../Controller/Salon/disputeController.js';
import { protect, optionalAuth } from '../../Middlewares/authMiddleware/auth.js';
import { otpSendLimiter, slowDown } from '../../Middlewares/rateLimit.js';

const router = express.Router();

const storage = multer.memoryStorage();
const upload = multer({
    storage,
    limits: {
        fileSize: 5 * 1024 * 1024
    }
});

// OTP send routes: soft slow-down + generous IP backstop. Per-phone limits
// (4 / 5 min) and auto-expiring blocks are enforced in otpRateLimit.js.
const claimSendLimiter = [slowDown({ threshold: 8, maxDelayMs: 1500 }), otpSendLimiter];

const claimVerifyLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 100,
    standardHeaders: true,
    legacyHeaders: false,
    keyGenerator: clientIpKey,
    message: { success: false, message: 'Too many attempts. Please try again later.' },
});

const claimStatusLimiter = rateLimit({
    windowMs: 1 * 60 * 1000,
    max: 60,
    standardHeaders: true,
    legacyHeaders: false,
    keyGenerator: clientIpKey,
});

router.get('/getallsalon', optionalAuth, getAllSalon);

router.post('/claim/send-otp', ...claimSendLimiter, optionalAuth, sendClaimOtp);
router.post('/claim/resend-otp', ...claimSendLimiter, optionalAuth, resendClaimOtp);
router.post('/claim/verify-otp', claimVerifyLimiter, optionalAuth, verifyClaimOtp);
router.post(
    '/claim/documents',
    claimVerifyLimiter,
    optionalAuth,
    upload.array('documents', 5),
    uploadClaimDocuments
);
router.post('/claim/cancel', claimVerifyLimiter, optionalAuth, cancelClaimRequest);
router.get('/claim/status', claimStatusLimiter, optionalAuth, getClaimStatus);

router.post('/claim/express', ...claimSendLimiter, optionalAuth, async (req, res) => {
    try {
        const { salonId, contactNo } = req.body;

        if (!salonId && !contactNo) {
            return res.status(400).json({
                success: false,
                code: 'MISSING_IDENTIFIER',
                message: 'Provide either salonId or contactNo to start a claim'
            });
        }

        const result = await startClaim({
            salonId,
            contactNo,
            userId: req.user?._id || null,
            deviceId: req.body.deviceId,
            req,
        });

        return res.status(200).json({
            success: true,
            message: 'Claim started. OTP sent via WhatsApp.',
            data: {
                salonId: result.claim.salon_id,
                salon_name: result.salon?.salon_name || '',
                claimId: result.claim._id,
                claimToken: result.claim.claim_token,
                whatsapp_number: result.maskedPhone,
                otpSent: true,
                expiresIn: 600,
            },
        });
    } catch (error) {
        if (error instanceof ClaimError) {
            if (error.code === 'ALREADY_CLAIMED') {
                return res.status(200).json({
                    success: false,
                    code: error.code,
                    message: error.message,
                    data: { next: 'DISPUTE', ...error.data }
                });
            }
            return res.status(error.status).json({
                success: false,
                code: error.code,
                message: error.message,
                ...(error.data ? { data: error.data } : {}),
            });
        }
        console.error('Express claim error:', error);
        return res.status(500).json({
            success: false,
            message: 'Unable to start claim'
        });
    }
});

// Get salon details by ID
router.get('/:salonId', optionalAuth, async (req, res) => {
    try {
        const salonId = req.params.salonId;
        const salon = await getSalonById(salonId, req.user?._id || null);
        if (!salon) {
            return res.status(404).json({
                success: false,
                message: 'Salon not found'
            });
        }
        res.status(200).json({
            success: true,
            data: salon
        });
    } catch (error) {
        res.status(500).json({
            success: false,
            message: 'Server error',
            error: error.message
        });
    }
});

// Employee-side paywall: reveal a salon's phone/email/social links.
router.post('/:salonId/unlock-contact', protect, unlockSalonContact);

router.use(protect);

router.get('/claim/my', getMyClaims);

router.get('/team', listTeam);
router.post('/team', addTeamMember);
router.patch('/team/:userId', updateTeamMemberRole);
router.delete('/team/:userId', removeTeamMember);

router.post('/transfer', ...claimSendLimiter, initiateTransfer);
router.post('/transfer/resend', ...claimSendLimiter, resendTransferOtp);
router.post('/transfer/cancel', cancelOwnershipTransfer);
router.get('/transfer', getTransfers);

router.post('/disputes', createDispute);
router.get('/disputes', listSalonDisputes);
router.get('/disputes/:disputeId', getDispute);
router.post('/disputes/:disputeId/respond', respondToOwnershipDispute);
router.post('/disputes/:disputeId/withdraw', withdrawOwnershipDispute);

router.get('/', getSalonProfile);
router.post('/', upload.single('profile'), saveSalonProfile);

export default router;