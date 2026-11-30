import express from 'express';
import rateLimit, { ipKeyGenerator } from 'express-rate-limit';
import multer from 'multer';

import { getSalonProfile, saveSalonProfile, getAllSalon } from '../../Controller/Salon/salonController.js';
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

const router = express.Router();

const storage = multer.memoryStorage(); // ✅ stores buffer in memory
const upload = multer({
    storage,
    limits: {
        fileSize: 5 * 1024 * 1024 // 5MB limit
    }
});

// Public claim endpoints - Optimized for public access
// The service also enforces per-phone limits and OTP attempt/resend caps.
const claimSendLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 30,  // Increased from 10 to allow more public claims
    standardHeaders: true,
    legacyHeaders: false,
    keyGenerator: (req) => ipKeyGenerator(req),
    message: { success: false, message: 'Too many OTP requests. Please try again later.' },
});

const claimVerifyLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 100, // Increased from 30 for more verification attempts
    standardHeaders: true,
    legacyHeaders: false,
    keyGenerator: (req) => ipKeyGenerator(req),
    message: { success: false, message: 'Too many attempts. Please try again later.' },
});

// More lenient limiter for checking status (read-only)
const claimStatusLimiter = rateLimit({
    windowMs: 1 * 60 * 1000,
    max: 60,
    standardHeaders: true,
    legacyHeaders: false,
    keyGenerator: (req) => ipKeyGenerator(req),
});

router.get('/getallsalon', getAllSalon);

// Public business-claim routes (OTP verified via WhatsApp)
router.post('/claim/send-otp', claimSendLimiter, optionalAuth, sendClaimOtp);
router.post('/claim/resend-otp', claimSendLimiter, optionalAuth, resendClaimOtp);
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

// Express claim - simplified endpoint that just needs salon ID or phone
// Returns claim status and starts claim if available
router.post('/claim/express', claimSendLimiter, optionalAuth, async (req, res) => {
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
            // For "already claimed" we return info instead of error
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

router.use(protect);
// router.use(roleCheck('salon'));

router.get('/claim/my', getMyClaims);

// Team management (owner / manager)
router.get('/team', listTeam);
router.post('/team', addTeamMember);
router.patch('/team/:userId', updateTeamMemberRole);
router.delete('/team/:userId', removeTeamMember);

// Voluntary ownership transfer
router.post('/transfer', initiateTransfer);
router.post('/transfer/resend', resendTransferOtp);
router.post('/transfer/cancel', cancelOwnershipTransfer);
router.get('/transfer', getTransfers);

// Ownership disputes
router.post('/disputes', createDispute);
router.get('/disputes', listSalonDisputes);
router.get('/disputes/:disputeId', getDispute);
router.post('/disputes/:disputeId/respond', respondToOwnershipDispute);
router.post('/disputes/:disputeId/withdraw', withdrawOwnershipDispute);

// Get salon profile
router.get('/', getSalonProfile);

// Create or update salon profile
router.post('/', upload.single('profile'), saveSalonProfile);

export default router;
