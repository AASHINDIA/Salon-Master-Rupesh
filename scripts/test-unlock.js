import mongoose from 'mongoose';
import { unlockEmployeeProfile, getEmployeeAccess } from '../src/services/profileAccess.service.js';
import 'dotenv/config';

await mongoose.connect(process.env.MONGO_URI);
const viewerId = '6b0ff50fe1c01dfdd9dd4e8f';
const candidateId = '6adc4e9d5229842c39d17a93';
const newJobId = '507f1f77bcf86cd799439012';

console.log('Before unlock:', await getEmployeeAccess({ viewerId, candidateId, jobId: newJobId }));

const result = await unlockEmployeeProfile({ viewerId, candidateId, jobId: newJobId, meta: { source: 'test' } });
console.log('Full unlock result:', JSON.stringify(result, null, 2));

console.log('After unlock:', await getEmployeeAccess({ viewerId, candidateId, jobId: newJobId }));
console.log('Other job still unlocked:', (await getEmployeeAccess({ viewerId, candidateId, jobId: '6b16951f755309738caa7162' })).isUnlocked);

await mongoose.disconnect();