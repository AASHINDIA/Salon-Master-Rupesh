


import { uploadToCloudinary } from '../../Utils/imageUpload.js';
import mongoose from 'mongoose';
import Candidate from '../../Modal/Candidate/Candidate.js'
import { maskName } from '../../Utils/maskContact.js';
import { resolvePrice } from '../../services/paywallService.js';
import {
    EMPLOYEE_PROFILE_CONTACT,
    getEmployeeAccess,
    buildContactLock,
    shapeContact,
    unlockEndpointForEmployee,
} from '../../services/profileAccess.service.js';
import { evaluateCandidateProfile } from '../../services/candidateProfileCompletion.service.js';
// Generate unique name like wo232
const generateUniqueName = () => {
    const letters = 'abcdefghijklmnopqrstuvwxyz';
    const numbers = '0123456789';
    let result = '';

    // Add 2 random letters
    for (let i = 0; i < 2; i++) {
        result += letters.charAt(Math.floor(Math.random() * letters.length));
    }

    // Add 3 random numbers
    for (let i = 0; i < 3; i++) {
        result += numbers.charAt(Math.floor(Math.random() * numbers.length));
    }

    return result;
};

// Get candidate profile
export const getCandidateProfile = async (req, res) => {
    try {
        const userId = req.user._id;

        const candidate = await Candidate.findOne({ user_id: userId })
            .populate('skills')  // Populate full skill details
            .populate('user_id', 'email role');

        if (!candidate) {
            return res.status(404).json({
                success: false,
                message: 'Candidate profile not found'
            });
        }

        // Include virtual age field in response
        const candidateData = candidate.toObject();
        candidateData.age = candidate.age;

        res.status(200).json({
            success: true,
            data: candidateData
        });
    } catch (error) {
        res.status(500).json({
            success: false,
            message: 'Server error',
            error: error.message
        });
    }
};

// Check whether the logged-in candidate's profile is complete
export const getCandidateProfileStatus = async (req, res) => {
    try {
        const userId = req.user._id;
        const candidate = await Candidate.findOne({ user_id: userId });

        if (!candidate) {
            const emptyReport = evaluateCandidateProfile({});
            return res.status(200).json({
                success: true,
                data: {
                    ...emptyReport,
                    isProfileCompleted: false,
                    hasProfile: false,
                },
            });
        }

        const report = evaluateCandidateProfile(candidate);
        const isProfileCompleted = report.isComplete;

        // Keep the stored flag in sync if it drifted from the live evaluation.
        if (candidate.isProfileCompleted !== isProfileCompleted) {
            await Candidate.updateOne(
                { _id: candidate._id },
                { $set: { isProfileCompleted } }
            );
        }

        res.status(200).json({
            success: true,
            data: {
                ...report,
                isProfileCompleted,
                hasProfile: true,
            },
        });
    } catch (error) {
        res.status(500).json({
            success: false,
            message: 'Server error',
            error: error.message
        });
    }
};

