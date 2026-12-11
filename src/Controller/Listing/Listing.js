import TraningList from "../../Modal/traininginstitute/TraningList.js";
import FranchiseList from "../../Modal/franchise/FranchiseList.js";
import SellerListing from "../../Modal/sales/SellerListing.js";
import {
    canCreateListing,
    resolveListingOwner,
    ListingOwnerError,
} from "../../services/listingOwnerService.js";

// controllers/franchiseController.js
import mongoose from "mongoose";

import traininginstitute from "../../Modal/traininginstitute/training_institute.js";
import franchise from "../../Modal/franchise/franchise.js";
import { uploadToCloudinary } from "../../Utils/imageUpload.js";
import ListingInterestSchema from "../../Modal/InterstedSchema/ListingInterestSchema.js";
import { maskPhone, maskEmail } from "../../Utils/maskContact.js";
import { getPremiumStatus } from "../../Utils/premium.js";

// ---------------------------------------------------------------------------
// Creating classified listings
//
// A listing always belongs to the owner of the business phone number:
//   - an existing account (any role) is reused unchanged
//   - otherwise a password-less, OTP-only account is created first
// The admin/staff member creating the listing is stored in `createdBy`.
// ---------------------------------------------------------------------------

const createClassifiedListing = async (Model, req, res, { domain, categoryLabel }) => {
    try {
        const actorId = req.user?._id || req.user?.id;

        if (!canCreateListing(req.user)) {
            return res.status(403).json({
                success: false,
                message: "You are not allowed to create this listing",
            });
        }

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

        if (!fullName || !phoneNumber || !email || !shopName || !status || !heading) {
            return res.status(400).json({
                success: false,
                message:
                    "Required fields (fullName, phoneNumber, email, shopName, status, heading) are missing",
            });
        }

        if (!["active", "inactive"].includes(status)) {
            return res.status(400).json({
                success: false,
                message: "status must be 'active' or 'inactive'",
            });
        }

        // Resolve the business owner from the phone number, not the creator.
        const { user: owner, created, phoneNormalized } = await resolveListingOwner({
            phoneNumber,
            fullName,
            shopName,
            email,
            domain,
        });

        // Same owner + phone + heading is treated as the same business listing.
        const duplicate = await Model.findOne({
            userId: owner._id,
            phoneNormalized,
            heading: String(heading).trim(),
        })
            .select("_id")
            .lean();

        if (duplicate && req.body.force !== true) {
            return res.status(409).json({
                success: false,
                code: "DUPLICATE_LISTING",
                message: "This listing already exists for this business number",
                data: { id: duplicate._id },
            });
        }

        // Upload advertisement images if provided
        let advertisementImages = [];
        if (req.files && req.files.length > 0) {
            for (let file of req.files) {
                const uploadResult = await uploadToCloudinary(file.buffer, "seller-listings");
                advertisementImages.push(uploadResult.secure_url);
            }
        }

        const isOwnerVerified = Boolean(owner.otp_verified);

        const newListing = new Model({
            userId: owner._id,
            createdBy: actorId,
            phoneNormalized,
            verificationStatus: isOwnerVerified ? "verified" : "unverified",
            verifiedAt: isOwnerVerified ? new Date() : undefined,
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
            contactVisibility: contactVisibility || "public",
            advertisementDetails,
            advertisementImages,
            termsAccepted,
        });

        await newListing.save();

        return res.status(201).json({
            success: true,
            message: `${categoryLabel} listing created successfully`,
            data: newListing,
            ownerCreated: created,
            verificationStatus: newListing.verificationStatus,
        });
    } catch (error) {
        if (error instanceof ListingOwnerError) {
            return res.status(error.status).json({
                success: false,
                code: error.code,
                message: error.message,
            });
        }
        console.error("Error creating listing:", error);
        return res.status(500).json({
            success: false,
            message: "Server error",
            error: error.message,
        });
    }
};

export const createTraningList = (req, res) =>
    createClassifiedListing(TraningList, req, res, {
        domain: "training",
        categoryLabel: "Training",
    });

export const createFranchiseList = (req, res) =>
    createClassifiedListing(FranchiseList, req, res, {
        domain: "franchise",
        categoryLabel: "Franchise",
    });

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
        // A listing owner may not have filled a seller profile yet. Listings are
        // owned directly by the resolved user id, so the profile row is optional.
        const commonSeller = SellerModel ? await SellerModel.findOne({ userId }).lean() : null;

        // Base filter
        const filter = { userId: userId || commonSeller?.userId };


        // Date filter (from–to)
        if (fromDate && toDate) {
            filter.createdAt = { $gte: new Date(fromDate), $lte: new Date(toDate) };
        } else if (fromDate) {
            filter.createdAt = { $gte: new Date(fromDate) };
        } else if (toDate) {
            filter.createdAt = { $lte: new Date(toDate) };
        }


        // Search filter
        if (search.trim()) {
            filter.$or = [
                { heading: { $regex: search, $options: "i" } },
                { shopName: { $regex: search, $options: "i" } },
                { description: { $regex: search, $options: "i" } },
                { short_description: { $regex: search, $options: "i" } },
                { address: { $regex: search, $options: "i" } },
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

        // Count total for pagination
        const total = await Model.countDocuments(filter);

        return res.status(200).json({
            success: true,
            count: listings.length,
            total,
            currentPage: Number(page),
            totalPages: Math.ceil(total / Number(limit)),
            profileExists: Boolean(commonSeller),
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


        // 🔹 Add interest status to each listing.
        // Unverified owners stay public but their contact details are masked so
        // a phone number is never exposed before the holder verifies it.
        const listingsWithInterest = listings.map(listing => {
            const listingId = listing._id.toString();
            const isInterested = userId ? interestedAdIds.includes(listingId) : false;

            // Legacy rows (no verificationStatus yet) are treated as verified
            // until the backfill migration runs.
            const isVerifiedOwner = listing.verificationStatus !== 'unverified';
            const isMasked = listing.contactVisibility === 'masked' || !isVerifiedOwner;

            const result = {
                ...listing,
                phoneNumber: isMasked ? maskPhone(listing.phoneNumber) : listing.phoneNumber,
                email: isMasked ? maskEmail(listing.email) : listing.email,
                isVerifiedOwner,
                verificationStatus: listing.verificationStatus || 'verified',
                isInterested,
                interestStatus: isInterested ? 'interested' : 'not_interested'
            };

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

        // Never disclose the contact of an owner who has not verified the phone
        // number yet, regardless of premium status.
        if (!isOwner && listing.verificationStatus === "unverified") {
            return res.status(403).json({
                success: false,
                code: "OWNER_UNVERIFIED",
                message: "This listing's owner has not verified the phone number yet.",
            });
        }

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

