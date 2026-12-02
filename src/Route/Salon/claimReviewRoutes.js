import express from 'express';

import {
    listClaims,
    getClaim,
    reviewClaimHandler,
    listDisputes,
    getDispute,
    resolveDisputeHandler,
    setSalonHighValue,
    assignVerification,
    listVerifications,
    listAgents,
    completeVerification,
    mergeListings,
    listFlags,
    addFraudFlag,
    clearFraudFlag,
} from '../../Controller/Admin/claimReviewController.js';
import { protect, authorizeDomain } from '../../Middlewares/authMiddleware/auth.js';

const router = express.Router();

router.use(protect);
router.use(authorizeDomain('admin', 'superadmin'));

// Claim review queue
router.get('/claims', listClaims);
router.get('/claims/:claimId', getClaim);
router.post('/claims/:claimId/review', reviewClaimHandler);

// Ownership disputes
router.get('/disputes', listDisputes);
router.get('/disputes/:disputeId', getDispute);
router.post('/disputes/:disputeId/resolve', resolveDisputeHandler);

// Listing controls
router.post('/salons/:salonId/high-value', setSalonHighValue);
router.post('/salons/merge', mergeListings);

// Field verification
router.get('/claim-agents', listAgents);
router.post('/verifications', assignVerification);
router.get('/verifications', listVerifications);
router.post('/verifications/:verificationId/complete', completeVerification);

// Fraud flags
router.get('/fraud-flags', listFlags);
router.post('/fraud-flags', addFraudFlag);
router.post('/fraud-flags/:flagId/resolve', clearFraudFlag);

export default router;
