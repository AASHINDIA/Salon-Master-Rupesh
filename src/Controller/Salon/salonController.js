import Salon from '../../Modal/Salon/Salon.js';
import { uploadToCloudinary } from '../../Utils/imageUpload.js';
import { ensureOwnerMember } from '../../services/ownershipService.js';
import mongoose from 'mongoose';
import { maskName, maskPhone } from '../../Utils/maskContact.js';
import { resolvePrice } from '../../services/paywallService.js';
import {
    SALON_PROFILE_CONTACT,
    getSalonAccess,
    buildContactLock,
    shapeContact,
    unlockEndpointForSalon,
    unlockSalonProfile,
} from '../../services/profileAccess.service.js';

const salonSocialLinks = (salon = {}) =>
    [
        salon.instagram_link && { platform: 'instagram', url: salon.instagram_link },
        salon.facebook_link && { platform: 'facebook', url: salon.facebook_link },
        salon.youtube_link && { platform: 'youtube', url: salon.youtube_link },
    ].filter(Boolean);

// Generate unique name for salon (e.g., "sl123")
const generateUniqueSalonName = () => {
    const letters = 'abcdefghijklmnopqrstuvwxyz';
    const numbers = '0123456789';
    let result = 'sl';

    for (let i = 0; i < 3; i++) {
        result += numbers.charAt(Math.floor(Math.random() * numbers.length));
    }

    return result;
};

// Get salon profile
export const getSalonProfile = async (req, res) => {
    try {
        const userId = req.user._id;

        const salon = await Salon.findOne({ user_id: userId })
            .populate('user_id', 'email role');

        if (!salon) {
            return res.status(404).json({
                success: false,
                message: 'Please complete your profile to continue.'
            });
        }

        const salonData = salon.toObject();
        salonData.total_employees_count = salon.total_employees_count;

        res.status(200).json({
            success: true,
            data: salonData
        });
    } catch (error) {
        res.status(500).json({
            success: false,
            message: 'Server error',
            error: error.message
        });
    }
};

// Create or update salon profile
export const saveSalonProfile = async (req, res) => {
    const session = await mongoose.startSession();
    session.startTransaction();

    try {
        const userId = req.user._id;
        const {
            identification_number,
            brand_name,
            salon_name,
            year_of_start,
            address,
            contact_number,
            whatsapp_number,
            company_name,
            registered_address,
            gst_number,
            pan_number,
            instagram_link,
            facebook_link,
            youtube_link,
            shop_area,
            female_employees_count,
            male_employees_count,
            managers_count,
            payment_credit,
            location,
            requires_employee_recruitment,
            requires_product_training,
            requires_product_order
        } = req.body;

        let salon = await Salon.findOne({ owner_id: userId }).session(session);
        if (!salon) {
            salon = await Salon.findOne({ user_id: userId }).session(session);
        }

        if (!salon) {
            const uniqueName = generateUniqueSalonName();
            salon = new Salon({
                user_id: userId,
                owner_id: userId,
                salon_name: salon_name || 'My Salon',
                unique_name: uniqueName,
                slug: uniqueName,
                is_claimed: true,
                claimed_at: new Date(),
                claim_status: 'VERIFIED',
                listing_status: 'PUBLISHED',
                source_type: 'OWNER_PROVIDED',
                phone_source: 'OWNER',
            });
        }

        if (req.file?.buffer) {
            const result = await uploadToCloudinary(req.file.buffer, 'salon-profile');
            salon.image_path = result.secure_url;
        }

        if (identification_number !== undefined) salon.identification_number = identification_number;
        if (brand_name !== undefined) salon.brand_name = brand_name;
        if (salon_name !== undefined) salon.salon_name = salon_name;
        if (year_of_start !== undefined) salon.year_of_start = year_of_start;

        if (address !== undefined) {
            let addressObj = typeof address === 'string' ? JSON.parse(address) : address;

            const requiredFields = ['country', 'state', 'city', 'pincode'];
            for (const field of requiredFields) {
                if (!addressObj[field]) {
                    throw new Error(`Address field "${field}" is required`);
                }
            }

            salon.address = {
                country: addressObj.country,
                state: addressObj.state,
                city: addressObj.city,
                pincode: addressObj.pincode,
                countryIsoCode: addressObj.countryIsoCode || salon.address?.countryIsoCode || '',
                stateIsoCode: addressObj.stateIsoCode || salon.address?.stateIsoCode || ''
            };
        }

        if (contact_number !== undefined) salon.contact_number = contact_number;
        if (whatsapp_number !== undefined) salon.whatsapp_number = whatsapp_number;
        if (company_name !== undefined) salon.company_name = company_name;
        if (registered_address !== undefined) salon.registered_address = registered_address;
        if (gst_number !== undefined) salon.gst_number = gst_number;
        if (pan_number !== undefined) salon.pan_number = pan_number;
        if (instagram_link !== undefined) salon.instagram_link = instagram_link;
        if (facebook_link !== undefined) salon.facebook_link = facebook_link;
        if (youtube_link !== undefined) salon.youtube_link = youtube_link;
        if (shop_area !== undefined) salon.shop_area = parseFloat(shop_area) || 0;
        if (female_employees_count !== undefined) salon.female_employees_count = parseInt(female_employees_count) || 0;
        if (male_employees_count !== undefined) salon.male_employees_count = parseInt(male_employees_count) || 0;
        if (managers_count !== undefined) salon.managers_count = parseInt(managers_count) || 0;
        if (payment_credit !== undefined) salon.payment_credit = parseFloat(payment_credit) || 0;
        if (location !== undefined) salon.location = location;

        if (requires_employee_recruitment !== undefined) {
            salon.requires_employee_recruitment = requires_employee_recruitment === 'true' || requires_employee_recruitment === true;
        }
        if (requires_product_training !== undefined) {
            salon.requires_product_training = requires_product_training === 'true' || requires_product_training === true;
        }
        if (requires_product_order !== undefined) {
            salon.requires_product_order = requires_product_order === 'true' || requires_product_order === true;
        }

        await salon.save({ session });
        await session.commitTransaction();
        session.endSession();

        await ensureOwnerMember(salon);

        res.status(200).json({
            success: true,
            message: 'Salon profile saved successfully',
            data: salon.toObject()
        });
    } catch (error) {
        await session.abortTransaction();
        session.endSession();
        res.status(500).json({
            success: false,
            message: 'Error saving salon profile',
            error: error.message
        });
    }
};

