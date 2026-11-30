import dotenv from 'dotenv';
import mongoose from 'mongoose';
import Salon from '../src/Modal/Salon/Salon.js';
import SalonClaim from '../src/Modal/Salon/SalonClaim.js';
import SalonMember from '../src/Modal/Salon/SalonMember.js';
import OwnershipHistory from '../src/Modal/Salon/OwnershipHistory.js';
import Dispute from '../src/Modal/Salon/Dispute.js';
import AuditLog from '../src/Modal/Audit/AuditLog.js';
import FraudFlag from '../src/Modal/Fraud/FraudFlag.js';
import FieldVerification from '../src/Modal/Salon/FieldVerification.js';
import ImportBatch from '../src/Modal/Import/ImportBatch.js';
import ImportRow from '../src/Modal/Import/ImportRow.js';
import SuppressionList from '../src/Modal/Suppression/SuppressionList.js';

dotenv.config();

const apply = process.argv.includes('--apply');
const CLAIM_TTL_DAYS = 7;
const DAY_MS = 24 * 60 * 60 * 1000;

const log = (...args) => console.log(...args);

const migrateSalons = async () => {
    const salons = await Salon.find({})
        .select(
            '_id user_id is_claimed claim_status owner_id source phone_source ' +
            'salon_name unique_name slug listing_status source_type is_deleted address.city'
        )
        .lean();

    // `slug` has a unique index; `unique_name` is legacy and may repeat.
    const usedSlugs = new Set();
    for (const salon of salons) {
        if (salon.slug) usedSlugs.add(salon.slug);
    }

    const slugify = (value) =>
        String(value || '')
            .toLowerCase()
            .trim()
            .replace(/[^a-z0-9\s-]/g, '')
            .replace(/\s+/g, '-')
            .replace(/-+/g, '-')
            .slice(0, 80) || 'salon';

    const takeSlug = (salon) => {
        if (salon.slug) return salon.slug;
        const existing = salon.unique_name;
        if (existing && !usedSlugs.has(existing)) {
            usedSlugs.add(existing);
            return existing;
        }
        const base = salon.address?.city
            ? `${slugify(salon.salon_name)}-${slugify(salon.address.city)}`
            : slugify(salon.salon_name);
        let candidate = base;
        let counter = 1;
        while (usedSlugs.has(candidate)) {
            counter += 1;
            candidate = `${base}-${counter}`;
        }
        usedSlugs.add(candidate);
        return candidate;
    };

    const ops = [];
    let claimed = 0;
    let unclaimed = 0;
    let backfilledSlug = 0;

    for (const salon of salons) {
        const isVerified = salon.is_claimed === true;

        const update = {
            claim_status: isVerified
                ? 'VERIFIED'
                : (salon.claim_status || 'UNCLAIMED'),
            phone_source:
                salon.phone_source || (salon.source === 'csv' ? 'IMPORT' : 'OWNER'),
            // Legacy listings were live, so default them to PUBLISHED rather
            // than the schema's DRAFT default.
            listing_status:
                salon.listing_status ||
                (salon.is_deleted ? 'CLOSED' : isVerified ? 'PUBLISHED' : 'PUBLISHED'),
            source_type:
                salon.source_type ||
                (salon.source === 'csv' ? 'IMPORTED_DIRECTORY' : 'ADMIN_ENTERED'),
        };

        if (!salon.slug || !salon.unique_name) {
            const slug = takeSlug(salon);
            update.slug = salon.slug || slug;
            update.unique_name = salon.unique_name || slug;
            backfilledSlug += 1;
        }

        if (isVerified) {
            update.owner_id = salon.owner_id || salon.user_id || null;
            claimed += 1;
        } else {
            update.owner_id = null;
            unclaimed += 1;
        }

        ops.push({
            updateOne: {
                filter: { _id: salon._id },
                update: { $set: update },
            },
        });
    }

    if (apply && ops.length) {
        await Salon.bulkWrite(ops, { ordered: false });
    }

    return { total: salons.length, claimed, unclaimed, backfilledSlug };
};

