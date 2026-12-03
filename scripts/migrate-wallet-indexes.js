/**
 * One-time index migration for the wallet/payment schema changes.
 *
 * Why: `PaymentOrder.razorpayPaymentId` used to be `required + unique`. Pending
 * orders have no payment id, so multiple pending orders collided on the empty
 * value. The field is now optional with a SPARSE unique index. Existing
 * deployments still have the old non-sparse index, so it must be dropped
 * before `syncIndexes()` can create the correct one.
 *
 * Usage: node scripts/migrate-wallet-indexes.js
 */
import { connectDB, disconnectDB } from '../src/Config/db.js';
import { PaymentOrder } from '../src/models/index.js';

const run = async () => {
  await connectDB();
  try {
    let indexes = [];
    try {
      indexes = await PaymentOrder.collection.indexes();
    } catch (error) {
      // Fresh database: the collection does not exist yet.
      if (error?.codeName !== 'NamespaceNotFound' && error?.code !== 26) throw error;
    }

    const legacy = indexes.find(
      (index) => index.key?.razorpayPaymentId === 1 && !index.sparse
    );

    if (legacy) {
      await PaymentOrder.collection.dropIndex(legacy.name);
      console.log(`Dropped legacy index: ${legacy.name}`);
    } else {
      console.log('No legacy razorpayPaymentId index found.');
    }

    await PaymentOrder.syncIndexes();
    console.log('PaymentOrder indexes synced.');
  } finally {
    await disconnectDB();
  }
};

run().catch((error) => {
  console.error('Wallet index migration failed:', error);
  process.exitCode = 1;
});
