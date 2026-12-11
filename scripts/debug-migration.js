import mongoose from 'mongoose';
import { Entitlement } from '../src/models/index.js';
import JobApplication from '../src/Modal/JOB/JobApplication.js';
import JobPosting from '../src/Modal/JOB/JobPosting.js';
import Salon from '../src/Modal/Salon/Salon.js';
import 'dotenv/config';

await mongoose.connect(process.env.MONGO_URI);
const candidateId = '6adc4e9d5229842c39d17a93';

const ent = await Entitlement.findOne({ resource_id: candidateId }).lean();
console.log('Entitlement:', ent);

const salon = await Salon.findOne({ user_id: ent.owner_id }).select('_id').lean();
console.log('Salon:', salon);

const jobIds = await JobPosting.find({ salon_id: salon._id }).distinct('_id');
console.log('Job IDs:', jobIds);

const apps = await JobApplication.find({
  candidate_id: candidateId,
  job_id: { $in: jobIds },
}).select('_id job_id').lean();
console.log('Applications:', apps);

await mongoose.disconnect();