// routes/leads.routes.js
import express from "express";
import { protect, optionalAuth } from "../../Middlewares/authMiddleware/auth.js";

import {
    getEmployeeLeads,
    getEmployeeLeadById,
    createEmployeeLeads,
    getSalonLeads,
    getSalonLeadById,
    createSalonLeads,
    createLead,
    getAllLeads,
    exportLeads,
    unlockSalonLead,
    unlockEmployeeLead,
} from "../../Controller/leadsdata/Leadsdata.js";
const router = express.Router();

// Reads are public, but when a token is present we use it to reveal contacts
// the viewer has already unlocked.
router.use(optionalAuth);

/* Employee */
router.route("/employee-leads")
    .get(getEmployeeLeads)
    .post(createEmployeeLeads);

router.get("/employee-leads/:id", getEmployeeLeadById);

/* Salon */
router.route("/salon-leads")
    .get(getSalonLeads)
    .post(createSalonLeads);

router.get("/salon-leads/:id", getSalonLeadById);

router.post("/leads", createLead);
router.get("/leads", getAllLeads);
router.get("/export", exportLeads);

// Paid unlock (wallet) — requires authentication
router.post("/salon-leads/:id/unlock", protect, unlockSalonLead);
router.post("/employee-leads/:id/unlock", protect, unlockEmployeeLead);

export default router;
