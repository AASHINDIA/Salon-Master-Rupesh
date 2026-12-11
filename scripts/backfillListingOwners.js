import 'dotenv/config';
import mongoose from 'mongoose';
import TraningList from '../src/Modal/traininginstitute/TraningList.js';
import FranchiseList from '../src/Modal/franchise/FranchiseList.js';
import SellerListing from '../src/Modal/sales/SellerListing.js';
import User from '../src/Modal/Users/User.js';
import { normalizePhone } from '../src/services/jobPostingImport.service.js';

/**
 * Backfill classified listings so they follow the owner-account model:
 *   - phoneNormalized is stored
 *   - userId points at the business-number owner (existing or new placeholder)
 *   - createdBy keeps the original creator (usually the admin/staff account)
 *   - verificationStatus reflects whether the owner's phone is verified
 *
 * Usage:
 *   node scripts/backfillListingOwners.js            # dry-run (default)
 *   node scripts/backfillListingOwners.js --apply    # write changes
 */

const apply = process.argv.includes('--apply');

const MODELS = [
    { model: TraningList, label: 'Training', domain: 'training' },
    { model: FranchiseList, label: 'Franchise', domain: 'franchise' },
    { model: SellerListing, label: 'Seller', domain: 'sales' },
];

const main = async () => {
    if (!process.env.MONGO_URI) {
        throw new Error('MONGO_URI is not set');
    }

    await mongoose.connect(process.env.MONGO_URI);
    console.log(`Connected to MongoDB (${apply ? 'APPLY' : 'DRY RUN'})`);

    for (const entry of MODELS) {
        const docs = await entry.model
            .find({
                $or: [
                    { phoneNormalized: { $exists: false } },
                    { verificationStatus: { $exists: false } },
                    { createdBy: { $exists: false } },
                ],
            })
            .lean();

        const stats = {
            scanned: docs.length,
            reusedOwner: 0,
            createdOwner: 0,
            skippedNoPhone: 0,
            updated: 0,
        };

        for (const doc of docs) {
            const phone = normalizePhone(doc.phoneNumber);

            if (!phone.normalized) {
                stats.skippedNoPhone += 1;
                console.warn(
                    `[${entry.label}] ${doc._id} has no valid phoneNumber (${doc.phoneNumber}); skipped`
                );
                continue;
            }

            let owner = phone.variants.length
                ? await User.findOne({ whatsapp_number: { $in: phone.variants } })
                : null;

            if (owner) {
                stats.reusedOwner += 1;
            } else if (apply) {
                owner = await User.create({
                    name: (doc.fullName || doc.shopName || 'Seller').trim(),
                    email: doc.email || undefined,
                    whatsapp_number: phone.normalized,
                    domain_type: entry.domain,
                    sub_domain_type: 'seller',
                    auth_provider: 'local',
                    imported: true,
                    otp_only: true,
                    otp_verified: false,
                });
                stats.createdOwner += 1;
            } else {
                stats.createdOwner += 1;
            }

            const update = {
                phoneNormalized: phone.normalized,
                createdBy: doc.createdBy || doc.userId,
                verificationStatus:
                    owner && owner.otp_verified ? 'verified' : 'unverified',
            };

            if (owner) {
                update.userId = owner._id;
            }

            if (apply) {
                await entry.model.updateOne({ _id: doc._id }, { $set: update });
                stats.updated += 1;
            }
        }

        console.log(`\n[${entry.label}]`);
        console.log(JSON.stringify(stats, null, 2));
    }

    if (!apply) {
        console.log('\nDry run only. Re-run with --apply to write changes.');
    }

    await mongoose.disconnect();
};

main().catch(async (error) => {
    console.error('Backfill failed:', error);
    await mongoose.disconnect().catch(() => {});
    process.exit(1);
});
