import TraningList from "../../Modal/traininginstitute/TraningList.js";
import FranchiseList from "../../Modal/franchise/FranchiseList.js";
import SellerListing from "../../Modal/sales/SellerListing.js";

// controllers/franchiseController.js
import mongoose from "mongoose";

import traininginstitute from "../../Modal/traininginstitute/training_institute.js";
import franchise from "../../Modal/franchise/franchise.js";
import { uploadToCloudinary } from "../../Utils/imageUpload.js";
import ListingInterestSchema from "../../Modal/InterstedSchema/ListingInterestSchema.js";
import { maskPhone, maskEmail } from "../../Utils/maskContact.js";
import { getPremiumStatus } from "../../Utils/premium.js";

// creating Listing For
export const createTraningList = async (req, res) => {
    try {
        const userId = req.user.id;
        const {
            fullName,
            idDetails,
            phoneNumber,
            email,
            shopName,
            status,
            heading,
            description,
            short_description,
            address,
            country,
            contactVisibility,
            advertisementDetails,
            termsAccepted,
        } = req.body;

        // Validate required fields
        if (!fullName || !idDetails || !phoneNumber  || !shopName || !status || !heading ) {
            return res.status(400).json({
                success: false,
                message: "Required fields are missing or terms not accepted",
            });
        }



        if (!["active", "inactive"].includes(status)) {
            return res.status(400).json({ success: false, message: "status must be 'active' or 'inactive'" });
        }


        // Upload advertisement images if provided
        let advertisementImages = [];
        if (req.files && req.files.length > 0) {
            for (let file of req.files) {
                const uploadResult = await uploadToCloudinary(file.buffer, "seller-listings");
                advertisementImages.push(uploadResult.secure_url);
            }
        }

        // Create new listing
        const newListing = new TraningList({
            userId,
            fullName,
            idDetails,
            phoneNumber,
            email,
            shopName,
            status,
            heading,
            description,
            short_description,
            address,
            country,
            contactVisibility: contactVisibility || 'public',
            advertisementDetails,
            advertisementImages,
            termsAccepted,
        });

        await newListing.save();

        return res.status(201).json({
            success: true,
            message: "Seller listing created successfully",
            data: newListing,
        });
    } catch (error) {
        console.error("Error in createSellerListing:", error);
        return res.status(500).json({
            success: false,
            message: "Server error",
            error: error.message,
        });
    }
};

