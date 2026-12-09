import JobPosting from "../../Modal/JOB/JobPosting.js";
import Candidate from "../../Modal/Candidate/Candidate.js";

import Salon from "../../Modal/Salon/Salon.js";
import Emp from '../../Modal/Dummaydata/Emp.js'
import DummyJobPosting from '../../Modal/Dummaydata/DummyJobPosting.js'
import JobApplication from "../../Modal/JOB/JobApplication.js";
import SuggestedCandidate from "../../Modal/RequestJobSuggestedCandidate/RequestJobSuggestCandidate.js";
import Skill from "../../Modal/skill/skill.js";
import { maskName, maskPhone, maskEmail } from "../../Utils/maskContact.js";
import { resolvePrice } from "../../services/paywallService.js";
import {
    EMPLOYEE_PROFILE_CONTACT,
    SALON_PROFILE_CONTACT,
    getEmployeeAccess,
    getSalonAccess,
    buildContactLock,
    shapeContact,
    unlockEndpointForEmployee,
    unlockEndpointForSalon,
} from "../../services/profileAccess.service.js";

const salonSocialLinks = (salon = {}) =>
    [
        salon.instagram_link && { platform: 'instagram', url: salon.instagram_link },
        salon.facebook_link && { platform: 'facebook', url: salon.facebook_link },
        salon.youtube_link && { platform: 'youtube', url: salon.youtube_link },
    ].filter(Boolean);

// Helper function to mask sensitive information
const maskData = {
    // Mask name: John Doe -> J*** D***
    maskName: (name) => maskName(name),

    // Mask phone number: 1234567890 -> 98******10
    maskPhone: (phone) => maskPhone(phone),

    // Mask WhatsApp number
    maskWhatsApp: (whatsapp) => maskPhone(whatsapp),

    // Partial address display
    partialAddress: (address) => {
        if (!address) return {};
        return {
            country: address.country,
            state: address.state,
            city: address.city,
            // Don't show full pincode for privacy
            pincode: address.pincode ? address.pincode.substring(0, 2) + '***' : ''
        };
    }
};

// Escape a string so it can be used safely inside a RegExp
const escapeRegex = (value = '') => String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// Job gender_preference is stored as 'Male' | 'Female' | 'Any'
const getJobGenderValues = (gender) => {
    if (!gender) return [];
    const normalized = String(gender).trim().toLowerCase();
    if (normalized !== 'male' && normalized !== 'female') return [];
    return [normalized.charAt(0).toUpperCase() + normalized.slice(1)];
};

// Premium candidates store skill ObjectIds, dummy employees store skill names.
// Resolve both to a list of Skill IDs so job filtering works for both.
const getCandidateSkillIds = async (candidate, isPremium) => {
    const skills = candidate.skills || [];

    if (isPremium) {
        return skills
            .filter(skill => skill && skill._id)
            .map(skill => skill._id);
    }

    const skillNames = skills
        .map(skill => (typeof skill === 'string' ? skill : skill?.skill_name || skill?.name))
        .filter(Boolean)
        .map(name => String(name).trim())
        .filter(Boolean);

    if (!skillNames.length) return [];

    const matchedSkills = await Skill.find({
        skill_name: { $in: skillNames.map(name => new RegExp(`^${escapeRegex(name)}$`, 'i')) }
    })
        .select('_id')
        .lean()
        .exec();

    return matchedSkills.map(skill => skill._id);
};

// Normalize a skills field (populated docs, plain strings, or comma separated
// strings) into a list of trimmed skill names, preserving the original casing.
const normalizeSkillList = (skills) => {
    const list = Array.isArray(skills) ? skills : String(skills || '').split(',');
    return list
        .map(skill => (typeof skill === 'string' ? skill : skill?.skill_name || skill?.name))
        .filter(Boolean)
        .map(name => String(name).trim())
        .filter(Boolean);
};

// Lowercase version used for case-insensitive comparisons.
const getSkillNames = (skills) => normalizeSkillList(skills).map(name => name.toLowerCase());

