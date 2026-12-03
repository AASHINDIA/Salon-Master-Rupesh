import express from 'express';
import {
    applyForJob,
    getJobApplications,
    getMyApplications,
    updateApplicationStatus,
    scheduleInterview,
    unlockApplicationContact
} from '../../Controller/JOB/jobApplicationController.js';
import { protect } from '../../Middlewares/authMiddleware/auth.js';
const router = express.Router();

// Candidate-specific routes
router.use(protect);

// Apply for a job
router.post('/jobs/:jobId/apply', protect, applyForJob);

// Get my applications
router.get('/my-applications', getMyApplications);

// Salon-specific routes
router.use(protect);

// Get applications for a specific job
router.get('/jobs/:jobId/applications', getJobApplications);

// Update application status
router.patch('/applications/:applicationId/status', updateApplicationStatus);

// Schedule interview
router.post('/applications/:applicationId/interview', scheduleInterview);

// Unlock application contact (wallet-based)
router.post('/applications/:applicationId/unlock', unlockApplicationContact);

export default router;