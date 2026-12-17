/**
 * One-time index migration for TrainingPaymentOrder.clientKey.
 *
 * Why: the old `{ user: 1, clientKey: 1 }` unique index was only `sparse`,
 * which still indexes documents where `user` exists and `clientKey` is
 * missing/null. That allowed only one key-less order per user and made
 * clearing `clientKey` on expiry collide (E11000). The index is now a partial
 * unique index over documents whose `clientKey` is a string. Mongoose does not
 * replace an existing index with different options, so drop the legacy index
 * and sync the new one.
 *
 * Usage: node scripts/migrate-training-order-clientkey-index.js
 */
import { connectDB, disconnectDB } from '../src/Config/db.js';
import { TrainingPaymentOrder } from '../src/models/TrainingPaymentOrder.js';

const run = async () => {
    await connectDB();
    try {
        let indexes = [];
        try {
            indexes = await TrainingPaymentOrder.collection.indexes();
        } catch (error) {
            // Fresh database: the collection does not exist yet.
            if (error?.codeName !== 'NamespaceNotFound' && error?.code !== 26) throw error;
        }

        const legacy = indexes.find(
            (index) => index.key?.user === 1
                && index.key?.clientKey === 1
                && index.unique
                && !index.partialFilterExpression,
        );

        if (legacy) {
            await TrainingPaymentOrder.collection.dropIndex(legacy.name);
            console.log(`Dropped legacy index: ${legacy.name}`);
        } else {
            console.log('No legacy user/clientKey index found.');
        }

        await TrainingPaymentOrder.syncIndexes();
        console.log('TrainingPaymentOrder indexes synced.');
    } finally {
        await disconnectDB();
    }
};

run().catch((error) => {
    console.error('TrainingPaymentOrder index migration failed:', error);
    process.exitCode = 1;
});