// Dummy jobs are stored in a raw collection with a loose schema, so filtering is
// done in JS instead of a Mongo query.
const dummyJobMatchesTier = (job, tier, candidateFilters) => {
    if (!job) return false;

    const isActive = job.is_active;
    if (isActive === false || isActive === 'false' || isActive === 0) return false;

    // Gender filter
    if (tier.gender && candidateFilters.genderValues.length) {
        const preference = String(job.gender_preference || 'Any').trim().toLowerCase();
        if (preference !== 'any' && !candidateFilters.genderValues.some(gender => gender.toLowerCase() === preference)) {
            return false;
        }
    }

    // Skill filter (job must require at least one of the candidate's skills,
    // or not require any specific skill)
    if (tier.skill && candidateFilters.skillNames.length) {
        const jobSkillNames = getSkillNames(job.required_skills);
        if (jobSkillNames.length && !jobSkillNames.some(name => candidateFilters.skillNames.includes(name))) {
            return false;
        }
    }

    // Location filter
    if (tier.location && candidateFilters.states.length) {
        const jobState = String(job.address?.state || '').trim().toLowerCase();
        if (jobState && !candidateFilters.states.some(state => String(state).trim().toLowerCase() === jobState)) {
            return false;
        }
    }

    return true;
};

const buildDummyJobResponse = (jobPost, applicationStatus) => {
    const salon = jobPost.salon_id && typeof jobPost.salon_id === 'object' ? jobPost.salon_id : {};
    const contactPerson = jobPost.contact_person && typeof jobPost.contact_person === 'object'
        ? jobPost.contact_person
        : null;

    const requiredSkills = normalizeSkillList(jobPost.required_skills).map(name => ({ skill_name: name }));

    return {
        _id: jobPost._id,
        job_title: jobPost.job_title,
        custom_job_title: jobPost.custom_job_title,
        salon_id: {
            _id: salon._id || jobPost.salon_id,
            salon_name: maskData.maskName(salon.name || ''),
            brand_name: maskData.maskName(salon.brand_name || ''),
            contact_number: maskData.maskPhone(salon.contact_no || salon.contact_number || ''),
            whatsapp_number: maskData.maskWhatsApp(salon.whatsapp_number || salon.contact_no || ''),
            address: maskData.partialAddress(jobPost.address || {})
        },
        required_skills: requiredSkills,
        gender_preference: jobPost.gender_preference || 'Any',
        salary_range: jobPost.salary_range || { min: 0, max: 0 },
        job_type: jobPost.job_type,
        work_timings: jobPost.work_timings,
        working_days: jobPost.working_days,
        address: maskData.partialAddress(jobPost.address || {}),
        location: jobPost.location,
        contact_person: contactPerson ? {
            name: maskData.maskName(contactPerson.name || ''),
            phone: maskData.maskPhone(contactPerson.phone || ''),
            email: maskEmail(contactPerson.email || '')
        } : null,
        is_premium: false,
        application_status: applicationStatus
    };
};

// Fetch legacy/dummy job postings once. Failures are non-fatal so the main
// JobPosting results are still returned.
const fetchDummyJobs = async () => {
    try {
        const docs = await DummyJobPosting.find({ is_active: { $ne: false } }).lean().exec();

        // Normalize loose fields so scoring/matching/response code can treat the
        // dummy docs like JobPosting docs.
        return docs.map(doc => ({
            ...doc,
            required_skills: normalizeSkillList(doc.required_skills)
        }));
    } catch (error) {
        console.error('Error fetching dummy job postings:', error.message);
        return [];
    }
};

