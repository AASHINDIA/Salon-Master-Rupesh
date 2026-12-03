import { connectDB, disconnectDB } from '../src/Config/db.js';

async function start() {
  try {
    await connectDB();
    console.log('Connected to MongoDB');
    await disconnectDB();
    console.log('Disconnected from MongoDB');
  } catch (error) {
    console.error('Error:', error);
  }
}

start();