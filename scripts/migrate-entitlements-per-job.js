import mongoose from 'mongoose';
import { Entitlement } from '../src/models/index.js';
import JobApplication from '../src/Modal/JOB/JobApplication.js';
import JobPosting from '../src/Modal/JOB/JobPosting.js';
import Salon from '../src/Modal/Salon/Salon.js';
import 'dotenv/config';

async function migrate() {
  await mongoose.connect(process.env.MONGO_URI);
  console.log('Connected to MongoDB');

  // Find candidate-level entitlements (resource_use_id: '' or null or missing)
  const globalEntitlements = await Entitlement.find({
    resource_type: 'EMPLOYEE_PROFILE_CONTACT',
    $or: [
      { resource_use_id: '' },
      { resource_use_id: null },
      { resource_use_id: { $exists: false } }
    ],
    status: 'ACTIVE',
  }).lean();

  console.log(`Found ${globalEntitlements.length} global entitlements to migrate`);

  for (const ent of globalEntitlements) {
    // Find salon for this owner
    const salon = await Salon.findOne({ user_id: ent.owner_id }).select('_id').lean();
    if (!salon) {
      console.log(`  No salon for owner ${ent.owner_id}, skipping`);
      continue;
    }

    // Find all jobs for this salon
    const jobIds = await JobPosting.find({ salon_id: salon._id }).distinct('_id');
    if (!jobIds.length) continue;

    // Find applications of this candidate for these jobs
    const apps = await JobApplication.find({
      candidate_id: ent.resource_id,
      job_id: { $in: jobIds },
    }).select('_id job_id').lean();

    console.log(`  Candidate ${ent.resource_id}: ${apps.length} applications`);

    // Create per-job entitlements (idempotent — unique index handles duplicates)
    for (const app of apps) {
      try {
        await Entitlement.create({
          owner_id: ent.owner_id,
          resource_type: ent.resource_type,
          resource_id: ent.resource_id,
          resource_use_id: String(app.job_id),
          price_paise: ent.price_paise,
          wallet_txn_id: ent.wallet_txn_id,
          external_txn_id: ent.external_txn_id,
          granted_via: ent.granted_via,
          status: 'ACTIVE',
          expires_at: ent.expires_at,
          meta: { ...ent.meta, migratedFrom: ent._id, applicationId: String(app._id) },
        });
      } catch (e) {
        if (e.code === 11000) {
          // Duplicate - already exists, skip
        } else {
          throw e;
        }
      }
    }

    // Mark original as migrated (optional - keeps it as fallback for any edge cases)
    // await Entitlement.updateOne({ _id: ent._id }, { $set: { resource_use_id: 'MIGRATED_GLOBAL' } });
  }

  console.log('Migration complete');
  await mongoose.disconnect();
  process.exit(0);
}

migrate().catch(e => { console.error(e); process.exit(1); });