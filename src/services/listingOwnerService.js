import User from '../Modal/Users/User.js';
import { normalizePhone } from './jobPostingImport.service.js';

/**
 * Domains allowed to create classified listings on behalf of a business number.
 * - superadmin / admin: platform staff
 * - training / franchise / sales: the business owners themselves
 */
export const LISTING_CREATOR_DOMAINS = [
    'superadmin',
    'admin',
    'training',
    'franchise',
    'sales',
];

export const LISTING_OWNER_DOMAINS = ['training', 'franchise', 'sales'];

export class ListingOwnerError extends Error {
    constructor(code, status = 400, message) {
        super(message || code);
        this.name = 'ListingOwnerError';
        this.code = code;
        this.status = status;
    }
}

export const canCreateListing = (user) =>
    Boolean(user) && LISTING_CREATOR_DOMAINS.includes(user.domain_type);

/**
 * Normalize a business phone number and return the canonical value plus the
 * variants used to look up legacy rows.
 */
export const normalizeListingPhone = (value) => normalizePhone(value);

/**
 * Resolve the owner account for a listing phone number.
 *
 * The listing always belongs to the business-number owner, never to the
 * admin/staff member creating it:
 *   1. existing account (any role)  -> reuse it unchanged
 *   2. no account                   -> create a password-less placeholder
 *                                      whose domain matches the listing type
 *
 * Placeholder accounts cannot log in with a password; they sign in with OTP.
 */
export async function resolveListingOwner({
    phoneNumber,
    fullName,
    shopName,
    email,
    domain = 'sales',
} = {}) {
    const { normalized, variants } = normalizePhone(phoneNumber);

    if (!normalized || !/^\d{10,15}$/.test(normalized)) {
        throw new ListingOwnerError('INVALID_PHONE', 422, 'Invalid business phone number');
    }

    const lookupVariants = variants.length ? variants : [normalized];

    let user = await User.findOne({ whatsapp_number: { $in: lookupVariants } });

    if (user) {
        if (user.isSuspended) {
            throw new ListingOwnerError(
                'OWNER_SUSPENDED',
                403,
                'This phone number belongs to a suspended account'
            );
        }
        return { user, created: false, phoneNormalized: normalized };
    }

    const ownerDomain = LISTING_OWNER_DOMAINS.includes(domain) ? domain : 'sales';

    const placeholder = new User({
        name: (fullName || shopName || 'Seller').trim(),
        email: email || undefined,
        whatsapp_number: normalized,
        domain_type: ownerDomain,
        sub_domain_type: 'seller',
        auth_provider: 'local',
        imported: true,
        otp_only: true,
        otp_verified: false,
    });

    try {
        await placeholder.save();
    } catch (error) {
        // Two requests may race while creating the placeholder. Re-check the
        // number and reuse whichever account won the race.
        if (error?.code === 11000) {
            const existing = await User.findOne({ whatsapp_number: { $in: lookupVariants } });
            if (existing) {
                return { user: existing, created: false, phoneNormalized: normalized };
            }
        }
        throw error;
    }

    return { user: placeholder, created: true, phoneNormalized: normalized };
}

export default {
    LISTING_CREATOR_DOMAINS,
    LISTING_OWNER_DOMAINS,
    ListingOwnerError,
    canCreateListing,
    normalizeListingPhone,
    resolveListingOwner,
};
