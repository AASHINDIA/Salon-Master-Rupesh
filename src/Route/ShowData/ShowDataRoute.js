import express from "express";
import { getAvailableCandidates, getJobPostings, getjobdeatils } from "../../Controller/ShowData/getCandidate.js";
import { optionalAuth } from "../../Middlewares/authMiddleware/auth.js";

const router = express.Router();

// GET /api/jobs?page=1&limit=10
router.get("/getcandidates", optionalAuth, getAvailableCandidates);
router.get("/getjob", optionalAuth, getJobPostings);
router.get("/getjob/:jobId", optionalAuth, getjobdeatils);

export default router;
