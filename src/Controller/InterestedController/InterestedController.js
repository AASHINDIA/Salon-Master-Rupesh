import ListingInterestSchema from "../../Modal/InterstedSchema/ListingInterestSchema.js";
import InterestedNotification from "../../Modal/InterestedNotification/InterestedNotificationSchema.js";
import mongoose from "mongoose";
import FranchiseList from "../../Modal/franchise/FranchiseList.js";
import TraningList from "../../Modal/traininginstitute/TraningList.js";
import SellerListing from "../../Modal/sales/SellerListing.js";

const CATEGORY_MODELS = {
    FranchiseList,
    TraningList,
    SellerListing,
};
const VALID_CATEGORIES = Object.keys(CATEGORY_MODELS);


// Function to express interest in a listing
export const expressInterest = async (req, res) => {
    const { category, adId } = req.body;
    const interestedUserId = req.user.id;

    // 1. Validate inputs early (cheap, no DB)
    if (!category || !VALID_CATEGORIES.includes(category)) {
        return res.status(400).json({ message: 'Invalid category' });
    }
    if (!adId || !mongoose.Types.ObjectId.isValid(adId)) {
        return res.status(400).json({ message: 'Invalid adId' });
    }

    try {
        // 2. Fetch the ad by its category model
        const AdModel = CATEGORY_MODELS[category];
        const ad = await AdModel.findById(adId).lean();
        if (!ad) {
            return res.status(404).json({ message: 'Listing not found' });
        }

        // 3. Guard: listing must be active and not expired
        if (ad.status !== 'active') {
            return res.status(400).json({ message: 'Listing not available' });
        }
        if (ad.expiredAt && new Date(ad.expiredAt) < new Date()) {
            return res.status(400).json({ message: 'Listing has expired' });
        }

        // 4. Guard: owner cannot interest their own listing
        if (String(ad.userId) === String(interestedUserId)) {
            return res.status(400).json({ message: 'You cannot express interest in your own listing' });
        }

        // 5. Atomic txn: Interest + Notification must succeed together
        const session = await mongoose.startSession();
        session.startTransaction();
        try {
            const [interest] = await ListingInterestSchema.create([{
                interestedUserId,
                category,
                adId,
                adUserId: ad.userId,
            }], { session });

            await InterestedNotification.create([{
                interestId: interest._id,
                category,
                adId,
                interestedUserId,
                ownerUserId: ad.userId,
            }], { session });

            await session.commitTransaction();
            res.status(201).json({ message: 'Interest expressed successfully.' });
        } catch (txnError) {
            await session.abortTransaction().catch(() => {});
            // Duplicate key on the compound unique index = user already expressed interest
            if (txnError.code === 11000) {
                return res.status(409).json({ message: 'You have already expressed interest in this listing.' });
            }
            throw txnError;
        } finally {
            session.endSession();
        }
    } catch (error) {
        console.error('Error expressing interest:', error);
        res.status(500).json({ message: 'Server error' });
    }
};


// Function to get all interests expressed by the logged-in user    
export const getUserInterests = async (req, res) => {
    const interestedUserId = req.user._id;
    try {
        const interests = await ListingInterestSchema.find({
            interestedUserId
        }).populate('adId').populate('adUserId', 'name whatsapp_numbe');
        res.status(200).json(interests);
    }
    catch (error) {
        console.error('Error fetching user interests:', error);
        res.status(500).json({ message: 'Server error' });
    }
};




export const getInterestsForUserListings = async (req, res) => {
    const adUserId = req.user.id;
    const { adId } = req.params;
    const { page = 1, limit = 10, search = "" } = req.query;

    try {
        if (!mongoose.Types.ObjectId.isValid(adUserId)) {
            return res.status(400).json({ message: 'Invalid adUserId' });
        }
        if (adId && !mongoose.Types.ObjectId.isValid(adId)) {
            return res.status(400).json({ message: 'Invalid adId' });
        }

        const skip = (page - 1) * limit;

        // Base match
        const matchStage = {
            adUserId: new mongoose.Types.ObjectId(adUserId),
            ...(adId && { adId: new mongoose.Types.ObjectId(adId) })
        };

        // Base pipeline
        let pipeline = [
            { $match: matchStage },
            {
                $lookup: {
                    from: 'users',
                    localField: 'interestedUserId',
                    foreignField: '_id',
                    as: 'interestedUser'
                }
            },
            { $unwind: '$interestedUser' }
        ];

        // Apply search filter
        if (search) {
            pipeline.push({
                $match: {
                    $or: [
                        { 'interestedUser.name': { $regex: search, $options: 'i' } },
                        { 'interestedUser.whatsapp_numbe': { $regex: search, $options: 'i' } }
                    ]
                }
            });
        }

        // Get unique categories
        const categories = await ListingInterestSchema.distinct('category', matchStage);

        let interests = [];
        for (const category of categories) {
            let collectionName;
            switch (category) {
                case 'FranchiseList':
                    collectionName = 'franchiselists';
                    break;
                case 'TraningList':
                    collectionName = 'traninglists';
                    break;
                case 'SellerListing':
                    collectionName = 'sellerlistings';
                    break;
                default:
                    continue; // Skip invalid categories
            }

            const categoryPipeline = [
                ...pipeline,
                { $match: { category } },
                {
                    $lookup: {
                        from: collectionName,
                        localField: 'adId',
                        foreignField: '_id',
                        as: 'adDetails'
                    }
                },
                { $unwind: { path: '$adDetails', preserveNullAndEmptyArrays: true } }
            ];

            const categoryInterests = await ListingInterestSchema.aggregate(categoryPipeline);
            interests = interests.concat(categoryInterests);
        }

        // Sort and paginate
        interests.sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
        const total = interests.length;
        const paginatedInterests = interests.slice(skip, skip + parseInt(limit));

        res.status(200).json({
            page: parseInt(page),
            limit: parseInt(limit),
            total,
            totalPages: Math.ceil(total / limit),
            data: paginatedInterests
        });

    } catch (error) {
        console.error('Error fetching interests for user listings:', error.stack);
        res.status(500).json({ message: 'Server error', error: error.message });
    }
};