export const createFranchiseList = async (req, res) => {
    try {
        const userId = req.user.id;

        const {
            fullName,
            idDetails,
            phoneNumber,
            email,
            shopName,
            status,
            heading,
            description,
            short_description,
            address,
            country,
            contactVisibility,
            advertisementDetails,
            termsAccepted,
        } = req.body;

        // ---------- helpers ----------
        const isBlank = (v) => v === undefined || v === null || (typeof v === "string" && !v.trim());
        const clean = (v) => (typeof v === "string" ? v.trim() : v);
        const fail = (message) => res.status(400).json({ success: false, message });

        // ---------- required fields ----------
        const required = { fullName, idDetails, phoneNumber, shopName, status, heading };
        const missing = Object.entries(required)
            .filter(([, v]) => isBlank(v))
            .map(([k]) => k);

        if (missing.length) {
            return fail(`Missing required fields: ${missing.join(", ")}`);
        }

        // ---------- terms (multipart sends "true" as a string) ----------
        const accepted = termsAccepted === true || termsAccepted === "true";
        if (!accepted) {
            return fail("You must accept the terms and conditions");
        }

        // ---------- enums ----------
        if (!["active", "inactive"].includes(status)) {
            return fail("status must be 'active' or 'inactive'");
        }

        // Change these values to match your schema's enum
        const visibility = contactVisibility || "public";
        if (!["public", "private"].includes(visibility)) {
            return fail("contactVisibility must be 'public' or 'private'");
        }

        // ---------- format checks ----------
        const phone = String(phoneNumber).trim();
        if (!/^\+?[0-9\s-]{7,15}$/.test(phone)) {
            return fail("Invalid phone number");
        }

        if (!isBlank(email) && !/^\S+@\S+\.\S+$/.test(String(email).trim())) {
            return fail("Invalid email address");
        }

        // ---------- length limits ----------
        if (String(heading).trim().length > 150) {
            return fail("heading must be 150 characters or less");
        }
        if (!isBlank(short_description) && String(short_description).trim().length > 300) {
            return fail("short_description must be 300 characters or less");
        }
        if (!isBlank(description) && String(description).trim().length > 5000) {
            return fail("description must be 5000 characters or less");
        }

        // ---------- advertisementDetails (may arrive as JSON string) ----------
        let adDetails = advertisementDetails;
        if (typeof adDetails === "string" && adDetails.trim()) {
            try {
                adDetails = JSON.parse(adDetails);
            } catch {
                return fail("advertisementDetails must be valid JSON");
            }
        }

        // ---------- image validation ----------
        const MAX_IMAGES = 10;
        const files = req.files || [];

        if (files.length > MAX_IMAGES) {
            return fail(`You can upload a maximum of ${MAX_IMAGES} images`);
        }
        for (const file of files) {
            if (!file.mimetype?.startsWith("image/")) {
                return fail(`Invalid file type: ${file.originalname}. Only images are allowed`);
            }
        }

        // ---------- upload images (in parallel) ----------
        const advertisementImages = await Promise.all(
            files.map(async (file) => {
                const result = await uploadToCloudinary(file.buffer, "seller-listings");
                return result.secure_url;
            })
        );

        // ---------- create listing ----------
        const newListing = new FranchiseList({
            userId,
            fullName: clean(fullName),
            idDetails: clean(idDetails),
            phoneNumber: phone,
            email: isBlank(email) ? undefined : String(email).trim().toLowerCase(),
            shopName: clean(shopName),
            status,
            heading: clean(heading),
            description: clean(description),
            short_description: clean(short_description),
            address: clean(address),
            country: clean(country),
            contactVisibility: visibility,
            advertisementDetails: adDetails,
            advertisementImages,
            termsAccepted: accepted,
        });

        await newListing.save();

        return res.status(201).json({
            success: true,
            message: "Franchise listing created successfully",
            data: newListing,
        });
    } catch (error) {
        console.error("Error in createFranchiseList:", error);

        // Mongoose schema validation errors -> 400
        if (error.name === "ValidationError") {
            return res.status(400).json({
                success: false,
                message: Object.values(error.errors).map((e) => e.message).join(", "),
            });
        }

        return res.status(500).json({
            success: false,
            message: "Server error",
            ...(process.env.NODE_ENV !== "production" && { error: error.message }),
        });
    }
};


// creating and Updating Profile of Listers

export const createOrUpdatetraininginstitute = async (req, res) => {
    try {
        const userId = req.user.id; // ✅ fixed: req.use.id → req.user.id (assuming JWT middleware)
        const { fullName, phoneNumber, email, panNumber } = req.body;

        // Validate required fields
        if (!userId || !fullName || !phoneNumber || !email || !panNumber) {
            return res.status(400).json({
                success: false,
                message:
                    "All required fields (userId, fullName, phoneNumber, email, panNumber) must be provided",
            });
        }

        let profileImageUrl = null;

        // ✅ Handle image upload if file is provided
        if (req.file) {
            try {
                const uploadResult = await uploadToCloudinary(req.file.buffer, "sellers");
                profileImageUrl = uploadResult.secure_url;
            } catch (uploadError) {
                console.error("Cloudinary upload error:", uploadError);
                return res.status(500).json({
                    success: false,
                    message: "Image upload failed",
                    error: uploadError.message,
                });
            }
        }

        // ✅ Check if seller already exists
        let seller = await traininginstitute.findOne({ userId });

        if (seller) {
            // Update existing seller
            seller.fullName = fullName || seller.fullName;
            seller.phoneNumber = phoneNumber || seller.phoneNumber;
            seller.email = email || seller.email;
            seller.panNumber = panNumber || seller.panNumber;

            // only update image if new one provided
            if (profileImageUrl) seller.profileImage = profileImageUrl;

            await seller.save();

            return res.status(200).json({
                success: true,
                message: "Seller profile updated successfully",
                data: seller,
            });
        } else {
            // Create new seller
            const newSeller = new traininginstitute({
                userId,
                fullName,
                phoneNumber,
                email,
                panNumber,
                profileImage: profileImageUrl,
            });

            await newSeller.save();

            return res.status(201).json({
                success: true,
                message: "Seller profile created successfully",
                data: newSeller,
            });
        }
    } catch (error) {
        console.error("Error in createOrUpdateCommonSeller:", error);
        return res.status(500).json({
            success: false,
            message: "Server error",
            error: error.message,
        });
    }
};