export const findWorkersForJob = async (req, res) => {
    try {
        const { jobId } = req.params;

        const jobPost = await JobPosting.findById(jobId)
            .populate('required_skills')
            .populate('salon_id')
            .exec();

        if (!jobPost) {
            return res.status(404).json({
                success: false,
                message: 'Job post not found'
            });
        }

        if (!jobPost.is_active) {
            return res.status(400).json({
                success: false,
                message: 'Job post is not active'
            });
        }

        // Build filter tiers from strict to relaxed. The first tier that returns
        // results wins, so a worker is never hidden just because the gender,
        // skill, location or salary filter is too strict - we fall back to all
        // available candidates instead of returning an empty list.
        const jobSkillIds = (jobPost.required_skills || [])
            .filter(skill => skill && skill._id)
            .map(skill => skill._id);

        const jobStates = [jobPost.address?.state].filter(Boolean);

        const buildWorkerCriteria = (tier) => {
            const criteria = { available_for_join: true };

            // Gender filter (only when the job wants a specific gender)
            if (tier.gender && jobPost.gender_preference && jobPost.gender_preference !== 'Any') {
                criteria.gender = jobPost.gender_preference.toLowerCase();
            }

            // Skill filter (candidate must have at least one required skill)
            if (tier.skill && jobSkillIds.length) {
                criteria.skills = { $in: jobSkillIds };
            }

            // Location filter
            if (tier.location && jobStates.length) {
                criteria.$or = [
                    { 'preferred_locations': { $in: jobStates } },
                    { 'preferred_locations': { $size: 0 } } // Include candidates with no location preference
                ];
            }

            // Salary range filter
            if (tier.salary && (jobPost.salary_range?.min > 0 || jobPost.salary_range?.max > 0)) {
                criteria.$and = [{
                    $or: [
                        {
                            $and: [
                                { 'expected_salary.min': { $lte: jobPost.salary_range.max || Number.MAX_SAFE_INTEGER } },
                                { 'expected_salary.max': { $gte: jobPost.salary_range.min } }
                            ]
                        },
                        {
                            $and: [
                                { 'expected_salary.min': 0 },
                                { 'expected_salary.max': 0 }
                            ]
                        }
                    ]
                }];
            }

            return criteria;
        };

        const workerFilterTiers = [
            { name: 'all_filters', gender: true, skill: true, location: true, salary: true },
            { name: 'without_location', gender: true, skill: true, location: false, salary: true },
            { name: 'without_gender', gender: false, skill: true, location: false, salary: true },
            { name: 'all_candidates', gender: false, skill: false, location: false, salary: false }
        ];

        let matchingCandidates = [];
        let appliedFilters = 'all_candidates';
        const triedWorkerCriteria = new Set();

        for (const tier of workerFilterTiers) {
            const criteria = buildWorkerCriteria(tier);
            const signature = JSON.stringify(criteria);

            // Skip tiers that are identical to one already tried
            if (triedWorkerCriteria.has(signature)) continue;
            triedWorkerCriteria.add(signature);

            const candidates = await Candidate.find(criteria)
                .populate('skills')
                .exec();

            if (candidates.length) {
                matchingCandidates = candidates;
                appliedFilters = tier.name;
                break;
            }
        }

        // Fetch suggested candidates for the jobId
        const suggestedCandidates = await SuggestedCandidate.find({ job_id: jobId })
            .select('candidate_id status')
            .lean()
            .exec();

        // Create a map of candidate IDs to their status for quick lookup
        const suggestedCandidateMap = new Map(
            suggestedCandidates.map(sc => [sc.candidate_id.toString(), sc.status])
        );
        
        matchingCandidates = matchingCandidates.filter(c => c.available_for_join);

        // Contact details stay masked until the viewer pays to unlock each
        // employee profile.
        const viewerId = req.user?._id || null;
        const pricePaise = await resolvePrice({ resourceType: EMPLOYEE_PROFILE_CONTACT });

        // Calculate match score for each candidate and include status
        const candidatesWithScores = await Promise.all(
            matchingCandidates.map(async (candidate) => {
                const score = calculateMatchScore(candidate, jobPost);
                const candidateStatus = suggestedCandidateMap.get(candidate._id.toString()) || 'not_suggested';

                const access = viewerId
                    ? await getEmployeeAccess({ viewerId, candidateId: candidate._id })
                    : { isUnlocked: false, entitlement: null };

                const lock = await buildContactLock({
                    resourceType: EMPLOYEE_PROFILE_CONTACT,
                    resourceId: candidate._id,
                    isUnlocked: access.isUnlocked,
                    unlockEndpoint: unlockEndpointForEmployee(candidate._id),
                    pricePaise: access.isUnlocked ? 0 : pricePaise,
                });

                const contact = shapeContact({
                    isUnlocked: access.isUnlocked,
                    phone: candidate.contact_no || candidate.user_id?.contact_no || candidate.whatsapp_number,
                    email: candidate.email,
                    socialLinks: candidate.portfolio_links,
                });

                return {
                    candidate: {
                        _id: candidate._id,
                        name: access.isUnlocked
                            ? (candidate.name || candidate.user_id?.name || '')
                            : maskName(candidate.name || candidate.user_id?.name),
                        image: candidate.image,
                        gender: candidate.gender,
                        location: candidate.location || candidate.looking_job_location,
                        skills: candidate.skills,
                        expected_salary: candidate.expected_salary,
                        available_for_join: candidate.available_for_join,
                        preferred_locations: candidate.preferred_locations,
                        contact_no: contact.phone,
                        whatsapp_number: contact.phone,
                        email: contact.email,
                        social_links: contact.social_links,
                        address: candidate.address,
                        status: candidateStatus,
                        is_unlocked: access.isUnlocked,
                        ...lock,
                    },
                    matchScore: score,
                    matchingSkills: getMatchingSkills(candidate.skills, jobPost.required_skills)
                };
            })
        );

        // Sort by match score (descending)
        candidatesWithScores.sort((a, b) => b.matchScore - a.matchScore);

        const salonDoc = jobPost.salon_id && typeof jobPost.salon_id === 'object' ? jobPost.salon_id : null;
        const salonAccess = salonDoc?._id
            ? (viewerId ? await getSalonAccess({ viewerId, salonId: salonDoc._id }) : { isUnlocked: false })
            : { isUnlocked: false };
        const salonContact = shapeContact({
            isUnlocked: salonAccess.isUnlocked,
            phone: salonDoc?.contact_number || salonDoc?.whatsapp_number,
            email: salonDoc?.email,
            socialLinks: salonSocialLinks(salonDoc || {}),
        });

        const jobPostResponse = {
            _id: jobPost._id,
            job_title: jobPost.job_title,
            custom_job_title: jobPost.custom_job_title,
            salon_id: salonDoc ? {
                _id: salonDoc._id,
                salon_name: salonAccess.isUnlocked ? (salonDoc.salon_name || '') : maskName(salonDoc.salon_name || ''),
                brand_name: salonAccess.isUnlocked ? (salonDoc.brand_name || '') : maskName(salonDoc.brand_name || ''),
                contact_number: salonContact.phone,
                whatsapp_number: salonAccess.isUnlocked
                    ? (salonDoc.whatsapp_number || '')
                    : maskPhone(salonDoc.whatsapp_number || ''),
                email: salonContact.email,
                social_links: salonContact.social_links,
                address: maskData.partialAddress(salonDoc.address || {})
            } : null,
            required_skills: jobPost.required_skills,
            gender_preference: jobPost.gender_preference,
            salary_range: jobPost.salary_range,
            address: jobPost.address,
            is_active: jobPost.is_active,
            is_premium: true,
            contact_lock: salonDoc
                ? await buildContactLock({
                    resourceType: SALON_PROFILE_CONTACT,
                    resourceId: salonDoc._id,
                    isUnlocked: salonAccess.isUnlocked,
                    unlockEndpoint: unlockEndpointForSalon(salonDoc._id),
                    pricePaise: salonAccess.isUnlocked ? 0 : await resolvePrice({ resourceType: SALON_PROFILE_CONTACT }),
                })
                : null,
        };

        res.status(200).json({
            success: true,
            data: {
                jobPost: jobPostResponse,
                totalMatches: candidatesWithScores.length,
                filtersApplied: appliedFilters,
                candidates: candidatesWithScores
            }
        });

    } catch (error) {
        console.error('Error finding workers for job:', error);
        res.status(500).json({
            success: false,
            message: 'Server error',
            error: error.message
        });
    }
};






