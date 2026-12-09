import express from 'express';
import { findJobsForWorker ,findWorkersForJob,getAllJobDetailsBySalon} from '../../Controller/FindJobWorker/FindJobAndWorker.js';
import { optionalAuth } from '../../Middlewares/authMiddleware/auth.js';
const router = express.Router();

// GET /api/matching/job/:jobId/workers - Find workers for a job post
router.get('/job/:jobId/workers', optionalAuth, findWorkersForJob);

// GET /api/matching/worker/:candidateId/jobs - Find jobs for a worker
router.get('/worker/:candidateId/jobs', optionalAuth, findJobsForWorker);

router.get('/getAllJobDetailsBySalon/:salonId', optionalAuth, getAllJobDetailsBySalon);

export default router;