export const createOrUpdatefranchise = async (req, res) => {
    try {
        const userId = req.user.id; // ✅ fixed: req.use.id → req.user.id (assuming JWT middleware)
        const { fullName, phoneNumber, email, panNumber } = req.body;

        // Validate required fields
        if (!userId || !fullName || !phoneNumber || !email || !panNumber) {
            return res.status(400).json({
                success: false,
                message:
                    "All required fields (userId, fullName, phoneNumber, email, panNumber) must be provided",
            });
        }

        let profileImageUrl = null;

        // ✅ Handle image upload if file is provided
        if (req.file) {
            try {
                const uploadResult = await uploadToCloudinary(req.file.buffer, "sellers");
                profileImageUrl = uploadResult.secure_url;
            } catch (uploadError) {
                console.error("Cloudinary upload error:", uploadError);
                return res.status(500).json({
                    success: false,
                    message: "Image upload failed",
                    error: uploadError.message,
                });
            }
        }

        // ✅ Check if seller already exists
        let seller = await franchise.findOne({ userId });

        if (seller) {
            // Update existing seller
            seller.fullName = fullName || seller.fullName;
            seller.phoneNumber = phoneNumber || seller.phoneNumber;
            seller.email = email || seller.email;
            seller.panNumber = panNumber || seller.panNumber;

            // only update image if new one provided
            if (profileImageUrl) seller.profileImage = profileImageUrl;

            await seller.save();

            return res.status(200).json({
                success: true,
                message: "Seller profile updated successfully",
                data: seller,
            });
        } else {
            // Create new seller
            const newSeller = new franchise({
                userId,
                fullName,
                phoneNumber,
                email,
                panNumber,
                profileImage: profileImageUrl,
            });

            await newSeller.save();

            return res.status(201).json({
                success: true,
                message: "Seller profile created successfully",
                data: newSeller,
            });
        }
    } catch (error) {
        console.error("Error in createOrUpdateCommonSeller:", error);
        return res.status(500).json({
            success: false,
            message: "Server error",
            error: error.message,
        });
    }
};


// get profile of the listers

export const gettraininginstituteProfile = async (req, res) => {
    try {
        const userId = req.user?.id;

        if (!userId) {
            return res.status(400).json({
                success: false,
                message: "User ID is required to fetch profile",
            });
        }

        const seller = await traininginstitute.findOne({ userId }).populate("userId", "name email");

        if (!seller) {
            return res.status(404).json({
                success: false,
                message: "Seller profile not found",
            });
        }

        return res.status(200).json({
            success: true,
            message: "Seller profile fetched successfully",
            data: seller,
        });
    } catch (error) {
        console.error("Error fetching seller profile:", error);
        return res.status(500).json({
            success: false,
            message: "Server error",
            error: error.message,
        });
    }
};

export const getfranchiseProfile = async (req, res) => {
    try {
        const userId = req.user?.id;

        if (!userId) {
            return res.status(400).json({
                success: false,
                message: "User ID is required to fetch profile",
            });
        }

        const seller = await franchise.findOne({ userId }).populate("userId", "name email");

        if (!seller) {
            return res.status(404).json({
                success: false,
                message: "Seller profile not found",
            });
        }

        return res.status(200).json({
            success: true,
            message: "Seller profile fetched successfully",
            data: seller,
        });
    } catch (error) {
        console.error("Error fetching seller profile:", error);
        return res.status(500).json({
            success: false,
            message: "Server error",
            error: error.message,
        });
    }
};





// get The Priclur User Listing


