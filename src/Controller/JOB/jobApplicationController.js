import Candidate from '../../Modal/Candidate/Candidate.js';
import JobPosting from '../../Modal/JOB/JobPosting.js';
import JobApplication from '../../Modal/JOB/JobApplication.js';
import Salon from '../../Modal/Salon/Salon.js';
import mongoose from 'mongoose';
import { maskPhone, maskEmail, maskName as maskNameUtil, maskSocialLinks } from '../../Utils/maskContact.js';
import { unlock, hasAccess, resolvePrice } from '../../services/paywallService.js';
// Apply for Job
export const applyForJob = async (req, res) => {
    const session = await mongoose.startSession();
    try {
        session.startTransaction();

        const candidate = await Candidate.findOne({ user_id: req.user._id }).session(session);
        if (!candidate) {
            await session.abortTransaction();
            session.endSession();
            return res.status(404).json({ success: false, message: 'Candidate profile not found' });
        }

        const job = await JobPosting.findById(req.params.jobId).session(session);

        if (!job) {
            await session.abortTransaction();
            session.endSession();
            return res.status(404).json({ success: false, message: 'Job not found or closed' });
        }

        // Check if already applied
        const existingApplication = await JobApplication.findOne({
            candidate_id: candidate._id,
            job_id: job._id
        }).session(session);

        if (existingApplication) {
            await session.abortTransaction();
            session.endSession();
            return res.status(400).json({ success: false, message: 'Already applied to this job' });
        }

        // Safe defaults for missing fields
        const requiredSkills = Array.isArray(job.required_skills) ? job.required_skills : [];
        const genderPreference = job.gender_preference || "Any";

        // Calculate match score
        const matchedSkills = requiredSkills.filter(skill =>
            candidate.skills.includes(skill)
        );

        // Create application
        const application = new JobApplication({
            candidate_id: candidate._id,
            job_id: job._id,
            cover_message: req.body.cover_message || "",
            expected_salary: req.body.expected_salary || null,
            availability: req.body.availability || null,
            gender_match: genderPreference === 'Any' || genderPreference === candidate.gender,
            status: 'Applied'
        });

        await application.save({ session });
        await session.commitTransaction();
        session.endSession();

        return res.status(201).json({ success: true, data: application });

    } catch (error) {
        await session.abortTransaction();
        session.endSession();
        console.error("❌ applyForJob error:", error);  // 👈 Add this to debug
        return res.status(500).json({
            success: false,
            message: 'Error applying for job',
            error: error.message
        });
    }
};



// Get Applications for Job (Salon View)
// Get Job Applications (Salon View)
const maskNumber = (number) => maskPhone(number);
const maskName = maskNameUtil;

// ---------------- Salon View ----------------
export const getJobApplications = async (req, res) => {
    try {
        const salon = await Salon.findOne({ user_id: req.user._id });
        if (!salon) {
            return res.status(404).json({ success: false, message: "Salon not found" });
        }

        const job = await JobPosting.findOne({
            _id: req.params.jobId,
            salon_id: salon._id,
        });
        if (!job) {
            return res.status(404).json({ success: false, message: "Job not found for this salon" });
        }

        const { status } = req.query;
        const query = { job_id: job._id };
        if (status) query.status = status;

        const rawApplications = await JobApplication.find(query)
            .populate({
                path: "candidate_id",
                select: "name contact_no gender skills experience portfolio_links user_id",
                populate: { path: "user_id", select: "email" },
            })
            .populate({
                path: "job_id",
                select: "job_title location",
            })
            .sort({ skill_match_score: -1, application_date: -1 });

        // Price is the same for every application of this type (the catalogue
        // and env default are global), so resolve it once instead of per row.
        const defaultUnlockPricePaise = await resolvePrice({
            resourceType: 'JOB_APPLICATION_CONTACT',
        });

        // Mask contact details unless the applicant is Hired or the salon has
        // paid to unlock this application. Phone + email + social links are
        // revealed together by a single entitlement.
        const applications = await Promise.all(
            rawApplications.map(async (app) => {
                const candidate = app.candidate_id;
                const isHired = app.status === "Hired";

                const entitlement = isHired
                    ? null
                    : await hasAccess(salon.user_id, 'JOB_APPLICATION_CONTACT', app._id);
                const reveal = isHired || Boolean(entitlement);

                const email = candidate?.user_id?.email || "";

                const portfolioLinks = Array.isArray(candidate?.portfolio_links)
                    ? candidate.portfolio_links
                    : [];

                return {
                    _id: app._id,
                    candidate_name: reveal ? (candidate?.name || "") : maskName(candidate?.name),
                    whatsapp_number: reveal ? (candidate?.contact_no || "") : maskNumber(candidate?.contact_no),
                    email: reveal ? email : maskEmail(email),
                    social_links: reveal ? portfolioLinks : maskSocialLinks(portfolioLinks),
                    gender: candidate?.gender || "",
                    skills: candidate?.skills || [],
                    experience: candidate?.experience || 0,
                    job_title: app.job_id?.job_title || "",
                    location: app.job_id?.location || "",
                    status: app.status,
                    application_date: app.application_date,
                    skill_match_score: app.skill_match_score,
                    is_unlocked: reveal,
                    unlocked_via: isHired ? 'HIRED' : (entitlement?.granted_via || null),
                    unlock_price_paise: reveal ? 0 : defaultUnlockPricePaise,
                };
            })
        );

        res.status(200).json({
            success: true,
            data: applications,
            total: applications.length,
        });
    } catch (error) {
        console.error("Error fetching applications:", error);
        res.status(500).json({
            success: false,
            message: "Error fetching applications",
            error: error.message,
        });
    }
};