// Function to get every interest (lead) across all listings owned by the
// logged-in user, without requiring a specific adId.
export const getInterestsForAllUserListings = async (req, res) => {
    const adUserId = req.user.id;
    const { page = 1, limit = 10, search = "", category } = req.query;

    try {
        if (!mongoose.Types.ObjectId.isValid(adUserId)) {
            return res.status(400).json({ message: 'Invalid adUserId' });
        }

        const safePage = Math.max(1, Number(page) || 1);
        const safeLimit = Math.min(100, Math.max(1, Number(limit) || 10));

        const query = { adUserId };
        if (category && VALID_CATEGORIES.includes(category)) {
            query.category = category;
        }

        const populateQuery = () =>
            ListingInterestSchema.find(query)
                .populate('adId')
                .populate('interestedUserId', 'name whatsapp_number email')
                .sort({ createdAt: -1 })
                .lean();

        // Search runs across the interested user and the listing heading.
        if (search) {
            const rx = new RegExp(String(search).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
            const all = await populateQuery();
            const filtered = all.filter(
                (interest) =>
                    rx.test(interest.interestedUserId?.name || '') ||
                    rx.test(interest.interestedUserId?.whatsapp_number || '') ||
                    rx.test(interest.adId?.heading || '') ||
                    rx.test(interest.adId?.shopName || '')
            );
            const total = filtered.length;
            const start = (safePage - 1) * safeLimit;

            return res.status(200).json({
                success: true,
                page: safePage,
                limit: safeLimit,
                total,
                totalPages: Math.ceil(total / safeLimit),
                data: filtered.slice(start, start + safeLimit),
            });
        }

        const [total, data] = await Promise.all([
            ListingInterestSchema.countDocuments(query),
            populateQuery()
                .skip((safePage - 1) * safeLimit)
                .limit(safeLimit),
        ]);

        return res.status(200).json({
            success: true,
            page: safePage,
            limit: safeLimit,
            total,
            totalPages: Math.ceil(total / safeLimit),
            data,
        });
    } catch (error) {
        console.error('Error fetching interests for all user listings:', error.message);
        return res.status(500).json({ message: 'Server error', error: error.message });
    }
};

// Function to withdraw interest from a listing
export const withdrawInterest = async (req, res) => {
    const { interestId } = req.params;
    const interestedUserId = req.user._id;
    try {
        const interest = await ListingInterestSchema.findOne({ _id: interestId, interestedUserId });
        if (!interest) {
            return res.status(404).json({ message: 'Interest not found' });
        }
        await ListingInterestSchema.deleteOne({ _id: interestId });
        res.status(200).json({ message: 'Interest withdrawn successfully.' });
    }

    catch (error) {
        console.error('Error withdrawing interest:', error);
        res.status(500).json({ message: 'Server error' });
    }

};




// Function to get all interests (Admin only)
export const getAllInterests = async (req, res) => {
    try {
        const { adId } = req.body; // optional filter by adId
        let { page = 1, limit = 10, search = "" } = req.query;

        page = parseInt(page);
        limit = parseInt(limit);

        // Build query
        const query = {};
        if (adId) query.adId = adId;
        if (search) {
            // search by interestedUser name or email
            query.$or = [
                { "interestedUserId.name": { $regex: search, $options: "i" } },
                { "interestedUserId.email": { $regex: search, $options: "i" } }
            ];
        }

        const total = await ListingInterestSchema.countDocuments(query);

        const interests = await ListingInterestSchema.find(query)
            .populate('adId') // populate ad details
            .populate('interestedUserId', 'name whatsapp_number') // interested user info
            .populate('adUserId', 'name whatsapp_number') // ad owner info
            .skip((page - 1) * limit)
            .limit(limit)
            .sort({ createdAt: -1 }); // latest first

        res.status(200).json({
            total,
            page,
            limit,
            totalPages: Math.ceil(total / limit),
            interests
        });

    } catch (error) {
        console.error('Error fetching all interests:', error);
        res.status(500).json({ message: 'Server error' });
    }
};

// Function to delete an interest (Admin only)
export const deleteInterest = async (req, res) => {
    const { interestId } = req.params;
    try {
        const interest = await ListingInterestSchema.findById(interestId);
        if (!interest) {
            return res.status(404).json({ message: 'Interest not found' });
        }
        await ListingInterestSchema.deleteOne({ _id: interestId });
        res.status(200).json({ message: 'Interest deleted successfully.' });
    }
    catch (error) {
        console.error('Error deleting interest:', error);
        res.status(500).json({ message: 'Server error' });
    }
};