// getAllSalon.js
// Masking helpers are provided by src/Utils/maskContact.js.

export const getAllSalon = async (req, res) => {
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
            year_of_start,
            is_claimed
        } = req.query;

        page = parseInt(page);
        limit = parseInt(limit);

        let query = {
            is_deleted: { $ne: true },
            listing_status: { $nin: ['DRAFT', 'HIDDEN', 'CLOSED'] },
        };

        if (search) {
            query.$or = [
                { salon_name: { $regex: search, $options: "i" } },
                { brand_name: { $regex: search, $options: "i" } }
            ];
        }

        if (country) query["address.country"] = country;
        if (state) query["address.state"] = state;
        if (city) query["address.city"] = city;
        if (year_of_start) query.year_of_start = parseInt(year_of_start);
        if (is_claimed !== undefined) query.is_claimed = is_claimed === 'true';

        let sortOptions = {};
        sortOptions[sortBy] = sortOrder === "asc" ? 1 : -1;

        let salons = await Salon.find(query)
            .select("salon_name brand_name year_of_start address whatsapp_number contact_number female_employees_count male_employees_count managers_count instagram_link facebook_link youtube_link is_claimed claimed_at source createdAt user_id")
            .sort(sortOptions)
            .skip((page - 1) * limit)
            .limit(limit);

        const viewerId = req.user?._id || null;
        const pricePaise = await resolvePrice({ resourceType: SALON_PROFILE_CONTACT });

        salons = await Promise.all(
            salons.map(async (salon) => {
                const isOwner = Boolean(viewerId && salon.user_id && String(salon.user_id) === String(viewerId));
                const access = isOwner
                    ? { isUnlocked: true, entitlement: null }
                    : viewerId
                        ? await getSalonAccess({ viewerId, salonId: salon._id })
                        : { isUnlocked: false, entitlement: null };

                const lock = await buildContactLock({
                    resourceType: SALON_PROFILE_CONTACT,
                    resourceId: salon._id,
                    isUnlocked: access.isUnlocked,
                    unlockEndpoint: unlockEndpointForSalon(salon._id),
                    pricePaise: access.isUnlocked ? 0 : pricePaise,
                });

                const contact = shapeContact({
                    isUnlocked: access.isUnlocked,
                    phone: salon.contact_number || salon.whatsapp_number,
                    email: salon.email,
                    socialLinks: salonSocialLinks(salon),
                });

                return {
                    ...salon._doc,
                    instagram_link: access.isUnlocked ? (salon.instagram_link || '') : '',
                    facebook_link: access.isUnlocked ? (salon.facebook_link || '') : '',
                    youtube_link: access.isUnlocked ? (salon.youtube_link || '') : '',
                    salon_name: access.isUnlocked ? (salon.salon_name || 'No Name') : maskName(salon.salon_name || 'No Name'),
                    whatsapp_number: access.isUnlocked
                        ? (salon.whatsapp_number || '')
                        : maskPhone(salon.whatsapp_number || ''),
                    contact_number: contact.phone,
                    email: contact.email,
                    social_links: contact.social_links,
                    is_unlocked: access.isUnlocked,
                    ...lock,
                };
            })
        );

        const totalSalons = await Salon.countDocuments(query);

        res.status(200).json({
            success: true,
            page,
            totalPages: Math.ceil(totalSalons / limit),
            totalSalons,
            data: salons
        });

    } catch (error) {
        res.status(500).json({
            success: false,
            message: "Server error",
            error: error.message
        });
    }
};