// ---------------- Candidate View ----------------
export const getMyApplications = async (req, res) => {
    try {
        const candidate = await Candidate.findOne({ user_id: req.user._id });
        if (!candidate) {
            return res.status(404).json({ success: false, message: 'Please complete your profile to continue.' });
        }

        const { status } = req.query;
        const query = { candidate_id: candidate._id };
        if (status) query.status = status;

        let applications = await JobApplication.find(query)
            .populate({
                path: 'job_id',
                select: 'job_title location salary_range',
                populate: {
                    path: 'salon_id',
                    select: 'salon_name whatsapp_number brand_name image_path'
                }
            })
            .sort({ application_date: -1 });

        // Mask salon data unless Hired
        applications = applications.map(app => {
            const salon = app.job_id?.salon_id;
            const isHired = app.status === "Hired";

            return {
                _id: app._id,
                job_title: app.job_id?.job_title || "",
                location: app.job_id?.location || "",
                salary_range: app.job_id?.salary_range || "",
                salon_name: isHired ? salon?.salon_name : maskName(salon?.salon_name),
                salon_whatsapp: isHired ? salon?.whatsapp_number : maskNumber(salon?.whatsapp_number),
                brand_name: salon?.brand_name || "",
                image_path: salon?.image_path || "",
                status: app.status,
                application_date: app.application_date,
            };
        });

        res.status(200).json({
            success: true,
            data: applications,
            total: applications.length
        });
    } catch (error) {
        res.status(500).json({
            success: false,
            message: 'Error fetching applications',
            error: error.message
        });
    }
};



// Update Application Status
export const updateApplicationStatus = async (req, res) => {
    try {
        const salon = await Salon.findOne({ user_id: req.user._id });
        if (!salon) {
            return res.status(404).json({ success: false, message: 'Salon not found' });
        }

        const salonJobIds = await JobPosting.find({ salon_id: salon._id }).distinct('_id');

        const application = await JobApplication.findOneAndUpdate(
            {
                _id: req.params.applicationId,
                job_id: { $in: salonJobIds }
            },
            { status: req.body.status },
            { new: true }
        )
            .populate('candidate_id', 'name contact_no')
            .populate('job_id', 'job_title');

        if (!application) {
            return res.status(404).json({ success: false, message: 'Application not found or not authorized' });
        }

        // Hiring a candidate unlocks their contact details for free.
        if (req.body.status === 'Hired') {
            try {
                await unlock({
                    ownerId: salon.user_id,
                    resourceType: 'JOB_APPLICATION_CONTACT',
                    resourceId: application._id,
                    grantedVia: 'HIRED',
                    pricePaise: 0,
                    meta: { applicationId: String(application._id), jobId: String(application.job_id?._id || application.job_id) },
                });
            } catch (error) {
                console.error('Hired auto-unlock failed:', error.message);
            }
        }

        res.status(200).json({ success: true, data: application });
    } catch (error) {
        res.status(500).json({
            success: false,
            message: 'Error updating application',
            error: error.message
        });
    }
};

// Schedule Interview
export const scheduleInterview = async (req, res) => {
    try {
        const salon = await Salon.findOne({ user_id: req.user._id });
        if (!salon) {
            return res.status(404).json({ success: false, message: 'Salon not found' });
        }

        const salonJobIds = await JobPosting.find({ salon_id: salon._id }).distinct('_id');

        const application = await JobApplication.findOneAndUpdate(
            {
                _id: req.params.applicationId,
                job_id: { $in: salonJobIds }
            },
            {
                status: 'Interview Scheduled',
                $push: {
                    interview_details: {
                        date: req.body.date,
                        time: req.body.time,
                        location: req.body.location || salon.address,
                        notes: req.body.notes,
                        status: 'Scheduled'
                    }
                }
            },
            { new: true }
        )
            .populate('candidate_id', 'name contact_no')
            .populate('job_id', 'job_title');

        if (!application) {
            return res.status(404).json({ success: false, message: 'Application not found or not authorized' });
        }

        res.status(200).json({ success: true, data: application });
    } catch (error) {
        res.status(500).json({
            success: false,
            message: 'Error scheduling interview',
            error: error.message
        });
    }
};

// Unlock Application Contact
export const unlockApplicationContact = async (req, res) => {
    try {
        const salon = await Salon.findOne({ user_id: req.user._id });
        if (!salon) {
            return res.status(404).json({ success: false, message: 'Salon not found' });
        }

        const salonJobIds = await JobPosting.find({ salon_id: salon._id }).distinct('_id');

        const application = await JobApplication.findOne({
            _id: req.params.applicationId,
            job_id: { $in: salonJobIds }
        });

        if (!application) {
            return res.status(404).json({ success: false, message: 'Application not found or not authorized' });
        }

        // Already unlocked? Return 409 without charging again.
        const alreadyUnlocked = await hasAccess(salon.user_id, 'JOB_APPLICATION_CONTACT', application._id);
        if (alreadyUnlocked) {
            return res.status(409).json({
                success: false,
                error: { code: 409, message: 'Contact already unlocked' }
            });
        }

        const pricePaise = await resolvePrice({ resourceType: 'JOB_APPLICATION_CONTACT', resourceId: application._id });

        const result = await unlock({
            ownerId: salon.user_id,
            resourceType: 'JOB_APPLICATION_CONTACT',
            resourceId: application._id,
            meta: { applicationId: String(application._id) },
        });

        return res.json({
            success: true,
            data: {
                ...result,
                is_unlocked: true,
                unlock_price_paise: pricePaise
            }
        });
    } catch (error) {
        const code = error?.code || error?.statusCode || 500;
        return res.status(code).json({
            success: false,
            error: { code, message: code >= 500 ? 'Internal Server Error' : error.message }
        });
    }
};