// Utility function for filtering, search, pagination, and sorting
const getFilteredListings = async (Model, userId, SellerModel, req, res) => {
    try {
        const { search = "", fromDate, toDate, page = 1, limit = 10, sort = "latest" } = req.query;

        // Find seller by user ID
        const commonSeller = await SellerModel.findOne({ userId });

        if (!commonSeller) {
            return res.status(404).json({
                success: false,
                message: "Seller profile not found",
            });
        }

        // Base filter
        const filter = { userId: commonSeller.userId };


        // Date filter (from–to)
        if (fromDate && toDate) {
            filter.createdAt = { $gte: new Date(fromDate), $lte: new Date(toDate) };
        } else if (fromDate) {
            filter.createdAt = { $gte: new Date(fromDate) };
        } else if (toDate) {
            filter.createdAt = { $lte: new Date(toDate) };
        }


        // Search filter (optional: modify fields like title, description, etc.)
        if (search.trim()) {
            filter.$or = [
                { title: { $regex: search, $options: "i" } },
                { description: { $regex: search, $options: "i" } },
            ];
        }

        // Pagination setup
        const skip = (Number(page) - 1) * Number(limit);

        // Sorting
        const sortOrder = sort === "old" ? 1 : -1; // latest = descending

        // Fetch data
        const listings = await Model.find(filter)
            .sort({ createdAt: sortOrder })
            .skip(skip)
            .limit(Number(limit));

        console.log("listings", listings);
        // Count total for pagination
        const total = await Model.countDocuments(filter);

        return res.status(200).json({
            success: true,
            count: listings.length,
            total,
            currentPage: Number(page),
            totalPages: Math.ceil(total / Number(limit)),
            data: listings,
        });
    } catch (error) {
        console.error("Error fetching listings:", error);
        return res.status(500).json({
            success: false,
            message: "Server error",
            error: error.message,
        });
    }
};

// Training institute listings
export const gettraininginstituteListingsByUser = async (req, res) => {
    const userId = req.user.id;
    await getFilteredListings(TraningList, userId, traininginstitute, req, res);
};

// Franchise listings
export const getfranchiseListingsByUser = async (req, res) => {
    const userId = req.user.id;
    await getFilteredListings(FranchiseList, userId, franchise, req, res);
};



// More optimized version using aggregation
export const getPublicFranchiseListings = async (Model, req, res) => {
    // Debug ID for tracking this request

    const debugId = `req_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`;

    try {
        const {
            search = "",        // text search
            fromDate,
            toDate,
            city,
            state,
            country,
            page = 1,
            limit = 50,
            sort = "latest",    // latest | old
        } = req.query;

        const filter = {};
        const userId = req.user?.id;

        ;

        // 🔹 Show only ACTIVE + NON-EXPIRED listings
        const now = new Date();
        filter.status = "active";
        filter.expiredAt = { $gte: now };



        // 🔹 Search filter
        if (search.trim()) {
            filter.$or = [
                { heading: { $regex: search, $options: "i" } },
                { shopName: { $regex: search, $options: "i" } },
                { description: { $regex: search, $options: "i" } },
                { short_description: { $regex: search, $options: "i" } },
                { advertisementDetails: { $regex: search, $options: "i" } },
                { address: { $regex: search, $options: "i" } },
            ];

        }

        // 🔹 Date range filter (createdAt)
        if (fromDate && toDate) {
            filter.createdAt = { $gte: new Date(fromDate), $lte: new Date(toDate) };

        } else if (fromDate) {
            filter.createdAt = { $gte: new Date(fromDate) };

        } else if (toDate) {
            filter.createdAt = { $lte: new Date(toDate) };

        }

        // 🔹 City/state match (address contains)
        if (city) {
            filter.address = { $regex: city, $options: "i" };

        }
        if (state) {
            filter.address = { $regex: state, $options: "i" };

        }

        if (country) {
            filter.country = { $regex: country, $options: "i" };

        }

        // 🔹 Pagination setup
        const skip = (Number(page) - 1) * Number(limit);


        // 🔹 Sort by created date
        const sortOrder = sort === "old" ? 1 : -1;

        // 🔹 Get user's interested ad IDs if user is logged in
        let interestedAdIds = [];
        if (userId) {


            const startTime = Date.now();
            const interests = await ListingInterestSchema.find({
                interestedUserId: userId,
                category: Model.modelName
            });
            const interestTime = Date.now() - startTime;

            interestedAdIds = interests.map(interest => interest.adId.toString());


            // Uncomment if you want to exclude interested ads
            // filter._id = { $nin: interestedAdIds };
            // console.log(`[${debugId}] Excluding interested ads from results`);
        } else {
            // console.log(`[${debugId}] No user ID - skipping interest check`);
        }

        // console.log(`[${debugId}] Final filter before query:`, JSON.stringify(filter, null, 2));

        // 🔹 Fetch listings
        // console.log(`[${debugId}] Starting database query...`);
        const queryStartTime = Date.now();

        const listings = await Model.find(filter)
            .sort({ createdAt: sortOrder })
            .skip(skip)
            .limit(Number(limit))
            .lean();

        const queryTime = Date.now() - queryStartTime;


        // 🔹 Add interest status to each listing (mask contact if owner chose 'masked')
        const listingsWithInterest = listings.map(listing => {
            const listingId = listing._id.toString();
            const isInterested = userId ? interestedAdIds.includes(listingId) : false;

            const isMasked = listing.contactVisibility === 'masked';
            const result = {
                ...listing,
                phoneNumber: isMasked ? maskPhone(listing.phoneNumber) : listing.phoneNumber,
                email: isMasked ? maskEmail(listing.email) : listing.email,
                isInterested,
                interestStatus: isInterested ? 'interested' : 'not_interested'
            };

            // Debug individual listing interest status


            return result;
        });


        const countStartTime = Date.now();
        const total = await Model.countDocuments(filter);
        const countTime = Date.now() - countStartTime;


        // Calculate final statistics
        const interestedCount = listingsWithInterest.filter(l => l.isInterested).length;
        const notInterestedCount = listingsWithInterest.length - interestedCount;


        // ✅ Response


        const response = {
            success: true,
            total,
            count: listingsWithInterest.length,
            currentPage: Number(page),
            totalPages: Math.ceil(total / Number(limit)),
            userInterestedCount: interestedAdIds.length,

            data: listingsWithInterest,
        };


        return res.status(200).json(response);

    } catch (error) {

        return res.status(500).json({
            success: false,
            message: "Server error while fetching listings",
            error: error.message,

        });
    }
};