export const findJobsForWorker = async (req, res) => {
    try {
        const { candidateId } = req.params;

        // First try to find in premium candidates
        let candidate = await Candidate.findOne({ user_id: candidateId })
            .populate('skills')
            .exec();

        let isPremium = true;

        // If not found in premium, try in dummy data
        if (!candidate) {
            // Emp's user_id is embedded { name, contact_no }, not ObjectId ref
            candidate = await Emp.findOne({ 'user_id.name': candidateId }).exec();
            isPremium = false;

            if (!candidate) {
                return res.status(404).json({
                    success: false,
                    message: 'Candidate not found'
                });
            }
        }

        // Resolve candidate skills to Skill IDs (premium candidates already store
        // ObjectIds, dummy employees store plain skill names).
        const candidateSkillIds = await getCandidateSkillIds(candidate, isPremium);

        // Gender values accepted by the job's gender_preference enum
        const candidateGenderValues = getJobGenderValues(candidate.gender);

        // Locations the candidate is interested in
        const candidateStates = [
            ...(candidate.preferred_locations || []),
            candidate.address?.state,
            candidate.looking_job_location
        ].filter(Boolean);

        // Build filter tiers from strict to relaxed. The first tier that returns
        // jobs wins, so when gender/skill/location has no matching job we still
        // show all available jobs instead of an empty list.
        const buildJobCriteria = (tier) => {
            const criteria = { is_active: true };

            // Gender filter (candidate gender must match the job preference or 'Any')
            if (tier.gender && candidateGenderValues.length) {
                criteria.gender_preference = { $in: [...candidateGenderValues, 'Any'] };
            }

            // Skill filter (job must require at least one of the candidate's skills,
            // or not require any specific skill)
            if (tier.skill && candidateSkillIds.length) {
                criteria.$or = [
                    { required_skills: { $in: candidateSkillIds } },
                    { required_skills: { $size: 0 } }
                ];
            }

            // Location filter
            if (tier.location && candidateStates.length) {
                criteria['address.state'] = { $in: candidateStates };
            }

            return criteria;
        };

        const jobFilterTiers = [
            { name: 'all_filters', gender: true, skill: true, location: true },
            { name: 'without_location', gender: true, skill: true, location: false },
            { name: 'without_gender', gender: false, skill: true, location: false },
            { name: 'all_jobs', gender: false, skill: false, location: false }
        ];

        // Candidate skill names (used for dummy jobs whose skills are plain strings)
        const candidateFilters = {
            genderValues: candidateGenderValues,
            skillNames: getSkillNames(candidate.skills),
            states: candidateStates
        };

        // Dummy/legacy jobs live in the raw `jobpostingdummies` collection and are
        // filtered in JS, then merged with the premium JobPosting results.
        const dummyJobs = await fetchDummyJobs();

        let matchingJobEntries = [];
        let appliedFilters = 'all_jobs';
        const triedJobCriteria = new Set();

        for (const tier of jobFilterTiers) {
            const criteria = buildJobCriteria(tier);
            const signature = JSON.stringify(criteria);

            // Skip the Mongo query for tiers identical to one already tried
            const alreadyTried = triedJobCriteria.has(signature);
            triedJobCriteria.add(signature);

            const premiumJobs = alreadyTried
                ? []
                : await JobPosting.find(criteria)
                    .populate('required_skills')
                    .populate('salon_id')
                    .exec();

            const tierDummyJobs = dummyJobs.filter(job => dummyJobMatchesTier(job, tier, candidateFilters));

            if (premiumJobs.length || tierDummyJobs.length) {
                matchingJobEntries = [
                    ...premiumJobs.map(jobPost => ({ jobPost, isPremiumJob: true })),
                    ...tierDummyJobs.map(jobPost => ({ jobPost, isPremiumJob: false }))
                ];
                appliedFilters = tier.name;
                break;
            }
        }

        // Fetch job applications for the candidateId
        const jobApplications = await JobApplication.find({ candidate_id: candidate._id })
            .select('job_id status')
            .lean()
            .exec();

        // Create a map of job IDs to their application status for quick lookup
        const jobApplicationMap = new Map(
            jobApplications.map(ja => [ja.job_id.toString(), ja.status])
        );

        const viewerId = req.user?._id || null;
        const salonPricePaise = await resolvePrice({ resourceType: SALON_PROFILE_CONTACT });
        const salonAccessCache = new Map();

        const getCachedSalonAccess = async (salonId) => {
            const key = String(salonId);
            if (!salonAccessCache.has(key)) {
                salonAccessCache.set(
                    key,
                    viewerId
                        ? await getSalonAccess({ viewerId, salonId })
                        : { isUnlocked: false, entitlement: null }
                );
            }
            return salonAccessCache.get(key);
        };

        // Calculate match score for each job and include application status
        const jobsWithScores = await Promise.all(
            matchingJobEntries.map(async ({ jobPost, isPremiumJob }) => {
                const score = calculateJobMatchScore(candidate, jobPost);
                const applicationStatus = jobApplicationMap.get(jobPost._id.toString()) || 'Not Applied';

                let jobResponse;

                if (isPremiumJob) {
                    const salonDoc = jobPost.salon_id && typeof jobPost.salon_id === 'object'
                        ? jobPost.salon_id
                        : null;
                    const salonAccess = salonDoc?._id
                        ? await getCachedSalonAccess(salonDoc._id)
                        : { isUnlocked: false };

                    const salonContact = shapeContact({
                        isUnlocked: salonAccess.isUnlocked,
                        phone: salonDoc?.contact_number || salonDoc?.whatsapp_number,
                        email: salonDoc?.email,
                        socialLinks: salonSocialLinks(salonDoc || {}),
                    });

                    const contactPerson = jobPost.contact_person
                        ? {
                            name: maskData.maskName(jobPost.contact_person.name || ''),
                            phone: salonAccess.isUnlocked
                                ? (jobPost.contact_person.phone || '')
                                : maskPhone(jobPost.contact_person.phone || ''),
                            email: salonAccess.isUnlocked
                                ? (jobPost.contact_person.email || '')
                                : maskEmail(jobPost.contact_person.email || ''),
                        }
                        : null;

                    jobResponse = {
                        _id: jobPost._id,
                        job_title: jobPost.job_title,
                        custom_job_title: jobPost.custom_job_title,
                        salon_id: salonDoc ? {
                            _id: salonDoc._id,
                            salon_name: salonAccess.isUnlocked
                                ? (salonDoc.salon_name || '')
                                : maskData.maskName(salonDoc.salon_name || ''),
                            brand_name: salonAccess.isUnlocked
                                ? (salonDoc.brand_name || '')
                                : maskData.maskName(salonDoc.brand_name || ''),
                            contact_number: salonContact.phone,
                            whatsapp_number: salonAccess.isUnlocked
                                ? (salonDoc.whatsapp_number || '')
                                : maskPhone(salonDoc.whatsapp_number || ''),
                            email: salonContact.email,
                            social_links: salonContact.social_links,
                            address: maskData.partialAddress(salonDoc.address || {}),
                        } : null,
                        required_skills: jobPost.required_skills || [],
                        gender_preference: jobPost.gender_preference,
                        salary_range: jobPost.salary_range,
                        job_type: jobPost.job_type,
                        work_timings: jobPost.work_timings,
                        working_days: jobPost.working_days,
                        address: maskData.partialAddress(jobPost.address || {}),
                        location: jobPost.location,
                        contact_person: contactPerson,
                        is_premium: true,
                        application_status: applicationStatus,
                        contact_lock: salonDoc?._id
                            ? await buildContactLock({
                                resourceType: SALON_PROFILE_CONTACT,
                                resourceId: salonDoc._id,
                                isUnlocked: salonAccess.isUnlocked,
                                unlockEndpoint: unlockEndpointForSalon(salonDoc._id),
                                pricePaise: salonAccess.isUnlocked ? 0 : salonPricePaise,
                            })
                            : null,
                    };
                } else {
                    jobResponse = buildDummyJobResponse(jobPost, applicationStatus);
                }

                return {
                    jobPost: jobResponse,
                    matchScore: score,
                    matchingSkills: getMatchingSkills(candidate.skills || [], jobPost.required_skills || [])
                };
            })
        );

        // Sort by match score (descending)
        jobsWithScores.sort((a, b) => b.matchScore - a.matchScore);

        // Prepare candidate response
        const candidateResponse = {
            _id: candidate._id,
            name: maskData.maskName(candidate.name || candidate.user_id?.name || ''), // Masked name
            image: candidate.image,
            gender: candidate.gender,
            skills: candidate.skills || [],
            expected_salary: candidate.expected_salary || { min: 0, max: 0 },
            preferred_locations: candidate.preferred_locations || [],
            contact_no: maskData.maskPhone(candidate.contact_no || candidate.user_id?.contact_no || ''), // Masked phone
            whatsapp_number: maskData.maskWhatsApp(candidate.whatsapp_number || ''), // Masked WhatsApp
            address: maskData.partialAddress(candidate.address || {}), // Partial address
            is_premium: isPremium
        };

        res.status(200).json({
            success: true,
            data: {
                candidate: candidateResponse,
                totalMatches: jobsWithScores.length,
                filtersApplied: appliedFilters,
                jobs: jobsWithScores
            }
        });

    } catch (error) {
        console.error('Error finding jobs for worker:', error);
        res.status(500).json({
            success: false,
            message: 'Server error',
            error: error.message
        });
    }
};