// Create or update candidate profile
export const saveCandidateProfile = async (req, res) => {
    const session = await mongoose.startSession();
    session.startTransaction();


    try {
        const userId = req.user._id;
        const {
            name,
            preferred_locations,
            date_of_birth,
            address,
            pan_no,
            contact_no,
            id_type,
            id_detail,
            education,
            certificates,
            skills,
            services,
            looking_job_location,
            looking_for_job,
            joining_date,
            portfolio_links,
            gender,
            expected_salary,
            available_for_join
        } = req.body;

        let candidate = await Candidate.findOne({ user_id: userId }).session(session);

        if (!candidate) {
            candidate = new Candidate({
                user_id: userId,
                uniquename: generateUniqueName(),
                name: name || 'New Candidate',
                gender: gender || 'other',
                address: {
                    country: "",
                    state: "",
                    city: "",
                    pincode: "",
                    countryIsoCode: "",
                    stateIsoCode: ""
                }
            });
        }




        if (req.files && req.files.image && req.files.image[0]) {
            console.log('Processing image upload:', {
                originalname: req.files.image[0].originalname,
                mimetype: req.files.image[0].mimetype,
                size: req.files.image[0].size
            });
            const result = await uploadToCloudinary(req.files.image[0].buffer, 'worker-profile');
            if (!result.secure_url) {
                throw new Error('Failed to upload image to Cloudinary');
            }
            candidate.image = result.secure_url;
        } else {
            console.log('No image file received');

        }
        /** ---------------------------
         * Basic Details
         ---------------------------- */
        if (name !== undefined) candidate.name = name;

        /** Preferred Locations */
        if (preferred_locations !== undefined) {
            let locationsArray = typeof preferred_locations === 'string'
                ? JSON.parse(preferred_locations)
                : preferred_locations;
            candidate.preferred_locations = Array.isArray(locationsArray) ? locationsArray : [];
        }

        /** Date of Birth */
        if (date_of_birth !== undefined) {
            const parsedDOB = new Date(date_of_birth);
            if (!isNaN(parsedDOB.getTime())) {
                candidate.date_of_birth = parsedDOB;
            }
        }

        /** Address */
        if (address !== undefined) {
            let addressObj = typeof address === 'string' ? JSON.parse(address) : address;
            candidate.address = {
                country: addressObj.country || candidate.address?.country || '',
                state: addressObj.state || candidate.address?.state || '',
                city: addressObj.city || candidate.address?.city || '',
                pincode: addressObj.pincode || candidate.address?.pincode || '',
                countryIsoCode: addressObj.countryIsoCode || candidate.address?.countryIsoCode || '',
                stateIsoCode: addressObj.stateIsoCode || candidate.address?.stateIsoCode || ''
            };
        }

        if (pan_no !== undefined) candidate.pan_no = pan_no;
        if (contact_no !== undefined) candidate.contact_no = contact_no;

        /** ---------------------------
         * ID Type + ID Details
         ---------------------------- */
        if (id_type !== undefined && id_type.trim() !== "") {
            candidate.id_type = id_type;
        }

        if (id_detail !== undefined) {
            let idDetailObj = typeof id_detail === 'string' ? JSON.parse(id_detail) : id_detail;

            if (req.files?.id_front) {
                const frontUpload = await uploadToCloudinary(req.files.id_front[0].buffer, 'id-cards');
                idDetailObj.front_image = frontUpload.secure_url;
            }
            if (req.files?.id_back) {
                const backUpload = await uploadToCloudinary(req.files.id_back[0].buffer, 'id-cards');
                idDetailObj.back_image = backUpload.secure_url;
            }

            candidate.id_detail = {
                number: idDetailObj.number || candidate.id_detail?.number || '',
                front_image: idDetailObj.front_image || candidate.id_detail?.front_image || '',
                back_image: idDetailObj.back_image || candidate.id_detail?.back_image || ''
            };
        }

        /** Gender */
        if (gender !== undefined) candidate.gender = gender;

        /** Expected Salary */
        if (expected_salary !== undefined) {
            let salaryObj = typeof expected_salary === 'string'
                ? JSON.parse(expected_salary)
                : expected_salary;
            candidate.expected_salary = {
                min: salaryObj.min || 0,
                max: salaryObj.max || 0
            };
        }

        /** Education */
        if (education !== undefined) {
            candidate.education = typeof education === 'string'
                ? JSON.parse(education)
                : education;
        }

        /** Certificates */
        if (certificates !== undefined) {
            candidate.certificates = typeof certificates === 'string'
                ? JSON.parse(certificates)
                : certificates;
        }

        /** Skills */
        if (skills !== undefined) {
            let skillsArray = typeof skills === 'string'
                ? JSON.parse(skills)
                : skills;
            if (!Array.isArray(skillsArray)) skillsArray = [skillsArray];
            candidate.skills = skillsArray
                .map(id => id ? new mongoose.Types.ObjectId(id) : null)
                .filter(Boolean);
        }

        /** Services */
        if (services !== undefined) {
            let servicesArray = typeof services === 'string'
                ? JSON.parse(services)
                : services;
            candidate.services = Array.isArray(servicesArray)
                ? servicesArray.map(s => typeof s === 'object' ? s.name : s)
                : [];
        }

        /** Looking Job Location (india | outside_india | both) */
        const LOOKING_FOR_JOB_OPTIONS = ['india', 'outside_india', 'both', ''];
        const lookingValue = looking_for_job !== undefined ? looking_for_job : looking_job_location;
        if (lookingValue !== undefined) {
            if (!LOOKING_FOR_JOB_OPTIONS.includes(lookingValue)) {
                await session.abortTransaction();
                session.endSession();
                return res.status(400).json({
                    success: false,
                    message: 'looking_for_job must be one of: india, outside_india, both'
                });
            }
            candidate.looking_for_job = lookingValue;
            candidate.looking_job_location = lookingValue;
        }

        /** Joining Date (Safe parse) */
        if (joining_date !== undefined) {
            const parsedDate = new Date(joining_date);
            if (!isNaN(parsedDate.getTime())) {
                candidate.joining_date = parsedDate;
            }
        }

        /** Portfolio Links */
        if (portfolio_links !== undefined) {
            candidate.portfolio_links = typeof portfolio_links === 'string'
                ? JSON.parse(portfolio_links)
                : portfolio_links;
        }

        /** Available for Join */
        // if (available_for_join !== undefined) candidate.available_for_join = available_for_join;
        /** Available for Join */
        if (available_for_join !== undefined) {
            if (available_for_join === true) {
                // Only set start date if previously false or not set
                if (!candidate.available_for_join) {
                    candidate.available_for_join_start = Date.now();
                }
            } else if (available_for_join === false) {
                // Reset start date if set to false
                candidate.available_for_join_start = null;
            }

            candidate.available_for_join = available_for_join;
        }

        /** ---------------------------
         * Save & Commit
         ---------------------------- */
        candidate.isProfileCompleted = evaluateCandidateProfile(candidate).isComplete;

        await candidate.save({ session });
        await session.commitTransaction();
        session.endSession();

        res.status(200).json({
            success: true,
            message: 'Candidate profile saved successfully',
            data: candidate.toObject()
        });
    } catch (error) {
        await session.abortTransaction();
        session.endSession();
        res.status(500).json({
            success: false,
            message: 'Error saving candidate profile',
            error: error.message
        });
    }
};