// For franchise listings
export const getFranchiseListings = (req, res) => {
    return getPublicFranchiseListings(FranchiseList, req, res);
};


// For brand listings
export const getTraningListListings = (req, res) => {
    return getPublicFranchiseListings(TraningList, req, res);
};

// For dealer listings
export const getSellerListing = (req, res) => {
    return getPublicFranchiseListings(SellerListing, req, res);
};


const REVEAL_LISTING_MODELS = {
    FranchiseList,
    TraningList,
    SellerListing,
};

const revealPayload = (listingType, listingId, listing) => ({
    listingType,
    listingId,
    phoneNumber: listing.phoneNumber,
    email: listing.email,
});

/**
 * Reveal a masked listing contact.
 *
 * Priority: owner > public contactVisibility > premium.
 * Non-premium users cannot reveal masked contacts.
 */
export const revealListingContact = async (req, res) => {
    try {
        const userId = req.user?._id || req.user?.id;
        const { listingType, listingId } = req.body || {};

        const Model = REVEAL_LISTING_MODELS[listingType];

        if (!Model) {
            return res.status(400).json({ success: false, message: "Invalid listing type" });
        }

        if (!mongoose.Types.ObjectId.isValid(listingId)) {
            return res.status(400).json({ success: false, message: "Invalid listing id" });
        }

        const listing = await Model.findById(listingId).lean();

        if (!listing) {
            return res.status(404).json({ success: false, message: "Listing not found" });
        }

        if (listing.status === "inactive" || (listing.expiredAt && new Date(listing.expiredAt).getTime() <= Date.now())) {
            return res.status(410).json({ success: false, message: "This listing is no longer available" });
        }

        const isOwner = Boolean(listing.userId && listing.userId.toString() === userId.toString());
        const premium = await getPremiumStatus(userId);

        const directSource = isOwner
            ? "owner"
            : listing.contactVisibility !== "masked"
                ? "public"
                : premium.isPremium
                    ? "premium"
                    : null;

        if (directSource) {
            res.set("Cache-Control", "no-store");

            return res.status(200).json({
                success: true,
                source: directSource,
                data: revealPayload(listingType, listing._id, listing),
            });
        }

        return res.status(403).json({
            success: false,
            code: "PREMIUM_REQUIRED",
            message: "Upgrade to premium to reveal this contact.",
        });
    } catch (error) {
        console.error("REVEAL_LISTING_CONTACT_ERROR:", error);
        return res.status(500).json({ success: false, message: "Internal server error" });
    }
};

