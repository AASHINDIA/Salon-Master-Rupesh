import express from 'express';
import {
    createJobPosting,
    getAllJobPostings,
    RequestForJobToSuggestedCandidates,
    getRecommendedJobs,
    getJobPostingById,
    updateJobPosting,
    closeJobPosting,
    getJobRequestsForCandidate,
    getRequestedCandidatesForSalon,
    getCandidateRequests,
    getSuggestedCandidates,
    bulkUploadJobPostings,
    featureJobPosting,
    getJobPostingQuota,
    getJobPostingPaymentStatus,
    payJobPostingWithWallet,
    payJobPostingWithFreePost,
    createJobPostingPaymentOrder,
    verifyJobPostingPayment,
    jobPostingPaymentWebhook,
    unlockCandidateContact,
    unlockJobSalonContact
} from '../../Controller/JOB/jobPostingController.js';
import { protect, roleCheck, authorizeDomain, optionalAuth } from '../../Middlewares/authMiddleware/auth.js';
import upload from '../../Middlewares/Uploadcsv/Uploadcsv.js';

const router = express.Router();

// Get all job postings (with pagination, search, and filters)
router.get('/', optionalAuth, getAllJobPostings);

// Razorpay webhook (public, signature verified inside the controller)
router.post('/payment/webhook', jobPostingPaymentWebhook);



// Salon-specific routes (require salon authentication)
router.use(protect);
// roleCheck('salon')

router.get('/getJobRequestsForCandidate', getJobRequestsForCandidate);
router.get('/getRequestedCandidatesForSalon', getRequestedCandidatesForSalon);

// Profile contact paywall: unlock an employee / salon profile once.
router.post('/candidates/:candidateId/unlock', protect, unlockCandidateContact);
router.post('/:id/unlock-contact', protect, unlockJobSalonContact);

// Monthly free-post allowance (must be declared before GET /:id).
router.get('/quota', protect, authorizeDomain('salon'), getJobPostingQuota);

// Create a new job posting (hidden until its posting fee is paid)
router.post('/', protect, authorizeDomain('salon') , createJobPosting);

// Job posting paywall: status, free post, wallet payment, direct Razorpay payment.
router.get('/:id/payment', protect, authorizeDomain('salon'), getJobPostingPaymentStatus);
router.post('/:id/payment/free', protect, authorizeDomain('salon'), payJobPostingWithFreePost);
router.post('/:id/payment/wallet', protect, authorizeDomain('salon'), payJobPostingWithWallet);
router.post('/:id/payment/order', protect, authorizeDomain('salon'), createJobPostingPaymentOrder);
router.post('/:id/payment/verify', protect, authorizeDomain('salon'), verifyJobPostingPayment);

// Bulk upload jobs for the logged-in salon
router.post(
    '/bulk-upload',
    protect,
    authorizeDomain('salon'),
    upload.single('file'),
    bulkUploadJobPostings
);
router.post('/suggestcandidate', getSuggestedCandidates);

router.post('/RequestForJobToSuggestedCandidates', RequestForJobToSuggestedCandidates);

router.get('/getCandidateRequests', getCandidateRequests);

// Update a job posting
router.put('/:id', updateJobPosting);

// Close a job posting
router.patch('/:id/close', closeJobPosting);

// Feature a job posting (wallet-based paid promotion)
router.post('/:id/feature', protect, authorizeDomain('salon'), featureJobPosting);

// Public routes (no role restriction)
router.use(protect);



// Get recommended jobs for candidate
router.get('/recommended', getRecommendedJobs);

// Get job posting by ID
router.get('/:id', getJobPostingById);

export default router;