// Masking is provided by src/Utils/maskContact.js (maskName / maskPhone).
export const getAllCandidates = async (req, res) => {
    try {
        let {
            page = 1,
            limit = 10,
            search = "",
            sortBy = "createdAt",
            sortOrder = "desc",
            country,
            state,
            city,
            skill
        } = req.query;

        page = parseInt(page);
        limit = parseInt(limit);

        // Build query object
        let query = {
            // isProfileCompleted: true // ✅ Only salons with completed profiles
        };

        // Search by candidate name or location
        if (search) {
            query.$or = [
                { name: { $regex: search, $options: "i" } },
                { location: { $regex: search, $options: "i" } }
            ];
        }

        // Filters
        if (country) query["address.country"] = country;
        if (state) query["address.state"] = state;
        if (city) query["address.city"] = city;

        // Filter by skill
        if (skill) {
            query.skills = skill; // skill should be ObjectId from Skill model
        }

        // Sorting
        let sortOptions = {};
        sortOptions[sortBy] = sortOrder === "asc" ? 1 : -1;

        // Fetch candidates
        let candidates = await Candidate.find(query)
            .select("name address skills expected_salary contact_no portfolio_links")
            .populate("skills", "name")
            .sort(sortOptions)
            .skip((page - 1) * limit)
            .limit(limit);

        const viewerId = req.user?._id || null;
        const pricePaise = await resolvePrice({ resourceType: EMPLOYEE_PROFILE_CONTACT });

        // Mask name & contact until the viewer unlocks each employee profile.
        candidates = await Promise.all(
            candidates.map(async (c) => {
                const access = viewerId
                    ? await getEmployeeAccess({ viewerId, candidateId: c._id })
                    : { isUnlocked: false, entitlement: null };

                const lock = await buildContactLock({
                    resourceType: EMPLOYEE_PROFILE_CONTACT,
                    resourceId: c._id,
                    isUnlocked: access.isUnlocked,
                    unlockEndpoint: unlockEndpointForEmployee(c._id),
                    pricePaise: access.isUnlocked ? 0 : pricePaise,
                });

                const contact = shapeContact({
                    isUnlocked: access.isUnlocked,
                    phone: c.contact_no,
                    email: c.email,
                    socialLinks: c.portfolio_links,
                });

                return {
                    ...c._doc,
                    name: access.isUnlocked ? (c.name || "") : maskName(c.name),
                    contact_no: contact.phone,
                    email: contact.email,
                    social_links: contact.social_links,
                    portfolio_links: contact.social_links,
                    is_unlocked: access.isUnlocked,
                    ...lock,
                };
            })
        );

        // Count total
        const totalCandidates = await Candidate.countDocuments(query);

        res.status(200).json({
            success: true,
            page,
            totalPages: Math.ceil(totalCandidates / limit),
            totalCandidates,
            data: candidates
        });

    } catch (error) {
        res.status(500).json({
            success: false,
            message: "Server error",
            error: error.message
        });
    }
};


