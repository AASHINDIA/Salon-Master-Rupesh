import mongoose from 'mongoose';
import { Entitlement } from '../src/models/index.js';
import JobApplication from '../src/Modal/JOB/JobApplication.js';
import JobPosting from '../src/Modal/JOB/JobPosting.js';
import Salon from '../src/Modal/Salon/Salon.js';
import 'dotenv/config';

await mongoose.connect(process.env.MONGO_URI);
console.log('Connected to MongoDB');

const candidateId = '6adc4e9d5229842c39d17a93';

// Find the global entitlement
const globalEntitlements = await Entitlement.find({
  resource_type: 'EMPLOYEE_PROFILE_CONTACT',
  $or: [
    { resource_use_id: '' },
    { resource_use_id: null },
    { resource_use_id: { $exists: false } }
  ],
  status: 'ACTIVE',
}).lean();

console.log('Global entitlements:', globalEntitlements.length);

for (const ent of globalEntitlements) {
  console.log('Processing:', ent._id);
  
  const salon = await Salon.findOne({ user_id: ent.owner_id }).select('_id').lean();
  console.log('Salon:', salon);

  const jobIds = await JobPosting.find({ salon_id: salon._id }).distinct('_id');
  console.log('Job IDs:', jobIds.length);

  const apps = await JobApplication.find({
    candidate_id: ent.resource_id,
    job_id: { $in: jobIds },
  }).select('_id job_id').lean();

  console.log('Applications:', apps.length);

  for (const app of apps) {
    try {
      const result = await Entitlement.create({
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
      console.log('  Created:', result.resource_use_id);
    } catch (e) {
      console.log('  Error creating for', app.job_id, ':', e.message);
      if (e.code === 11000) {
        console.log('  -> Duplicate key error');
      }
    }
  }
}

const ents = await Entitlement.find({ resource_type: 'EMPLOYEE_PROFILE_CONTACT' }).lean();
console.log('\nFinal count:', ents.length);
ents.forEach(e => console.log('  ', e.resource_id, '|', e.resource_use_id, '|', e.status));

await mongoose.disconnect();