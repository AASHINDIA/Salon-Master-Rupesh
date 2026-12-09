import Candidate from '../../Modal/Candidate/Candidate.js';
import JobPosting from '../../Modal/JOB/JobPosting.js';
import JobApplication from '../../Modal/JOB/JobApplication.js';
import Salon from '../../Modal/Salon/Salon.js';
import mongoose from 'mongoose';
import { maskName as maskNameUtil } from '../../Utils/maskContact.js';
import { resolvePrice } from '../../services/paywallService.js';
import {
    EMPLOYEE_PROFILE_CONTACT,
    SALON_PROFILE_CONTACT,
    getEmployeeAccess,
    getSalonAccess,
    buildContactLock,
    shapeContact,
    unlockEmployeeProfile,
    unlockEndpointForEmployee,
    unlockEndpointForSalon,
} from '../../services/profileAccess.service.js';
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
            resourceType: EMPLOYEE_PROFILE_CONTACT,
        });

        // Mask contact details until the salon has paid to unlock the employee
        // profile. A legacy per-application entitlement is still honoured.
        // Hiring does NOT reveal contacts for free.
        const applications = await Promise.all(
            rawApplications.map(async (app) => {
                const candidate = app.candidate_id;

                const access = candidate?._id
                    ? await getEmployeeAccess({ viewerId: salon.user_id, candidateId: candidate._id })
                    : { isUnlocked: false, entitlement: null };
                const reveal = access.isUnlocked;

                const email = candidate?.user_id?.email || "";
                const portfolioLinks = Array.isArray(candidate?.portfolio_links)
                    ? candidate.portfolio_links
                    : [];

                const contact = shapeContact({
                    isUnlocked: reveal,
                    phone: candidate?.contact_no,
                    email,
                    socialLinks: portfolioLinks,
                });

                const lock = await buildContactLock({
                    resourceType: EMPLOYEE_PROFILE_CONTACT,
                    resourceId: candidate?._id,
                    isUnlocked: reveal,
                    unlockEndpoint: candidate?._id ? unlockEndpointForEmployee(candidate._id) : null,
                    pricePaise: reveal ? 0 : defaultUnlockPricePaise,
                });

                return {
                    _id: app._id,
                    candidate_id: candidate?._id,
                    candidate_name: reveal ? (candidate?.name || "") : maskName(candidate?.name),
                    whatsapp_number: contact.phone,
                    email: contact.email,
                    social_links: contact.social_links,
                    gender: candidate?.gender || "",
                    skills: candidate?.skills || [],
                    experience: candidate?.experience || 0,
                    job_title: app.job_id?.job_title || "",
                    location: app.job_id?.location || "",
                    status: app.status,
                    application_date: app.application_date,
                    skill_match_score: app.skill_match_score,
                    unlocked_via: access.entitlement?.granted_via || null,
                    ...lock,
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
                    select: 'salon_name whatsapp_number contact_number email brand_name image_path instagram_link facebook_link youtube_link'
                }
            })
            .sort({ application_date: -1 });

        const pricePaise = await resolvePrice({ resourceType: SALON_PROFILE_CONTACT });

        // Salon contact details stay masked until the employee unlocks the
        // salon profile. Hiring does NOT reveal them for free.
        applications = await Promise.all(
            applications.map(async (app) => {
                const salon = app.job_id?.salon_id;
                const salonId = salon?._id || salon || null;

                const access = salonId
                    ? await getSalonAccess({ viewerId: req.user._id, salonId })
                    : { isUnlocked: false, entitlement: null };

                const lock = await buildContactLock({
                    resourceType: SALON_PROFILE_CONTACT,
                    resourceId: salonId || 'unknown',
                    isUnlocked: access.isUnlocked,
                    unlockEndpoint: salonId ? unlockEndpointForSalon(salonId) : null,
                    pricePaise: access.isUnlocked ? 0 : pricePaise,
                });

                const contact = shapeContact({
                    isUnlocked: access.isUnlocked,
                    phone: salon?.contact_number || salon?.whatsapp_number,
                    email: salon?.email,
                    socialLinks: [
                        salon?.instagram_link && { platform: 'instagram', url: salon.instagram_link },
                        salon?.facebook_link && { platform: 'facebook', url: salon.facebook_link },
                        salon?.youtube_link && { platform: 'youtube', url: salon.youtube_link },
                    ].filter(Boolean),
                });

                return {
                    _id: app._id,
                    job_title: app.job_id?.job_title || "",
                    location: app.job_id?.location || "",
                    salary_range: app.job_id?.salary_range || "",
                    salon_id: salonId,
                    salon_name: access.isUnlocked ? (salon?.salon_name || "") : maskName(salon?.salon_name),
                    salon_whatsapp: contact.phone,
                    salon_email: contact.email,
                    salon_social_links: contact.social_links,
                    brand_name: salon?.brand_name || "",
                    image_path: salon?.image_path || "",
                    status: app.status,
                    application_date: app.application_date,
                    ...lock,
                };
            })
        );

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
            .populate('candidate_id', 'name contact_no email portfolio_links')
            .populate('job_id', 'job_title');

        if (!application) {
            return res.status(404).json({ success: false, message: 'Application not found or not authorized' });
        }

        // Status changes never reveal contact details. The salon must pay to
        // unlock the employee profile even after hiring.
        const data = application.toObject();
        const candidate = data.candidate_id;
        const access = candidate?._id
            ? await getEmployeeAccess({ viewerId: salon.user_id, candidateId: candidate._id })
            : { isUnlocked: false, entitlement: null };

        if (candidate && typeof candidate === 'object') {
            const contact = shapeContact({
                isUnlocked: access.isUnlocked,
                phone: candidate.contact_no,
                email: candidate.email,
                socialLinks: candidate.portfolio_links,
            });
            data.candidate_id = {
                ...candidate,
                name: maskName(candidate.name),
                contact_no: contact.phone,
                email: contact.email,
                social_links: contact.social_links,
                portfolio_links: contact.social_links,
                is_unlocked: access.isUnlocked,
            };
        }

        res.status(200).json({ success: true, data });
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
            .populate('candidate_id', 'name contact_no email portfolio_links')
            .populate('job_id', 'job_title');

        if (!application) {
            return res.status(404).json({ success: false, message: 'Application not found or not authorized' });
        }

        const data = application.toObject();
        const candidate = data.candidate_id;
        const access = candidate?._id
            ? await getEmployeeAccess({ viewerId: salon.user_id, candidateId: candidate._id })
            : { isUnlocked: false, entitlement: null };

        if (candidate && typeof candidate === 'object') {
            const contact = shapeContact({
                isUnlocked: access.isUnlocked,
                phone: candidate.contact_no,
                email: candidate.email,
                socialLinks: candidate.portfolio_links,
            });
            data.candidate_id = {
                ...candidate,
                name: access.isUnlocked ? (candidate.name || '') : maskName(candidate.name),
                contact_no: contact.phone,
                email: contact.email,
                social_links: contact.social_links,
                portfolio_links: contact.social_links,
                is_unlocked: access.isUnlocked,
            };
        }

        res.status(200).json({ success: true, data });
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

        const candidateId = application.candidate_id?._id || application.candidate_id;
        if (!candidateId) {
            return res.status(404).json({ success: false, message: 'Candidate profile not found' });
        }

        // Already unlocked (either this profile or a legacy application
        // entitlement)? Return 409 without charging again.
        const alreadyUnlocked = await getEmployeeAccess({
            viewerId: salon.user_id,
            candidateId,
        });
        if (alreadyUnlocked.isUnlocked) {
            return res.status(409).json({
                success: false,
                error: { code: 409, message: 'Contact already unlocked' }
            });
        }

        const pricePaise = await resolvePrice({
            resourceType: EMPLOYEE_PROFILE_CONTACT,
            resourceId: candidateId,
        });

        const result = await unlockEmployeeProfile({
            viewerId: salon.user_id,
            candidateId,
            meta: {
                applicationId: String(application._id),
                jobId: String(application.job_id?._id || application.job_id),
                source: 'job_application_unlock',
            },
        });

        return res.json({
            success: true,
            data: {
                ...result,
                is_unlocked: true,
                entitlement_id: result.entitlement?._id || null,
                wallet_txn_id: result.entitlement?.wallet_txn_id || result.transaction?.txnId || null,
                wallet_balance_paise: result.wallet?.balance ?? null,
                unlock_price_paise: pricePaise,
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