// Get salon details by ID (contact details masked until unlocked/owned)
export const getSalonById = async (salonId, viewerId = null) => {
    // Guard against non-ObjectId values reaching Mongo (e.g. a static route
    // such as /team being captured by the /:salonId param route).
    if (!mongoose.Types.ObjectId.isValid(salonId)) {
        return null;
    }

    const salon = await Salon.findById(salonId).lean();
    if (!salon) {
        return null;
    }

    const isOwner = Boolean(viewerId && salon.user_id && String(salon.user_id) === String(viewerId));
    const access = isOwner
        ? { isUnlocked: true, entitlement: null }
        : viewerId
            ? await getSalonAccess({ viewerId, salonId: salon._id })
            : { isUnlocked: false, entitlement: null };

    const lock = await buildContactLock({
        resourceType: SALON_PROFILE_CONTACT,
        resourceId: salon._id,
        isUnlocked: access.isUnlocked,
        unlockEndpoint: unlockEndpointForSalon(salon._id),
    });

    const contact = shapeContact({
        isUnlocked: access.isUnlocked,
        phone: salon.contact_number || salon.whatsapp_number,
        email: salon.email,
        socialLinks: salonSocialLinks(salon),
    });

    return {
        ...salon,
        instagram_link: access.isUnlocked ? (salon.instagram_link || '') : '',
        facebook_link: access.isUnlocked ? (salon.facebook_link || '') : '',
        youtube_link: access.isUnlocked ? (salon.youtube_link || '') : '',
        salon_name: access.isUnlocked ? (salon.salon_name || '') : maskName(salon.salon_name || ''),
        contact_number: contact.phone,
        whatsapp_number: access.isUnlocked
            ? (salon.whatsapp_number || '')
            : maskPhone(salon.whatsapp_number || ''),
        email: contact.email,
        social_links: contact.social_links,
        is_unlocked: access.isUnlocked,
        ...lock,
    };
};

/**
 * POST /api/v1/salon/:salonId/unlock-contact
 * Employee-side paywall: pay once to reveal a salon's phone/email/social.
 */
export const unlockSalonContact = async (req, res) => {
    try {
        const { salonId } = req.params;

        if (!mongoose.Types.ObjectId.isValid(salonId)) {
            return res.status(404).json({ success: false, message: 'Salon not found' });
        }

        const salon = await Salon.findById(salonId).select('user_id').lean();
        if (!salon) {
            return res.status(404).json({ success: false, message: 'Salon not found' });
        }

        // Owners already see their own contact details.
        if (String(salon.user_id) === String(req.user._id)) {
            return res.status(409).json({
                success: false,
                error: { code: 409, message: 'You already have access to your own salon contact' },
            });
        }

        const existing = await getSalonAccess({ viewerId: req.user._id, salonId });
        if (existing.isUnlocked) {
            return res.status(409).json({
                success: false,
                error: { code: 409, message: 'Salon contact already unlocked' },
            });
        }

        const pricePaise = await resolvePrice({
            resourceType: SALON_PROFILE_CONTACT,
            resourceId: salonId,
        });

        const result = await unlockSalonProfile({
            viewerId: req.user._id,
            salonId,
            meta: { source: 'salon_profile_unlock' },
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
            },
        });
    } catch (error) {
        const code = error?.code || error?.statusCode || 500;
        return res.status(code).json({
            success: false,
            error: { code, message: code >= 500 ? 'Internal Server Error' : error.message },
        });
    }
};