const migrateClaims = async () => {
    const claims = await SalonClaim.find({}).sort({ createdAt: -1 }).lean();
    const activeSalons = new Set();
    const ops = [];

    const counts = {
        pending: 0,
        verified: 0,
        expired: 0,
        other: 0,
        demoted: 0,
    };

    for (const claim of claims) {
        const salonKey = String(claim.salon_id);
        let status = claim.status;
        let active = claim.active === true;

        if (status === 'pending') {
            counts.pending += 1;
            status = 'OTP_SENT';
            active = !activeSalons.has(salonKey);
            if (active) activeSalons.add(salonKey);
            else counts.demoted += 1;
        } else if (status === 'verified') {
            counts.verified += 1;
            status = 'APPROVED';
            active = false;
        } else if (status === 'expired') {
            counts.expired += 1;
            status = 'EXPIRED';
            active = false;
        } else {
            counts.other += 1;
            if (active) {
                if (activeSalons.has(salonKey)) {
                    active = false;
                    counts.demoted += 1;
                } else {
                    activeSalons.add(salonKey);
                }
            }
        }

        const createdAt = claim.createdAt ? new Date(claim.createdAt) : new Date();
        const expiresAt =
            claim.expires_at || new Date(createdAt.getTime() + CLAIM_TTL_DAYS * DAY_MS);

        ops.push({
            updateOne: {
                filter: { _id: claim._id },
                update: {
                    $set: {
                        status,
                        active,
                        expires_at: expiresAt,
                        whatsapp_number: claim.whatsapp_number || 'unknown',
                        otp_hash: claim.otp_hash || null,
                        otp_attempts: claim.otp_attempts || 0,
                        resend_count: claim.resend_count || 0,
                        claim_token: claim.claim_token || null,
                    },
                    $unset: { otp_code: '' },
                },
            },
        });
    }

    if (apply && ops.length) {
        await SalonClaim.bulkWrite(ops, { ordered: false });
    }

    return { total: claims.length, ...counts };
};

const syncSalonClaimLocks = async () => {
    if (!apply) return { locked: 0 };

    const activeClaims = await SalonClaim.find({ active: true })
        .select('salon_id expires_at')
        .lean();

    const ops = activeClaims.map((claim) => ({
        updateOne: {
            filter: { _id: claim.salon_id, is_claimed: { $ne: true } },
            update: {
                $set: {
                    claim_status: 'PENDING',
                    claim_locked_until: claim.expires_at,
                },
            },
        },
    }));

    if (ops.length) {
        await Salon.bulkWrite(ops, { ordered: false });
    }

    return { locked: activeClaims.length };
};

const backfillMembers = async () => {
    const salons = await Salon.find({ is_claimed: true })
        .select('_id owner_id user_id claimed_at')
        .lean();

    let created = 0;
    let skipped = 0;

    for (const salon of salons) {
        const ownerId = salon.owner_id || salon.user_id;
        if (!ownerId) {
            skipped += 1;
            continue;
        }

        const existing = await SalonMember.findOne({
            salon_id: salon._id,
            user_id: ownerId,
            active: true,
        });

        if (existing) continue;

        if (apply) {
            await SalonMember.create({
                salon_id: salon._id,
                user_id: ownerId,
                role: 'OWNER',
                is_primary: true,
                status: 'ACTIVE',
                active: true,
            });

            await OwnershipHistory.create({
                salon_id: salon._id,
                from_user_id: null,
                to_user_id: ownerId,
                reason: 'CLAIM_APPROVED',
            });
        }

        created += 1;
    }

    return { total: salons.length, created, skipped };
};

const dropIndexIfExists = async (collectionName, indexName) => {
    try {
        await mongoose.connection.collection(collectionName).dropIndex(indexName);
        log(`Dropped legacy index ${collectionName}.${indexName}`);
    } catch (error) {
        if (error?.code !== 27 && error?.codeName !== 'IndexNotFound') {
            throw error;
        }
    }
};

/**
 * Older schemas created single-field indexes that now conflict with the named
 * partial unique indexes. Drop them before createIndexes().
 */
const dropLegacyIndexes = async () => {
    await dropIndexIfExists('salonmembers', 'salon_id_1_user_id_1');
    await dropIndexIfExists('salonmembers', 'salon_id_1');
    await dropIndexIfExists('disputes', 'salon_id_1');
    await dropIndexIfExists('salonclaims', 'salon_id_1');
    // Older schema made (source_type, external_ref) unique, which rejects
    // every imported row that has no external reference.
    await dropIndexIfExists('salons', 'source_type_1_external_ref_1');
};

const run = async () => {
    if (!process.env.MONGO_URI) {
        throw new Error('MONGO_URI is not set');
    }

    await mongoose.connect(process.env.MONGO_URI);
    log(`Mode: ${apply ? 'APPLY' : 'DRY RUN (pass --apply to write)'}`);

    const salonResult = await migrateSalons();
    log('Salons:', salonResult);

    const claimResult = await migrateClaims();
    log('Claims:', claimResult);

    const lockResult = await syncSalonClaimLocks();
    log('Active claim locks:', lockResult);

    const memberResult = await backfillMembers();
    log('Owner memberships:', memberResult);

    if (apply) {
        await dropLegacyIndexes();
        await Promise.all([
            Salon.createIndexes(),
            SalonClaim.createIndexes(),
            SalonMember.createIndexes(),
            OwnershipHistory.createIndexes(),
            Dispute.createIndexes(),
            AuditLog.createIndexes(),
            FraudFlag.createIndexes(),
            FieldVerification.createIndexes(),
            ImportBatch.createIndexes(),
            ImportRow.createIndexes(),
            SuppressionList.createIndexes(),
        ]);
        log('All claim/ownership/indexes ensured.');
    }

    await mongoose.disconnect();
    log('Done.');
};

run().catch(async (error) => {
    console.error('Migration failed:', error);
    try {
        await mongoose.disconnect();
    } catch (_) {
        // ignore
    }
    process.exit(1);
});