// Helper function to calculate match score for premium data
const calculateMatchScore = (candidate, jobPost) => {
    let score = 0;

    // Skills match (40% weight)
    const skillMatches = getMatchingSkills(candidate.skills || [], jobPost.required_skills || []);
    const skillMatchPercentage = jobPost.required_skills?.length > 0
        ? (skillMatches.length / jobPost.required_skills.length) * 40
        : 0;
    score += skillMatchPercentage;

    // Location match (30% weight)
    if (candidate.preferred_locations?.includes(jobPost.address?.state)) {
        score += 30;
    } else if (candidate.preferred_locations?.length === 0) {
        score += 15; // Partial score for no preference
    }

    // Salary match (30% weight)
    if (jobPost.salary_range?.min > 0 || jobPost.salary_range?.max > 0) {
        if (candidate.expected_salary?.min <= (jobPost.salary_range.max || Number.MAX_SAFE_INTEGER) &&
            candidate.expected_salary?.max >= jobPost.salary_range.min) {
            score += 30;
        } else if (candidate.expected_salary?.min === 0 && candidate.expected_salary?.max === 0) {
            score += 15; // Partial score for no salary expectation
        }
    }

    return Math.min(100, Math.round(score));
};

// Helper function to calculate job match score for premium data
const calculateJobMatchScore = (candidate, jobPost) => {
    let score = 0;

    // Skills match (40% weight)
    const skillMatches = getMatchingSkills(candidate.skills || [], jobPost.required_skills || []);
    const skillMatchPercentage = jobPost.required_skills?.length > 0
        ? (skillMatches.length / jobPost.required_skills.length) * 40
        : 0;
    score += skillMatchPercentage;

    // Location match (30% weight)
    if (candidate.preferred_locations?.includes(jobPost.address?.state)) {
        score += 30;
    } else if (jobPost.address?.state === candidate.address?.state) {
        score += 20; // Partial score for current state
    }

    // Salary match (30% weight)
    if (candidate.expected_salary?.min > 0 || candidate.expected_salary?.max > 0) {
        if (jobPost.salary_range?.min <= candidate.expected_salary.max &&
            jobPost.salary_range?.max >= candidate.expected_salary.min) {
            score += 30;
        }
    } else {
        // Candidate has no salary expectation, give partial score
        score += 15;
    }

    return Math.min(100, Math.round(score));
};

