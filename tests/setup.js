import { MongoMemoryReplSet } from 'mongodb-memory-server';
import mongoose from 'mongoose';

let replset;

beforeAll(async () => {
  replset = await MongoMemoryReplSet.create({
    replSet: {
      count: 1,
      name: 'rs0',
      storageEngine: 'wiredTiger',
    },
    instance: {
      port: 27018,
      dbName: 'salon_master_test',
    },
  });
  const uri = replset.getUri();
  await mongoose.connect(uri);
  console.log('Using in-memory MongoDB Replica Set URI:', uri);
  
  // Wait for replica set to be ready
  await new Promise(resolve => setTimeout(resolve, 3000));
}, 60000);

afterAll(async () => {
  await mongoose.disconnect();
  await replset.stop();
}, 60000);