// Helper function to get matching skills for premium data
const getMatchingSkills = (candidateSkills, jobSkills) => {
    // Ensure inputs are arrays
    if (!Array.isArray(candidateSkills) || !Array.isArray(jobSkills)) {
        return [];
    }

    // Map job skill IDs, ensuring _id exists
    const jobSkillIds = jobSkills
        .filter(skill => skill && skill._id) // Check for valid skill object with _id
        .map(skill => skill._id.toString());

    // Job skill names (used for dummy employees whose skills are plain strings)
    const jobSkillNames = jobSkills
        .map(skill => (typeof skill === 'string' ? skill : skill?.skill_name || skill?.name))
        .filter(Boolean)
        .map(name => String(name).trim().toLowerCase());

    // Return matching skills (supports ObjectId skills and plain skill names)
    return candidateSkills.filter(skill => {
        if (!skill) return false;

        if (typeof skill === 'string') {
            return jobSkillNames.includes(skill.trim().toLowerCase());
        }

        if (skill._id && jobSkillIds.includes(skill._id.toString())) {
            return true;
        }

        const name = skill.skill_name || skill.name;
        return !!name && jobSkillNames.includes(String(name).trim().toLowerCase());
    });
};




// -------------------------------------------------------------------------------


export const getAllJobDetailsBySalon = async (req, res) => {
    try {
        const { salonId } = req.params;

        if (!salonId) {
            return res.status(400).json({ success: false, message: "Salon ID is required" });
        }

        const jobs = await JobPosting.find({ salon_id: salonId })
            .populate("required_skills", "skill_name description")
            .populate(
                "salon_id",
                "salon_name brand_name contact_number whatsapp_number email address instagram_link facebook_link youtube_link"
            );

        if (!jobs.length) {
            return res.status(404).json({ success: false, message: "No jobs found for this salon" });
        }

        const viewerId = req.user?._id || null;
        const viewerSalon = viewerId
            ? await Salon.findOne({ user_id: viewerId }).select('_id').lean()
            : null;
        const isOwner = Boolean(viewerSalon && String(viewerSalon._id) === String(salonId));

        const access = isOwner
            ? { isUnlocked: true, entitlement: null }
            : viewerId
                ? await getSalonAccess({ viewerId, salonId })
                : { isUnlocked: false, entitlement: null };

        const pricePaise = access.isUnlocked
            ? 0
            : await resolvePrice({ resourceType: SALON_PROFILE_CONTACT });

        const lock = await buildContactLock({
            resourceType: SALON_PROFILE_CONTACT,
            resourceId: salonId,
            isUnlocked: access.isUnlocked,
            unlockEndpoint: unlockEndpointForSalon(salonId),
            pricePaise,
        });

        const data = jobs.map((jobDoc) => {
            const job = jobDoc.toObject();
            const salonDoc = job.salon_id && typeof job.salon_id === 'object' ? job.salon_id : null;

            if (salonDoc) {
                const contact = shapeContact({
                    isUnlocked: access.isUnlocked,
                    phone: salonDoc.contact_number || salonDoc.whatsapp_number,
                    email: salonDoc.email,
                    socialLinks: salonSocialLinks(salonDoc),
                });
                job.salon_id = {
                    ...salonDoc,
                    instagram_link: access.isUnlocked ? (salonDoc.instagram_link || '') : '',
                    facebook_link: access.isUnlocked ? (salonDoc.facebook_link || '') : '',
                    youtube_link: access.isUnlocked ? (salonDoc.youtube_link || '') : '',
                    salon_name: access.isUnlocked ? (salonDoc.salon_name || '') : maskName(salonDoc.salon_name || ''),
                    contact_number: contact.phone,
                    whatsapp_number: access.isUnlocked
                        ? (salonDoc.whatsapp_number || '')
                        : maskPhone(salonDoc.whatsapp_number || ''),
                    email: contact.email,
                    social_links: contact.social_links,
                };
            }

            if (job.contact_person && typeof job.contact_person === 'object') {
                job.contact_person = {
                    ...job.contact_person,
                    phone: access.isUnlocked
                        ? (job.contact_person.phone || '')
                        : maskPhone(job.contact_person.phone || ''),
                    email: access.isUnlocked
                        ? (job.contact_person.email || '')
                        : maskEmail(job.contact_person.email || ''),
                };
            }

            job.is_contact_unlocked = access.isUnlocked;
            job.contact_lock = lock;
            return job;
        });

        res.status(200).json({
            success: true,
            count: data.length,
            jobs: data,
        });
    } catch (error) {
        console.error("Error fetching job details:", error);
        res.status(500).json({ success: false, message: "Server Error", error: error.message });
    }
};